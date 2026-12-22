import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { scanCall } from "../src/photo/scan.ts";
import { scanReportPath } from "../src/photo/scan-route.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const pdf = Buffer.from("%PDF-1.7 made-up report");

async function read(context: TestContext, reply: object) {
  // The route keeps the fetch it was mounted with, so the fake goes in first.
  const calls: string[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      calls.push(await new Response(init.body).text());
      return Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(reply) }],
      });
    },
  );
  const harness = await twoUsers(context, "fallback", {
    config: {
      ...auth.accessConfig,
      identity: { mode: "fallback" },
      vision: {
        provider: "anthropic",
        model: "fixture",
        apiKey: "fixture-key",
      },
    },
  });
  const response = await harness.admin.request(scanReportPath, {
    method: "POST",
    headers: { "Content-Type": "application/pdf" },
    body: pdf,
  });
  assert.equal(response.status, 200);
  return { ...harness, calls, result: await response.json() };
}

test("a report's printed values map to scan fields in kg, the rest stay null, and nothing is saved", async (context) => {
  const { result, calls, admin } = await read(context, {
    day: "2026-02-03",
    method: "dexa",
    total_mass_kg: "70000 g",
    body_fat_pct: 25,
    fat_mass_kg: "17.5 kg",
    lean_mass_kg: "110 lb",
    bone_mineral_kg: "2600 g",
    t_score: -0.5,
  });
  const printed = {
    day: "2026-02-03",
    method: "dexa",
    total_mass_kg: 70,
    body_fat_pct: 25,
    fat_mass_kg: 17.5,
    lean_mass_kg: 49.895,
    bone_mineral_kg: 2.6,
    t_score: -0.5,
  };
  assert.deepEqual(result.out_of_range, []);
  for (const [name, value] of Object.entries(result.fields))
    assert.equal(value, printed[name as keyof typeof printed] ?? null, name);
  assert.equal(Object.keys(result.fields).length, 19);
  assert.equal(
    JSON.parse(calls[0] ?? "").messages[0].content[0].type,
    "document",
  );
  const saved = await admin.request("/api/body-scans");
  assert.deepEqual(await saved.json(), { scans: [] });
});

test("a value outside its range or without a unit is null and named", async (context) => {
  const { result } = await read(context, {
    body_fat_pct: 250,
    t_score: -40,
    lean_mass_kg: "49",
  });
  assert.deepEqual(result.out_of_range, [
    "body_fat_pct",
    "lean_mass_kg",
    "t_score",
  ]);
  for (const name of result.out_of_range)
    assert.equal(result.fields[name], null);
});

test("a mass at the wrong scale is null and named", async (context) => {
  for (const [reply, refused] of [
    [{ total_mass_kg: "70.000 g" }, ["total_mass_kg"]],
    [{ total_mass_kg: "20150 kg" }, ["total_mass_kg"]],
    [{ lean_mass_kg: "20.150 g" }, ["lean_mass_kg"]],
    [{ lean_mass_kg: "20150 kg" }, ["lean_mass_kg"]],
    [{ total_mass_kg: "70 kg", fat_mass_kg: "175 kg" }, ["fat_mass_kg"]],
  ] as const) {
    const { result } = await read(context, reply);
    assert.deepEqual(result.out_of_range, refused, JSON.stringify(reply));
  }
});

// Made-up adult; the same regions suit lean mass counted with or without bone.
const full = {
  total_mass_kg: 70,
  body_fat_pct: 20,
  fat_mass_kg: 14,
  lean_mass_kg: 53.2,
  bone_mineral_kg: 2.8,
  arms_lean_kg: 5.6,
  legs_lean_kg: 17.3,
  trunk_lean_kg: 26.6,
  android_lean_kg: 3.7,
  gynoid_lean_kg: 8.2,
};

function parse(report: Record<string, number | string | undefined>) {
  const printed = Object.entries(report).map(([name, value]) => [
    name,
    name.endsWith("_kg") && typeof value === "number" ? `${value} kg` : value,
  ]);
  const result = scanCall.parse(Object.fromEntries(printed));
  assert.equal(result.status, "ok");
  return result;
}

test("a full report is clean and any one mass at the wrong scale is named", () => {
  for (const lean of [53.2, 56]) {
    const report = { ...full, lean_mass_kg: lean };
    assert.deepEqual(parse(report).out_of_range, [], `lean ${lean}`);
    for (const [name, value] of Object.entries(report)) {
      if (!name.endsWith("_kg")) continue;
      for (const factor of [10, 0.1, 1000, 0.001, 0.45359237, 2.20462]) {
        const wrong = `${(value * factor).toFixed(4)} kg`;
        const { fields, out_of_range } = parse({ ...report, [name]: wrong });
        const label = `${name} ${wrong} with lean ${lean}`;
        assert.equal(fields[name as keyof typeof fields], null, label);
        assert.ok((out_of_range as string[]).includes(name), label);
      }
    }
  }
});

test("masses are refused by how they disagree, not one at a time", () => {
  const sums = ["total_mass_kg", "fat_mass_kg", "lean_mass_kg"] as const;
  const noTotal = { ...full, total_mass_kg: undefined };
  for (const [label, report, refused] of [
    [
      "gram bone",
      { ...full, bone_mineral_kg: "49.9 g" },
      [...sums, "bone_mineral_kg"],
    ],
    [
      "total in pounds",
      { ...full, total_mass_kg: "70 lb" },
      ["total_mass_kg", "body_fat_pct", ...sums.slice(1), "bone_mineral_kg"],
    ],
    [
      "low fat in pounds",
      { ...full, body_fat_pct: 5, fat_mass_kg: "3.5 lb", lean_mass_kg: 63.7 },
      ["total_mass_kg", "body_fat_pct", ...sums.slice(1), "bone_mineral_kg"],
    ],
    [
      "fat error that still sums",
      { ...full, fat_mass_kg: 16.8 },
      ["body_fat_pct", "fat_mass_kg"],
    ],
    [
      "unreadable bone",
      { ...full, bone_mineral_kg: "2.8" },
      ["bone_mineral_kg"],
    ],
    [
      "no total, lean in pounds",
      { ...noTotal, lean_mass_kg: "53.2 lb" },
      Object.keys(full).slice(3),
    ],
    [
      "unusual bone",
      { ...full, lean_mass_kg: 54.4, bone_mineral_kg: 1.6 },
      ["bone_mineral_kg"],
    ],
    ["low lean alone", { lean_mass_kg: 14 }, ["lean_mass_kg"]],
    ["tiny fat", { fat_mass_kg: 0.4 }, ["fat_mass_kg"]],
    [
      "refused total",
      { total_mass_kg: 10, fat_mass_kg: 15 },
      ["total_mass_kg"],
    ],
  ] as const)
    assert.deepEqual(parse(report).out_of_range, refused, label);
});
