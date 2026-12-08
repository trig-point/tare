import assert from "node:assert/strict";
import { createEgressPredicate } from "../src/pantry/egress.ts";
import { createPhotoExtractor } from "../src/photo/extract.ts";
import { createVisionEstimator } from "../src/photo/vision.ts";
import { test } from "./support/hang-ceiling.ts";

const apiKey = 'fixture"/key';
const vision = { provider: "google", model: "fixture-model", apiKey } as const;
const mime = "image/png";
const image = Buffer.from("synthetic image bytes and metadata");
const signal = new AbortController().signal;
const line = {
  name: "Moonberry Cubes",
  quantity: 2,
  package_size: { amount: 40, unit: "g" },
  unit_price: 1.25,
};
const receipt = (count: number) => ({
  date: "2026-01-01",
  lines: Array.from({ length: count }, () => line),
});
const label = {
  name: line.name,
  serving: { amount: 0.05, unit: "kg" },
  package_size: { amount: 200, unit: "g" },
  servings_per_package: 4,
  basis: "per_100_g",
  nutrients: { kcal: 120, protein_g: 8, carbs_g: 12, fat_g: 4, fiber_g: null },
};
const withKcal = (kcal: number, amount = 50) => {
  const nutrients = { ...label.nutrients, kcal };
  return { ...label, serving: { amount, unit: "g" }, nutrients };
};
const invalid = { status: "vision_invalid_response" };
const failed = { status: "vision_failed" };
const geminiText = (finishReason: string, ...texts: string[]) => {
  const parts = texts.map((text) => ({ text }));
  return { candidates: [{ finishReason, content: { parts } }] };
};
const gemini = (value: unknown, finishReason = "STOP") =>
  geminiText(finishReason, JSON.stringify(value));
const predicateFor = (apiKey: string) =>
  createEgressPredicate(undefined, [], [apiKey]);
const unsafe = predicateFor(vision.apiKey);
const digits = predicateFor("12345678");
const escapeJson = (value: string) => JSON.stringify(value).slice(1, -1);
const fromEnvelope = (envelope: unknown, predicate = unsafe) =>
  createPhotoExtractor(vision, async () => Response.json(envelope), predicate);
const fromReply = (value: unknown) => fromEnvelope(gemini(value));
const extractReceipt = (extractor: ReturnType<typeof createPhotoExtractor>) =>
  extractor.receipt(image, mime, signal);
const extractLabel = (extractor: ReturnType<typeof createPhotoExtractor>) =>
  extractor.label(image, mime, signal);
const unconvertible = { status: "extraction_unconvertible" };
const bannedKey =
  /^(?:\$schema|minLength|maxLength|minimum|exclusiveMinimum|minItems|format|pattern)$/;
function assertProviderSchema(schema: object) {
  JSON.stringify(schema, (key, value: unknown) => {
    assert.equal(bannedKey.test(key), false, key);
    return value;
  });
}

test("label converts serving, mass and volume bases and refuses incompatible or missing servings", async () => {
  for (const [basis, serving, expected] of [
    ["per_serving", label.serving, 120],
    ["per_100_g", label.serving, 60],
    ["per_100_ml", { amount: 0.025, unit: "l" }, 30],
  ] as const) {
    const result = await extractLabel(fromReply({ ...label, basis, serving }));
    assert.equal(result.status, "ok");
    assert.deepEqual(result.label, {
      food: {
        ...label.nutrients,
        name: label.name,
        serving_size: serving.amount,
        serving_unit: serving.unit,
        provenance: "label",
        kcal: expected,
        protein_g: expected / 15,
        carbs_g: expected / 10,
        fat_g: expected / 30,
      },
      package_size: label.package_size,
      servings_per_package: 4,
    });
  }
  for (const serving of [null, { amount: 50, unit: "ml" }]) {
    const result = await extractLabel(fromReply({ ...label, serving }));
    assert.deepEqual(result, unconvertible);
  }
});

test("40 receipt lines pass as suggestions and 41 are refused whole", async () => {
  const result = await extractReceipt(fromReply(receipt(40)));
  const suggestion = {
    name_suggestion: line.name,
    quantity_suggestion: line.quantity,
    package_size_suggestion: line.package_size,
    unit_price_suggestion: line.unit_price,
  };
  const lines = Array.from({ length: 40 }, () => suggestion);
  const expected = { date_suggestion: "2026-01-01", lines };
  assert.deepEqual(result, { status: "ok", receipt: expected });
  assert.deepEqual(await extractReceipt(fromReply(receipt(41))), {
    status: "receipt_too_long",
  });
});

test("meal providers keep their original token settings", async () => {
  for (const provider of ["google", "anthropic"] as const) {
    const request: typeof fetch = async (_url, init) => {
      const body = await new Response(init?.body).json();
      if (provider === "google")
        assert.ok(!Object.hasOwn(body.generationConfig, "maxOutputTokens"));
      else assert.equal(body.max_tokens, 4096);
      return Response.json({});
    };
    const estimate = createVisionEstimator({ ...vision, provider }, request);
    assert.deepEqual(await estimate(image, mime, signal), invalid);
  }
});

test("both providers get a token cap and discard replies stopped at that cap", async () => {
  for (const provider of ["google", "anthropic"] as const) {
    const config = { ...vision, provider };
    const text = '{"name":';
    const anthropic = (stop_reason: string, text: string) => ({
      stop_reason,
      content: [{ type: "text", text }],
    });
    const google = provider === "google";
    const capped = google
      ? geminiText("MAX_TOKENS", text)
      : anthropic("max_tokens", text);
    const refused = google
      ? { ...capped, promptFeedback: { blockReason: "SAFETY" } }
      : anthropic("refusal", JSON.stringify(label));
    for (const [extract, reply, expected, cap] of [
      [extractReceipt, capped, { status: "vision_incomplete" }, 8192],
      [extractLabel, refused, invalid, 4096],
    ] as const) {
      const request: typeof fetch = async (url, init) => {
        assert.equal(new URL(String(url)).search, "");
        const body = await new Response(init?.body).text();
        assert.equal(unsafe(body), false);
        const json = JSON.parse(body);
        const { generationConfig: gen, output_config: output } = json;
        const sent = gen
          ? json.contents[0].parts[0].inlineData
          : json.messages[0].content[0].source;
        assert.equal(sent.data, image.toString("base64"));
        assert.equal(sent.mimeType ?? sent.media_type, mime);
        assert.equal(gen?.maxOutputTokens ?? json.max_tokens, cap);
        const schema = gen?.responseJsonSchema ?? output.format.schema;
        assert.equal(schema.type, "object");
        assertProviderSchema(schema);
        const header = google ? "x-goog-api-key" : "x-api-key";
        assert.equal(new Headers(init?.headers).get(header), vision.apiKey);
        return Response.json(reply);
      };
      const result = await extract(
        createPhotoExtractor(config, request, unsafe),
      );
      assert.deepEqual(result, expected);
    }
  }
});

test("redirect, oversized reply and deadline cancel the response", async (context) => {
  const deadline = new AbortController();
  const deadlineSignal = () => deadline.signal;
  const timeout = context.mock.method(AbortSignal, "timeout", deadlineSignal);
  const huge = { ...gemini(receipt(1)), padding: " ".repeat(1_000_000) };
  const bytes = new TextEncoder().encode(JSON.stringify(huge));
  for (const mode of ["redirect", "oversized", "deadline"]) {
    const cancel = context.mock.fn();
    let sent = false;
    const body = new ReadableStream(
      {
        pull(controller) {
          if (mode === "deadline") {
            queueMicrotask(() => deadline.abort());
            return;
          }
          if (sent) controller.close();
          else controller.enqueue(bytes);
          sent = true;
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const request: typeof fetch = async (_url, init) => {
      assert.equal(init?.redirect, "manual");
      return new Response(body, { status: mode === "redirect" ? 302 : 200 });
    };
    const extractor = createPhotoExtractor(vision, request, unsafe);
    const result = await extractReceipt(extractor);
    assert.deepEqual(result, mode === "oversized" ? invalid : failed);
    assert.equal(cancel.mock.callCount(), 1);
  }
  const deadlines = timeout.mock.calls.map(({ arguments: args }) => args[0]);
  assert.deepEqual(deadlines, [30_000, 30_000, 30_000]);
});

test("invalid envelopes, empty replies and extra keys are refused", async () => {
  const malformed = [
    {},
    gemini({ ...receipt(1), confirmed: true }),
    gemini(receipt(1), "SAFETY"),
  ];
  const bodies = [
    "not JSON",
    "",
    ...malformed.map((body) => JSON.stringify(body)),
  ];
  for (const body of bodies) {
    const request = async () => new Response(body);
    const extractor = createPhotoExtractor(vision, request, unsafe);
    assert.deepEqual(await extractReceipt(extractor), invalid);
  }
});

test("a receipt with no lines is refused as unreadable, not invalid", async () => {
  const extractor = fromReply(receipt(0));
  assert.deepEqual(await extractReceipt(extractor), {
    status: "receipt_unreadable",
  });
});

test("vision egress refuses configured key forms in replies and blocks unsafe outbound text", async () => {
  const encoded = encodeURIComponent(vision.apiKey);
  for (const name of [
    vision.apiKey,
    escapeJson(vision.apiKey),
    encoded,
    encoded.replace(/%[0-9A-F]{2}/g, (triplet) => triplet.toLowerCase()),
  ]) {
    const reply = fromReply({ ...receipt(1), lines: [{ ...line, name }] });
    assert.deepEqual(await extractReceipt(reply), invalid);
  }
  const host = "generativelanguage.googleapis.com";
  const blockedText = [host, "Read every purchased item"];
  for (const blocked of blockedText) {
    const predicate = (text: string) => text.includes(blocked);
    const reply = fromEnvelope(gemini(receipt(1)), predicate);
    assert.deepEqual(await extractReceipt(reply), failed);
  }
});

test("label refuses extra keys and overflow and preserves zero", async () => {
  const extra = fromReply({ ...label, extra: true });
  assert.deepEqual(await extractLabel(extra), invalid);
  const overflow = await extractLabel(fromReply(withKcal(1e308, 1000)));
  assert.deepEqual(overflow, unconvertible);
  const zero = await extractLabel(fromReply(withKcal(0)));
  assert.equal(zero.status === "ok" && zero.label.food.kcal, 0);
});

test("vision egress checks metadata, joined parts and escaped label fields", async () => {
  const joinedKey = 'name" : "Moonberry';
  const joined = JSON.stringify(label).replace('name":"Moonberry', joinedKey);
  const boundary = joined.indexOf("Moonberry");
  const escaped = escapeJson(escapeJson(vision.apiKey));
  const text = JSON.stringify({ ...label, name: escaped });
  const parts = [joined.slice(0, boundary), joined.slice(boundary)];
  const split = geminiText("STOP", ...parts);
  for (const [layer, envelope, predicate] of [
    ["envelope", { ...gemini(label), metadata: vision.apiKey }],
    ["joined", split, predicateFor(joinedKey)],
    ["decoded", geminiText("STOP", text)],
  ] as const) {
    const result = await extractLabel(fromEnvelope(envelope, predicate));
    assert.deepEqual(result, invalid, layer);
  }
});

test("vision egress checks the serialized estimate for numeric keys", async () => {
  const text = JSON.stringify(label).replace(
    '"kcal":120',
    '"kcal":1.2345678e7',
  );
  const reply = fromEnvelope(geminiText("STOP", text), digits);
  assert.deepEqual(await extractLabel(reply), invalid);
});

test("vision egress checks the serialized result after label scaling", async () => {
  const value = withKcal(6172839, 200);
  const reply = fromEnvelope(gemini(value), digits);
  assert.deepEqual(await extractLabel(reply), invalid);
});
