import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/middleware.ts";
import { currentPerson } from "../auth/middleware.ts";
import { batchResponse } from "../grocery/batch-operations.ts";
import {
  addReceiptLines,
  batchRevisionSchema,
  fieldsSchema,
  upsertBatchLine,
} from "../grocery/batch-store.ts";
import { findable } from "../grocy/grocery.ts";
import { OperationError } from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { createPhotoExtractor } from "./extract.ts";
import { type PhotoDeps, photoGuards, withPhotoImage } from "./mount.ts";
import type { ImageType } from "./vision.ts";

export const receiptPhotoPath = "/api/pantry/groceries/batch/photo/receipt";
export const labelPhotoPath = "/api/pantry/groceries/batch/photo/label";
export interface ExtractionOptions {
  extractor?: ReturnType<typeof createPhotoExtractor>;
}

const identifier = z
  .string()
  .regex(/^[1-9][0-9]{0,14}$/)
  .transform(Number);
const revision = z
  .string()
  .transform((text) => (/^[0-9]{1,15}$/.test(text) ? Number(text) : text))
  .pipe(batchRevisionSchema);
const lineNumber = z
  .string()
  .regex(/^[1-9][0-9]?$/)
  .transform(Number)
  .pipe(z.number().max(40));
const receiptQuery = z.union([
  z.strictObject({ batch_id: identifier, batch_revision: revision }),
  z.strictObject({}),
]);
const labelQuery = z.strictObject({
  batch_id: identifier,
  batch_revision: revision,
  line: lineNumber,
  line_revision: revision,
});
const plainPrint: Record<string, string> = {
  "½": "1/2",
  "¼": "1/4",
  "¾": "3/4",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
};
const nameRule = fieldsSchema.shape.name.unwrap().unwrap();

// Printed names may hold characters the product-name rule refuses; drop those so one name cannot fail the receipt.
function suggestedName(printed: string) {
  const plain = [
    ...printed.replace(/\s+/g, " ").replace(/([0-9])([½¼¾])/g, "$1 $2"),
  ]
    .map((character) => plainPrint[character] ?? character)
    .join("");
  const kept = [...plain]
    .filter((character) => character === " " || findable(character))
    .join("")
    .replace(/ +/g, " ")
    .trim();
  const name = kept.slice(0, nameRule.maxLength ?? kept.length).trim();
  return nameRule.safeParse(name).success ? { name } : {};
}
const unfinished = new Set([
  "vision_incomplete",
  "receipt_too_long",
  "receipt_unreadable",
  "extraction_unconvertible",
]);

/** Reads receipt and label photos with the model, then records one revision-checked draft write. */
export function mountPhotoExtraction(
  app: Hono<AuthEnv>,
  deps: PhotoDeps & ExtractionOptions,
) {
  const { config, database, clock } = deps;
  const extractor =
    deps.extractor ??
    (config.vision &&
      createPhotoExtractor(
        config.vision,
        fetch,
        configuredEgressPredicate(config),
      ));
  const unsafeText = configuredEgressPredicate(config);
  const services = (context: Context<AuthEnv>) => {
    if (!config.grocy) throw new OperationError(503, "pantry_disabled");
    return {
      config: config.grocy,
      userId: currentPerson(context).id,
      clock,
      timezone: config.timezone,
      unsafeText,
    };
  };
  const refusal = (context: Context<AuthEnv>, code: string) =>
    context.json({ error: { code } }, unfinished.has(code) ? 422 : 503);

  type Extractor = NonNullable<typeof extractor>;
  const route = <Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    write: (
      context: Context<AuthEnv>,
      call: {
        query: z.output<Schema>;
        image: Buffer;
        type: ImageType;
        extractor: Extractor;
      },
    ) => Promise<Response>,
  ) =>
    app.on(
      ["POST"],
      [path],
      ...photoGuards(deps, { ownerOnly: true }),
      async (context) => {
        const query = schema.safeParse(context.req.query());
        if (!query.success) throw new OperationError(400, "invalid_request");
        if (!extractor)
          return context.json({ error: { code: "vision_unavailable" } }, 503);
        return withPhotoImage(context, (image, type) =>
          write(context, { query: query.data, image, type, extractor }),
        );
      },
    );

  route(receiptPhotoPath, receiptQuery, async (context, call) => {
    const { query, image, type, extractor } = call;
    const result = await extractor.receipt(image, type, context.req.raw.signal);
    if (result.status !== "ok") return refusal(context, result.status);
    const { date_suggestion, lines } = result.receipt;
    const snapshot = addReceiptLines(database, {
      ...services(context),
      batchId: "batch_id" in query ? query.batch_id : null,
      batchRevision: "batch_id" in query ? query.batch_revision : null,
      lines: lines.map(({ name_suggestion, quantity_suggestion }) => ({
        ...suggestedName(name_suggestion),
        ...(quantity_suggestion === null
          ? {}
          : { amount: quantity_suggestion }),
        ...(date_suggestion === null
          ? {}
          : { purchased_date: date_suggestion }),
      })),
    });
    return context.json(batchResponse(snapshot, unsafeText), 200);
  });

  route(labelPhotoPath, labelQuery, async (context, call) => {
    const { query, image, type, extractor } = call;
    const result = await extractor.label(image, type, context.req.raw.signal);
    if (result.status !== "ok") return refusal(context, result.status);
    const snapshot = upsertBatchLine(database, {
      ...services(context),
      batchId: query.batch_id,
      batchRevision: query.batch_revision,
      line: query.line,
      lineRevision: query.line_revision,
      writer: "browser",
      fields: {},
      evidence: { label: { ...result.label.food, source: "Package label" } },
    });
    return context.json(batchResponse(snapshot, unsafeText), 200);
  });
}
