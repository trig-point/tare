import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { TestContext } from "node:test";
import { receiptItems, runGate } from "../scripts/vision-gate.mts";
import type { AppOptions } from "../src/auth/routes.ts";
import { checkOwnedFood, ownedFoodValues } from "../src/foods/create.ts";
import { createGroceryService } from "../src/grocery/flow.ts";
import { createGrocyClient } from "../src/grocy/client.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { createEgressPredicate } from "../src/pantry/egress.ts";
import {
  type createPhotoExtractor,
  createPhotoExtractor as realExtractor,
} from "../src/photo/extract.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  grocyFetch,
  json,
} from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const base = "/api/pantry/groceries/batch";
const receiptPath = `${base}/photo/receipt`;
const labelPath = `${base}/photo/label`;
const png = Buffer.from("89504e470d0a1a0a00", "hex");
const vision = {
  provider: "google",
  model: "fixture",
  apiKey: "fixture-key",
} as const;
const food = {
  name: "Example crisps",
  serving_size: 30,
  serving_unit: "g",
  kcal: 150,
  protein_g: 1.8,
  carbs_g: 18,
  fat_g: 7.5,
  fiber_g: 0.9,
  provenance: "label",
};
type Batch = { id: number; revision: number; lines: { revision: number }[] };
const receiptOf = (count: number, secretAt = -1) => ({
  status: "ok",
  receipt: {
    date_suggestion: "2026-03-14",
    lines: Array.from({ length: count }, (_, index) => ({
      name_suggestion: index === secretAt ? "invented-secret" : `Item ${index}`,
      quantity_suggestion: 2,
      package_size_suggestion: null,
      unit_price_suggestion: null,
    })),
  },
});
const receiptFor = ({ id, revision }: Batch) =>
  `${receiptPath}?batch_id=${id}&batch_revision=${revision}`;
const labelFor = ({ id, revision, lines }: Batch) =>
  `${labelPath}?batch_id=${id}&batch_revision=${revision}&line=1&line_revision=${lines[0]?.revision}`;

async function setup(context: TestContext) {
  const answers = {
    receipt: async (): Promise<unknown> => receiptOf(18),
    label: async (): Promise<unknown> => ({ status: "ok", label: { food } }),
  };
  const calls: string[] = [];
  const extractor = {
    receipt: () => answers.receipt().finally(() => calls.push("receipt")),
    label: () => answers.label().finally(() => calls.push("label")),
  } as unknown as ReturnType<typeof createPhotoExtractor>;
  const late = <Value extends object>(get: () => Value) =>
    new Proxy({} as Value, { get: (_target, key) => Reflect.get(get(), key) });
  const config = {
    ...auth.accessConfig,
    identity: { mode: "fallback" as const },
    grocy,
    vision,
  };
  const harness = await twoUsers(context, "fallback", {
    config,
    stock: disabledStock,
    pantry: late(() => pantry),
    grocery: late(() => grocery),
    extractor,
  } as Partial<AppOptions>);
  const { database, admin } = harness;
  const options = {
    database,
    config: grocy,
    ownerId: admin.user.id,
    clock: { now: () => auth.issuedAt },
  };
  const vendor = grocyFetch({
    "/system/info": { grocy_version: { Version: "4.7.1" } },
    "/objects/products": [],
  });
  const client = createGrocyClient({ ...options, fetch: vendor.fetch });
  const pantry = createPantryService({ ...options, client });
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient({ ...options, fetch: vendor.fetch }),
    refresh: async () => {},
  });
  const send = (
    person: typeof admin,
    path: string,
    body: BodyInit = png,
    headers: Record<string, string> = {},
  ) =>
    person.request(path, {
      method: "POST",
      headers: { "Content-Type": "image/png", ...headers },
      body,
    });
  const read = async () => (await json(admin, base)).body;
  return { ...harness, answers, calls, send, read };
}

test("the extraction routes refuse a missing credential, header, owner, person, oversized body and bad image", async (context) => {
  const { admin, member, app, send, calls, signIn } = await setup(context);
  const session = auth.cookie(await signIn(admin.credentials));
  const outcome = async (response: Response | Promise<Response>) => {
    const reply = await response;
    assert.equal(reply.headers.get("Cache-Control"), "no-store");
    const { error } = (await reply.json()) as { error: { code: string } };
    return [reply.status, error.code];
  };
  const query = "?batch_id=1&batch_revision=0&line=1&line_revision=0";
  for (const path of [receiptPath, labelPath + query]) {
    const bare = { method: "POST", body: png };
    const headers = { "Content-Type": "image/png", Cookie: session };
    assert.deepEqual(await outcome(app.request(path, bare)), [
      401,
      "unauthenticated",
    ]);
    assert.deepEqual(await outcome(app.request(path, { ...bare, headers })), [
      403,
      "requested_with_required",
    ]);
    assert.deepEqual(await outcome(send(member, path)), [
      404,
      "grocery_not_found",
    ]);
    const wrongPerson = send(admin, path, png, { "X-Tare-Person": "999" });
    assert.deepEqual(await outcome(wrongPerson), [409, "person_mismatch"]);
    const huge = Buffer.alloc(5 * 1024 * 1024 + 1);
    assert.deepEqual(await outcome(send(admin, path, huge)), [
      413,
      "body_too_large",
    ]);
    const text = Buffer.from("not an image");
    assert.deepEqual(await outcome(send(admin, path, text)), [
      415,
      "unsupported_media_type",
    ]);
  }
  assert.deepEqual(calls, [], "no vendor call before the guards pass");
  const meal = send(admin, "/api/photo/estimate", png, {
    "X-Tare-Person": "9",
  });
  assert.equal((await meal).status, 409);
});

test("a receipt writes every line as a suggestion in one revision step, and any refusal writes nothing", async (context) => {
  const { admin, answers, send, read } = await setup(context);
  answers.receipt = async () => receiptOf(30, 29);
  const unsafe = await send(admin, receiptPath);
  assert.deepEqual(
    [unsafe.status, (await unsafe.json()).error.code, await read()],
    [400, "grocery_text_refused", { batch: null }],
  );
  answers.receipt = async () => receiptOf(18);
  const first = (await (await send(admin, receiptPath)).json()).batch;
  const [line] = first.lines;
  assert.deepEqual([first.lines.length, first.revision], [18, 1]);
  assert.deepEqual(
    [line.draft.name, line.draft.amount, line.provenance.name],
    ["Item 0", 2, "suggestion"],
  );
  answers.receipt = async () => receiptOf(22);
  const full = (await (await send(admin, receiptFor(first))).json()).batch;
  assert.deepEqual([full.lines.length, full.revision], [40, 2]);
  answers.receipt = async () => receiptOf(1);
  const over = await send(admin, receiptFor(full));
  assert.deepEqual(
    [over.status, (await over.json()).error.code],
    [409, "grocery_batch_full"],
  );
  const { batch } = await read();
  assert.deepEqual([batch.lines.length, batch.revision], [40, 2]);
});

test("a receipt with printed fractions and curly quotes still writes every line", async (context) => {
  const { admin, answers, send } = await setup(context);
  const printed = ["MILK ½ GAL", "REESE’S CUPS", "★★★", "FLOUR 1½ LB"];
  answers.receipt = async () => {
    const { receipt } = receiptOf(4);
    receipt.lines.forEach((line, index) => {
      line.name_suggestion = printed[index] ?? "";
    });
    return { status: "ok", receipt };
  };
  const reply = await send(admin, receiptPath);
  assert.equal(reply.status, 200);
  const { lines } = (await reply.json()).batch;
  assert.deepEqual(
    lines.map((line: { draft: { name?: string } }) => line.draft.name),
    ["MILK 1/2 GAL", "REESE'S CUPS", undefined, "FLOUR 1 1/2 LB"],
  );
});

test("a receipt with no readable lines is its own refusal and leaves the batch untouched", async (context) => {
  const { admin, answers, send, read } = await setup(context);
  const reply = {
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [{ text: JSON.stringify({ date: null, lines: [] }) }],
        },
      },
    ],
  };
  const extractor = realExtractor(
    vision,
    async () => Response.json(reply),
    createEgressPredicate(undefined, [], [vision.apiKey]),
  );
  answers.receipt = () =>
    extractor.receipt(png, "image/png", AbortSignal.timeout(5_000));
  const refused = await send(admin, receiptPath);
  assert.deepEqual(
    [refused.status, (await refused.json()).error.code, await read()],
    [422, "receipt_unreadable", { batch: null }],
  );
});

test("a label that finishes after the batch changed is refused and writes nothing", async (context) => {
  const { admin, answers, send, read, database } = await setup(context);
  const draft = (batch: Batch | null, name: string) =>
    json(admin, `${base}/draft`, {
      batch_id: batch?.id ?? null,
      batch_revision: batch?.revision ?? null,
      line: batch ? 1 : null,
      line_revision: batch ? batch.lines[0]?.revision : null,
      fields: { name },
    });
  const { batch: opened } = (await draft(null, "Example crisps")).body;
  let release = () => {};
  let reached = () => {};
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  answers.label = async () => {
    reached();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { status: "ok", label: { food } };
  };
  const pending = send(admin, labelFor(opened));
  await arrived;
  await draft(opened, "Edited while reading");
  release();
  const late = await pending;
  assert.deepEqual(
    [late.status, (await late.json()).error.code],
    [409, "grocery_batch_changed"],
  );
  const { batch } = await read();
  assert.deepEqual(
    [batch.lines[0].draft.name, batch.lines[0].draft.label],
    ["Edited while reading", undefined],
  );
  answers.label = async () => ({ status: "ok", label: { food } });
  const fresh = await (await send(admin, labelFor(batch))).json();
  assert.equal(fresh.batch.lines[0].draft.label.kcal, 150);
  // Confirm freezes this label into an owned food, which needs a label source.
  const stored = fresh.batch.lines[0].draft.label;
  assert.doesNotThrow(() => checkOwnedFood(database, ownedFoodValues(stored)));
  assert.equal((await send(admin, receiptFor(opened))).status, 409);
});

test("the real-provider gate reports a pass or fail per case and fails without a key", async () => {
  const lines = receiptItems.map(([name, quantity]) => ({
    name,
    quantity,
    package_size: null,
    unit_price: null,
  }));
  const label = {
    name: "Sample crisps",
    serving: { amount: 30, unit: "g" },
    package_size: null,
    servings_per_package: null,
    basis: "per_100_g",
    nutrients: { kcal: 500, protein_g: 6, carbs_g: 60, fat_g: 25, fiber_g: 3 },
  };
  const fake =
    (dropped: number) => async (_url: unknown, init?: RequestInit) => {
      const text = await new Response(init?.body).text();
      const truncated = text.includes('"maxOutputTokens":16');
      const reply = text.includes("nutrition label")
        ? label
        : { date: null, lines: lines.slice(dropped) };
      return Response.json({
        candidates: [
          {
            finishReason: truncated ? "MAX_TOKENS" : "STOP",
            content: { parts: [{ text: JSON.stringify(reply) }] },
          },
        ],
      });
    };
  const unsafe = createEgressPredicate(undefined, [], [vision.apiKey]);
  const run = async (dropped: number) =>
    (await runGate(vision, fake(dropped) as typeof fetch, unsafe)).map(
      ({ pass }) => pass,
    );
  assert.deepEqual(await run(0), [true, true, true]);
  assert.deepEqual(await run(1), [false, true, true]);
  const script = spawnSync(process.execPath, ["scripts/vision-gate.mts"], {
    env: {},
    encoding: "utf8",
  });
  assert.deepEqual(
    [script.status, script.stdout.startsWith("FAIL gate")],
    [1, true],
  );
});
