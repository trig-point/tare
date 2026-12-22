import assert from "node:assert/strict";
import type { TestContext } from "node:test";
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
