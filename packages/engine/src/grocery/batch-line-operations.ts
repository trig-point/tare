import { z } from "zod";
import { resolveGrocyOwner } from "../grocy/config.ts";
import {
  addSourceFood,
  type LookupAdapters,
  lookupBarcode,
  type OnlineLookupResult,
} from "../lookup/index.ts";
import { candidateCall } from "../lookup/operations.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { selectSourceFood } from "../queries/select-source-food.ts";
import { selectSourceFoodByKey } from "../queries/select-source-food-by-key.ts";
import { groceryBarcode } from "./barcode.ts";
import { evidenceSchema } from "./batch-lines.ts";
import {
  batchOutput,
  batchResponse,
  batchServices,
  browser,
} from "./batch-operations.ts";
import {
  type Draft,
  fieldsSchema,
  readGroceryBatch,
  upsertBatchLine,
} from "./batch-store.ts";
import { classifyLineBarcode } from "./order-setups.ts";

const id = z.number().int().positive();
const versions = z.strictObject({
  batch_id: id,
  batch_revision: z.number().int().nonnegative(),
  line: z.number().int().min(1).max(40),
  line_revision: z.number().int().nonnegative(),
});
const choiceSchema = z.union([
  z.strictObject({ source: z.enum(["off", "usda"]), source_food_id: id }),
  z.strictObject({ source: z.literal("usda"), fdc_id: id }),
]);
const shared = { ...browser, method: "POST" as const, output: batchOutput };
const path = "/api/pantry/groceries/batch";
type Candidates = NonNullable<Draft["candidates"]>;
type Choice = z.output<typeof choiceSchema>;
type Lookup = NonNullable<Draft["lookup"]>;

const evidenceName = (name: string) => name.trim().slice(0, 255);

function invalid(): never {
  throw new OperationError(400, "invalid_request");
}

function staged(draft: Draft, choice: Choice) {
  const candidate = draft.candidates?.find(
    (entry) =>
      entry.source === choice.source &&
      ("source_food_id" in choice
        ? entry.source_food_id === choice.source_food_id
        : entry.source === "usda" &&
          entry.source_food_id === undefined &&
          entry.fdc_id === choice.fdc_id),
  );
  return candidate ?? invalid();
}

function lineLookup(
  input: z.output<typeof versions>,
  context: OperationContext,
) {
  const owner = batchServices(context);
  const { database, config } = context;
  if (resolveGrocyOwner(database, owner.config) !== owner.userId)
    throw new OperationError(403, "forbidden");
  const versions = {
    batchId: input.batch_id,
    batchRevision: input.batch_revision,
    line: input.line,
    lineRevision: input.line_revision,
  };
  const check = () => {
    const { batch } = readGroceryBatch(database, owner);
    if (
      !batch ||
      batch.id !== versions.batchId ||
      batch.revision !== versions.batchRevision
    )
      throw new OperationError(409, "grocery_batch_changed");
    if (batch.connection !== "current")
      throw new OperationError(409, "grocery_connection_changed");
    const line = batch.lines.find(({ number }) => number === versions.line);
    if (!line || line.revision !== versions.lineRevision)
      throw new OperationError(409, "grocery_batch_changed");
    if (line.state !== "draft")
      throw new OperationError(409, "grocery_line_locked");
    return line.draft;
  };
  const draft = check();
  const unsafeText = (text: string) => configuredEgressPredicate(config)(text);
  const guard = (text: string) => {
    if (unsafeText(text)) throw new OperationError(400, "grocery_text_refused");
  };
  if (draft.name) guard(draft.name);
  const adapters = context.lookup;
  if (!adapters) throw new OperationError(503, "lookup_unavailable");
  const fenced =
    <Args extends unknown[], Result>(
      call: (...args: Args) => Promise<Result>,
    ) =>
    async (...args: Args) => {
      check();
      try {
        return await call(...args);
      } finally {
        check();
      }
    };
  const lookup: LookupAdapters = {
    usda: {
      ...adapters.usda,
      search: fenced(adapters.usda.search),
      fetchCandidate: fenced(adapters.usda.fetchCandidate),
    },
    off: {
      ...adapters.off,
      lookupBarcode: fenced(adapters.off.lookupBarcode),
    },
  };
  let rejected = 0;
  const options: OperationOptions = {
    unsafeEgress: unsafeText,
    collectLookup: (details) => {
      if (details.kind === "online") rejected = details.rejected;
    },
  };
  const commit = (
    evidence: Parameters<typeof upsertBatchLine>[1]["evidence"],
    fields: z.input<typeof fieldsSchema> = {},
  ) => ({
    status: 200 as const,
    body: batchResponse(
      upsertBatchLine(database, {
        ...owner,
        ...versions,
        writer: "browser",
        fields,
        evidence,
        unsafeText,
      }),
      unsafeText,
    ),
  });
  const stage = (
    result: OnlineLookupResult,
    fields: z.input<typeof fieldsSchema>,
  ) => {
    const candidates: Candidates = [];
    for (const {
      source,
      source_food_id,
      source_key,
      name: sourceName,
    } of result.foods) {
      const name = evidenceName(sourceName);
      if (source === "off") candidates.push({ source, source_food_id, name });
      else {
        const fdc_id = Number(source_key);
        if (id.safeParse(fdc_id).success)
          candidates.push({ source, source_food_id, fdc_id, name });
      }
    }
    const seen = new Set<string>();
    const staged = candidates
      .filter((candidate) => {
        const key =
          candidate.source === "usda"
            ? `usda:${candidate.fdc_id}`
            : `off:${candidate.source_food_id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 40);
    const { sources } = result;
    const lookupResult: Lookup["result"] =
      staged.length > 1 || result.result === "ambiguous"
        ? "ambiguous"
        : staged.length === 1
          ? "match"
          : sources.off === "ok" && sources.usda === "ok" && rejected === 0
            ? "no_match"
            : "needs_label";
    return commit(
      {
        candidates: staged,
        lookup: { result: lookupResult, sources, rejected },
      },
      fields,
    );
  };
  return { draft, guard, lookup, options, commit, stage };
}

export const groceryBatchLineOperations = [
  defineOperation({
    ...shared,
    name: "scan_grocery_line",
    path: `${path}/scan`,
    input: versions.extend({
      ...fieldsSchema.shape.barcode.unwrap().unwrap().shape,
      format: fieldsSchema.shape.barcode_format,
    }),
    async handler(input, context) {
      const line = lineLookup(input, context);
      const { code, amount, format } = input;
      if (!line.draft.name && !line.draft.barcode) invalid();
      line.guard(code);
      const classified = classifyLineBarcode(code, format ?? undefined);
      if (
        classified.kind === "refused" &&
        !(classified.reason === "barcode_not_retail" && /[A-Za-z]/.test(code))
      )
        throw new OperationError(400, classified.reason);
      const lookupCode =
        format === "upc_e"
          ? groceryBarcode(code, format).forms.find(
              (form) => form.length === 12,
            )
          : code;
      const result: OnlineLookupResult =
        lookupCode && /^\d{8,14}$/.test(lookupCode)
          ? await lookupBarcode(
              context.database,
              line.lookup,
              lookupCode,
              line.options,
            )
          : {
              result: "no_match",
              sources: { usda: "not_called", off: "not_called" },
              foods: [],
            };
      return line.stage(result, {
        barcode: { code, amount },
        barcode_format: format ?? null,
      });
    },
  }),
  defineOperation({
    ...shared,
    name: "pick_grocery_line",
    path: `${path}/pick`,
    input: versions.extend({ choice: choiceSchema }),
    async handler(input, context) {
      const line = lineLookup(input, context);
      if (line.draft.barcode) line.guard(line.draft.barcode.code);
      const { database } = context;
      const resolve = (candidate: Candidates[number]) => {
        const { source_food_id } = candidate;
        if (source_food_id !== undefined)
          return selectSourceFood(database, { id: source_food_id });
        if (candidate.source !== "usda") return invalid();
        return selectSourceFoodByKey(database, {
          source: candidate.source,
          source_key: String(candidate.fdc_id),
        });
      };
      const candidate = staged(line.draft, input.choice);
      if (
        candidate.source === "usda" &&
        candidate.source_food_id === undefined &&
        !resolve(candidate)
      ) {
        const { fdc_id } = candidate;
        await candidateCall(() =>
          addSourceFood(database, line.lookup, fdc_id, line.options),
        );
      }
      return line.commit((draft) => {
        const current = staged(draft, input.choice);
        const row = resolve(current);
        if (!row || row.source !== current.source) return invalid();
        const picked = evidenceSchema.shape.picked_source
          .unwrap()
          .strip()
          .safeParse({
            ...row,
            name: evidenceName(row.name),
            source_food_id: row.id,
          });
        return { picked_source: picked.success ? picked.data : invalid() };
      });
    },
  }),
];
