import { z } from "zod";
import type { VisionConfig } from "../config.ts";
import {
  discardBody,
  readVendorJson,
  unsafeVendorUrl,
  vendorSignal,
} from "../sources/vendor-request.ts";

import { photoLabel } from "./estimate-schema.ts";

export type ImageType = "image/jpeg" | "image/png" | "image/webp";
export type MediaType = ImageType | "application/pdf";
type VisionFailure = {
  status: "vision_failed" | "vision_rate_limited" | "vision_invalid_response";
};
type VisionResult = { status: "ok"; estimate: unknown } | VisionFailure;
type Incomplete = { status: "vision_incomplete" };

interface VisionCall<Result> {
  prompt: string;
  schema: object;
  outputCap: number;
  extraction?: true;
  parse: (value: unknown) => Result;
}

export type VisionEstimator = (
  image: Buffer,
  mediaType: ImageType,
  signal: AbortSignal,
) => Promise<VisionResult>;

const prompt = [
  "Name the visible foods in this meal photo, with one part per food and at most 12 parts.",
  "Use short names (up to 120 characters) and nonblank USDA search queries (up to 200 characters).",
  "Set packaged true for packaged or bottled items, including a photo of their label alone.",
  "If a readable nutrition label gives a serving size, copy its per-serving kcal, protein_g, carbs_g, fat_g and fiber_g. Use null for unreadable or missing nutrients. Copy the serving amount and unit, for example 250 ml or 1 bottle. Use only printed per-serving values, never a per-container or per-100 g column unless it is also one serving.",
  "For every part estimate grams and a plausible range (0 < grams_low <= grams <= grams_high <= 5000). For a packaged item estimate this weight for one serving. Set label to null if the serving size or every nutrient is unreadable.",
  "Return an empty parts array if no food is visible.",
].join(" ");

const { $schema: _schema, ...labelFormat } = z.toJSONSchema(photoLabel, {
  target: "draft-7",
  io: "input",
  override({ jsonSchema }) {
    delete jsonSchema.minimum;
    delete jsonSchema.exclusiveMinimum;
    delete jsonSchema.minLength;
    delete jsonSchema.maxLength;
  },
});
const nullableNumber = { type: ["number", "null"] };
const partProperties = {
  name: { type: "string" },
  search_query: { type: "string" },
  packaged: { type: "boolean" },
  label: { anyOf: [{ type: "null" }, labelFormat] },
  grams: nullableNumber,
  grams_low: nullableNumber,
  grams_high: nullableNumber,
};
const format = {
  type: "object",
  properties: {
    parts: {
      type: "array",
      items: {
        type: "object",
        properties: partProperties,
        required: Object.keys(partProperties),
        additionalProperties: false,
      },
    },
  },
  required: ["parts"],
  additionalProperties: false,
};

const anthropicEnvelope = z.object({
  stop_reason: z.literal("end_turn"),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
});

const geminiEnvelope = z.object({
  promptFeedback: z.object({ blockReason: z.never().optional() }).optional(),
  candidates: z.tuple([
    z.object({
      finishReason: z.literal("STOP"),
      content: z.object({
        parts: z.array(
          z.object({ text: z.string(), thought: z.boolean().optional() }),
        ),
      }),
    }),
  ]),
});

const anthropicIncomplete = z.object({ stop_reason: z.literal("max_tokens") });
const geminiIncomplete = z.object({
  promptFeedback: geminiEnvelope.shape.promptFeedback,
  candidates: z.tuple([z.object({ finishReason: z.literal("MAX_TOKENS") })]),
});

type RequestFormat = Pick<
  VisionCall<unknown>,
  "prompt" | "schema" | "outputCap" | "extraction"
>;

function anthropic(
  config: VisionConfig,
  mediaType: MediaType,
  data: string,
  call: RequestFormat,
) {
  return {
    url: "https://api.anthropic.com/v1/messages",
    headers: { "x-api-key": config.apiKey, "anthropic-version": "2026-10-21" },
    body: {
      model: config.model,
      max_tokens: call.outputCap,
      messages: [
        {
          role: "user",
          content: [
            {
              type: mediaType === "application/pdf" ? "document" : "image",
              source: { type: "base64", media_type: mediaType, data },
            },
            { type: "text", text: call.prompt },
          ],
        },
      ],
      output_config: { format: { type: "json_schema", schema: call.schema } },
    },
    incomplete: anthropicIncomplete,
    readText(envelope: unknown) {
      const result = anthropicEnvelope.safeParse(envelope);
      return result.success ? result.data.content[0].text : undefined;
    },
  };
}

function gemini(
  config: VisionConfig,
  mediaType: MediaType,
  data: string,
  call: RequestFormat,
) {
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`,
    headers: { "x-goog-api-key": config.apiKey },
    body: {
      contents: [
        {
          parts: [
            { inlineData: { mimeType: mediaType, data } },
            { text: call.prompt },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema: call.schema,
        ...(call.extraction ? { maxOutputTokens: call.outputCap } : {}),
      },
    },
    incomplete: geminiIncomplete,
    readText(envelope: unknown) {
      const result = geminiEnvelope.safeParse(envelope);
      return result.success
        ? result.data.candidates[0].content.parts
            .filter((part) => !part.thought)
            .map((part) => part.text)
            .join("")
        : undefined;
    },
  };
}

export function createVisionTransport(
  config: VisionConfig,
  request = fetch,
  unsafeEgress?: (payload: string) => boolean,
) {
  const adapter = config.provider === "anthropic" ? anthropic : gemini;
  return async <Result extends { status: string }>(
    image: Buffer,
    mediaType: MediaType,
    requestSignal: AbortSignal,
    call: VisionCall<Result>,
  ): Promise<Result | VisionFailure | Incomplete> => {
    const signal = vendorSignal({ signal: requestSignal }, 30_000);
    try {
      signal.throwIfAborted();
      const { url, headers, body, readText, incomplete } = adapter(
        config,
        mediaType,
        image.toString("base64"),
        call,
      );
      if (
        unsafeEgress &&
        (unsafeVendorUrl(new URL(url), unsafeEgress) ||
          unsafeEgress(
            JSON.stringify(adapter(config, mediaType, "", call).body),
          ))
      )
        return { status: "vision_failed" };
      const payload = JSON.stringify(body);
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        redirect: "manual",
        signal,
        duplex: "half",
        // Node fetch can replay a non-streamed request after HTTP 421.
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        }),
      };
      const response = await request(url, init);
      if (!response.ok) {
        discardBody(response);
        return {
          status:
            response.status === 429 ? "vision_rate_limited" : "vision_failed",
        };
      }
      try {
        const envelope: unknown = await readVendorJson(response, signal);
        signal.throwIfAborted();
        if (unsafeEgress?.(JSON.stringify(envelope)))
          return { status: "vision_invalid_response" };
        if (call.extraction && incomplete.safeParse(envelope).success)
          return { status: "vision_incomplete" };
        const text = readText(envelope);
        if (text === undefined || unsafeEgress?.(text))
          return { status: "vision_invalid_response" };
        let unsafeField = false;
        const estimate: unknown = JSON.parse(text, (_key, value: unknown) => {
          if (
            call.extraction &&
            typeof value === "string" &&
            unsafeEgress?.(value)
          )
            unsafeField = true;
          return value;
        });
        if (unsafeField || unsafeEgress?.(JSON.stringify(estimate)))
          return { status: "vision_invalid_response" };
        const result = call.parse(estimate);
        if (call.extraction && unsafeEgress?.(JSON.stringify(result)))
          return { status: "vision_invalid_response" };
        return result;
      } catch (error) {
        if (
          !signal.aborted &&
          (error instanceof SyntaxError ||
            (error instanceof Error && error.message === "invalid_response"))
        )
          return { status: "vision_invalid_response" };
        return { status: "vision_failed" };
      }
    } catch {
      return { status: "vision_failed" };
    }
  };
}

export function createVisionEstimator(
  config: VisionConfig,
  request = fetch,
  unsafeEgress?: (payload: string) => boolean,
): VisionEstimator {
  const transport = createVisionTransport(config, request, unsafeEgress);
  return async (image, mediaType, signal) => {
    const result = await transport(image, mediaType, signal, {
      prompt,
      schema: format,
      outputCap: 4096,
      parse: (estimate) => ({ status: "ok" as const, estimate }),
    });
    return result.status === "vision_incomplete"
      ? { status: "vision_invalid_response" }
      : result;
  };
}
