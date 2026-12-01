import assert from "node:assert/strict";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { createPhotoExtractor } from "../src/photo/extract.ts";
import { createVisionEstimator } from "../src/photo/vision.ts";
import { test } from "./support/hang-ceiling.ts";

const vision = {
  provider: "google",
  model: "fixture-model",
  apiKey: 'fixture"/key',
} as const;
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
const invalid = { status: "vision_invalid_response" };
const failed = { status: "vision_failed" };
const geminiText = (finishReason: string, ...texts: string[]) => ({
  candidates: [
    { finishReason, content: { parts: texts.map((text) => ({ text })) } },
  ],
});
const gemini = (value: unknown, finishReason = "STOP") =>
  geminiText(finishReason, JSON.stringify(value));
const predicateFor = (apiKey: string) =>
  configuredEgressPredicate({
    vision: { ...vision, apiKey },
    grocy: null,
    orderModel: null,
    usdaApiKey: undefined,
  });
const unsafe = predicateFor(vision.apiKey);
const fromEnvelope = (envelope: unknown, predicate = unsafe) =>
  createPhotoExtractor(vision, async () => Response.json(envelope), predicate);
const fromReply = (value: unknown) => fromEnvelope(gemini(value));
const bannedSchemaKeys =
  "$schema minLength maxLength minimum exclusiveMinimum minItems format pattern".split(
    " ",
  );
function assertProviderSchema(value: unknown) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.equal(bannedSchemaKeys.includes(key), false, key);
    assertProviderSchema(child);
  }
}

test("label converts serving, mass and volume bases and refuses incompatible or missing servings", async () => {
  for (const [basis, serving, expected] of [
    ["per_serving", label.serving, 120],
    ["per_100_g", label.serving, 60],
    ["per_100_ml", { amount: 0.025, unit: "l" }, 30],
  ] as const) {
    const value = await fromReply({ ...label, basis, serving }).label(
      image,
      "image/png",
      signal,
    );
    assert.deepEqual(value, {
      status: "ok",
      label: {
        food: {
          name: label.name,
          serving_size: serving.amount,
          serving_unit: serving.unit,
          provenance: "label",
          kcal: expected,
          protein_g: expected / 15,
          carbs_g: expected / 10,
          fat_g: expected / 30,
          fiber_g: null,
        },
        package_size: label.package_size,
        servings_per_package: 4,
      },
    });
  }
  for (const serving of [null, { amount: 50, unit: "ml" }]) {
    assert.deepEqual(
      await fromReply({ ...label, serving }).label(image, "image/png", signal),
      {
        status: "extraction_unconvertible",
      },
    );
  }
});

test("40 receipt lines pass as suggestions and 41 are refused whole", async () => {
  const result = await fromReply(receipt(40)).receipt(
    image,
    "image/png",
    signal,
  );
  assert.deepEqual(result, {
    status: "ok",
    receipt: {
      date_suggestion: "2026-01-01",
      lines: Array.from({ length: 40 }, () => ({
        name_suggestion: line.name,
        quantity_suggestion: line.quantity,
        package_size_suggestion: line.package_size,
        unit_price_suggestion: line.unit_price,
      })),
    },
  });
  assert.deepEqual(
    await fromReply(receipt(41)).receipt(image, "image/png", signal),
    { status: "receipt_too_long" },
  );
});

test("meal providers keep their original token settings", async () => {
  for (const provider of ["google", "anthropic"] as const) {
    const request = async (_url: unknown, init?: RequestInit) => {
      const body = await new Response(init?.body).json();
      if (provider === "google")
        assert.equal(
          Object.hasOwn(body.generationConfig, "maxOutputTokens"),
          false,
        );
      else assert.equal(body.max_tokens, 4096);
      return Response.json({});
    };
    const estimate = createVisionEstimator({ ...vision, provider }, request);
    assert.deepEqual(await estimate(image, "image/png", signal), invalid);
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
    const capped =
      provider === "google"
        ? geminiText("MAX_TOKENS", text)
        : anthropic("max_tokens", text);
    const refused =
      provider === "google"
        ? { ...capped, promptFeedback: { blockReason: "SAFETY" } }
        : anthropic("refusal", JSON.stringify(label));
    for (const [kind, reply, expected] of [
      ["receipt", capped, { status: "vision_incomplete" }],
      ["label", refused, invalid],
    ] as const) {
      const extractor = createPhotoExtractor(
        config,
        async (url, init) => {
          assert.equal(new URL(String(url)).search, "");
          const body = await new Response(init?.body).text();
          assert.equal(unsafe(body), false);
          const json = JSON.parse(body);
          const sent =
            provider === "google"
              ? json.contents[0].parts[0].inlineData
              : json.messages[0].content[0].source;
          assert.equal(sent.data, image.toString("base64"));
          assert.equal(sent.mimeType ?? sent.media_type, "image/png");
          assert.equal(
            json.generationConfig?.maxOutputTokens ?? json.max_tokens,
            kind === "receipt" ? 8192 : 4096,
          );
          const schema =
            json.generationConfig?.responseJsonSchema ??
            json.output_config?.format.schema;
          assert.equal(schema.type, "object");
          assertProviderSchema(schema);
          const headers = new Headers(init?.headers);
          assert.equal(
            headers.get(provider === "google" ? "x-goog-api-key" : "x-api-key"),
            vision.apiKey,
          );
          return Response.json(reply);
        },
        unsafe,
      );
      assert.deepEqual(
        await extractor[kind](image, "image/png", signal),
        expected,
      );
    }
  }
});

test("redirect, oversized reply and deadline cancel the response", async (context) => {
  const deadline = new AbortController();
  const timeout = context.mock.method(
    AbortSignal,
    "timeout",
    () => deadline.signal,
  );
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
          if (sent) {
            controller.close();
          } else if (mode === "oversized") {
            sent = true;
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  ...gemini(receipt(1)),
                  padding: " ".repeat(1_000_000),
                }),
              ),
            );
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const extractor = createPhotoExtractor(
      vision,
      async (_url, init) => {
        assert.equal(init?.redirect, "manual");
        return new Response(body, { status: mode === "redirect" ? 302 : 200 });
      },
      unsafe,
    );
    assert.deepEqual(
      await extractor.receipt(image, "image/png", signal),
      mode === "oversized" ? invalid : failed,
    );
    assert.equal(cancel.mock.callCount(), 1);
  }
  assert.deepEqual(
    timeout.mock.calls.map(({ arguments: args }) => args),
    [[30_000], [30_000], [30_000]],
  );
});

test("invalid envelopes, empty replies and extra keys are refused", async () => {
  for (const body of [
    "not JSON",
    "",
    "{}",
    JSON.stringify(gemini({ ...receipt(1), confirmed: true })),
    JSON.stringify(gemini(receipt(0))),
    JSON.stringify(gemini(receipt(1), "SAFETY")),
  ]) {
    const extractor = createPhotoExtractor(
      vision,
      async () => new Response(body),
      unsafe,
    );
    assert.deepEqual(
      await extractor.receipt(image, "image/png", signal),
      invalid,
    );
  }
});

test("vision egress refuses configured key forms in replies and blocks unsafe outbound text", async () => {
  const escaped = (secret: string) => JSON.stringify(secret).slice(1, -1);
  const encoded = encodeURIComponent(vision.apiKey);
  for (const name of [
    vision.apiKey,
    escaped(vision.apiKey),
    escaped(escaped(vision.apiKey)),
    encoded,
    encoded.replace(/%[0-9A-F]{2}/g, (triplet) => triplet.toLowerCase()),
  ]) {
    const extractor = fromReply({ ...receipt(1), lines: [{ ...line, name }] });
    assert.deepEqual(
      await extractor.receipt(image, "image/png", signal),
      invalid,
    );
  }
  for (const blocked of [
    "generativelanguage.googleapis.com",
    "Read every purchased item",
  ]) {
    const extractor = createPhotoExtractor(
      vision,
      async () => Response.json(gemini(receipt(1))),
      (text) => text.includes(blocked),
    );
    assert.deepEqual(
      await extractor.receipt(image, "image/png", signal),
      failed,
    );
  }
});

test("label refuses extra keys and overflow and preserves zero", async () => {
  const overflow = {
    ...label,
    serving: { amount: 1000, unit: "g" },
    nutrients: { ...label.nutrients, kcal: 1e308 },
  };
  for (const [value, expected] of [
    [{ ...label, extra: true }, invalid],
    [overflow, { status: "extraction_unconvertible" }],
  ] as const)
    assert.deepEqual(
      await fromReply(value).label(image, "image/png", signal),
      expected,
    );
  const zero = await fromReply({
    ...label,
    nutrients: { ...label.nutrients, kcal: 0 },
  }).label(image, "image/png", signal);
  assert.equal(zero.status === "ok" && zero.label.food.kcal, 0);
});

test("vision egress checks metadata, joined parts and escaped label fields", async () => {
  const encoded = encodeURIComponent(vision.apiKey);
  const joinedUnsafe = predicateFor('name":"Moonberry');
  const joinedText = JSON.stringify(label);
  const boundary = joinedText.indexOf(':"Moonberry');
  assert.ok(boundary > 0);
  const joined = geminiText(
    "STOP",
    joinedText.slice(0, boundary),
    joinedText.slice(boundary),
  );
  const escapedName = `\\u0066${JSON.stringify(vision.apiKey).slice(2, -1)}`;
  const text = JSON.stringify({ ...label, name: "placeholder" }).replace(
    "placeholder",
    escapedName,
  );
  for (const [layer, envelope, predicate] of [
    ["envelope", { ...gemini(label), metadata: encoded }],
    ["joined", joined, joinedUnsafe],
    ["decoded", geminiText("STOP", text)],
  ] as const)
    assert.deepEqual(
      await fromEnvelope(envelope, predicate).label(image, "image/png", signal),
      invalid,
      layer,
    );
});
