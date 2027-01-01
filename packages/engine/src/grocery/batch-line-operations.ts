import { z } from "zod";
import { writeTransaction } from "../db.ts";
import {
  checkOwnedFood,
  editOwnedFood,
  ownedFoodValues,
} from "../foods/create.ts";
import { resolveGrocyOwner } from "../grocy/config.ts";
import {
  addSourceFood,
  CandidateError,
  type LookupAdapters,
  lookupBarcode,
  type OnlineLookupResult,
  searchFoodCandidates,
  searchOnline,
} from "../lookup/index.ts";
import { candidateCall } from "../lookup/operations.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectSourceFood } from "../queries/select-source-food.ts";
import { selectSourceFoodByKey } from "../queries/select-source-food-by-key.ts";
import { groceryBarcode } from "./barcode.ts";
import { type Draft, fieldsSchema } from "./batch-draft.ts";
import {
  definiteMiss,
  evidenceSchema,
  stockIntentSchema,
} from "./batch-lines.ts";
import {
  batchOutput,
  batchResponse,
  batchServices,
  browser,
} from "./batch-operations.ts";
import {
  batchRevisionSchema,
  readGroceryBatch,
  upsertBatchLine,
} from "./batch-store.ts";
import { classifyLineBarcode } from "./order-setups.ts";

const id = z.number().int().positive();
const versions = z.strictObject({
  batch_id: id,
  batch_revision: batchRevisionSchema,
  line: z.number().int().min(1).max(40),
  line_revision: batchRevisionSchema,
});
const choiceSchema = z.union([
  z.strictObject({ source: z.enum(["off", "usda"]), source_food_id: id }),
  z.strictObject({ source: z.literal("usda"), fdc_id: id }),
]);
const labelInput = evidenceSchema.shape.label
  .unwrap()
  .omit({ provenance: true })
  .extend({ source: z.string().trim().min(1).max(255) });
const manualInput = evidenceSchema.shape.manual_nutrients
  .unwrap()
  .omit({ provenance: true });
const [existingUnit, newUnit] = stockIntentSchema.shape.unit.options;
const stockUnitInput = z.union([
  existingUnit.extend({ name: stockIntentSchema.shape.stock_unit }),
  newUnit,
]);
const shared = { ...browser, method: "POST" as const, output: batchOutput };
const path = "/api/pantry/groceries/batch";
export type Candidates = NonNullable<Draft["candidates"]>;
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

function batchLine(
  input: z.output<typeof versions>,
  context: OperationContext,
  reportReset: boolean,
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
    if (reportReset && readConnection(database)?.reset_required)
      throw new OperationError(503, "pantry_reset_required");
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
  return { owner, check, draft, guard, commit, unsafeText };
}

/** The candidates and lookup record a line keeps after a vendor lookup. */
export function lookupEvidence(
  result: Pick<OnlineLookupResult, "result" | "sources"> & {
    foods: readonly Pick<
      OnlineLookupResult["foods"][number],
      "source" | "source_food_id" | "source_key" | "name"
    >[];
  },
  rejected: number,
  extra: Candidates = [],
) {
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
  const staged = [...candidates, ...extra]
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
        : definiteMiss(sources, rejected)
          ? "no_match"
          : "needs_label";
  return {
    candidates: staged,
    lookup: { result: lookupResult, sources, rejected },
  };
}

function lineLookup(
  input: z.output<typeof versions>,
  context: OperationContext,
  reportReset = false,
) {
  const { draft, guard, check, commit, unsafeText } = batchLine(
    input,
    context,
    reportReset,
  );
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
      searchCandidates: fenced(adapters.usda.searchCandidates),
    },
    off: {
      ...adapters.off,
      lookupBarcode: fenced(adapters.off.lookupBarcode),
      searchName: fenced(adapters.off.searchName),
    },
  };
  let rejected = 0;
  const options: OperationOptions = {
    unsafeEgress: unsafeText,
    collectLookup: (details) => {
      if (details.kind === "online") rejected = details.rejected;
    },
  };
  const stage = (
    result: OnlineLookupResult,
    fields: z.input<typeof fieldsSchema>,
    extra: Candidates = [],
  ) => commit(lookupEvidence(result, rejected, extra), fields);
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
  defineOperation({
    ...shared,
    name: "search_grocery_line",
    path: `${path}/search`,
    input: versions,
    async handler(input, context) {
      const line = lineLookup(input, context, true);
      const { name } = line.draft;
      if (!name) return invalid();
      const result = await searchOnline(
        context.database,
        line.lookup,
        name,
        undefined,
        line.options,
      );
      const candidates: Candidates = [];
      if (line.lookup.usda.configured) {
        try {
          for (const {
            fdc_id,
            name: candidateName,
          } of await searchFoodCandidates(
            line.lookup,
            name,
            40,
            line.options,
          )) {
            if (id.safeParse(fdc_id).success)
              candidates.push({
                source: "usda",
                fdc_id,
                name: evidenceName(candidateName),
              });
          }
        } catch (error) {
          if (!(error instanceof CandidateError)) throw error;
          if (result.sources.usda !== "rate_limited")
            result.sources.usda =
              error.code === "lookup_rate_limited"
                ? "rate_limited"
                : "unavailable";
        }
      }
      return line.stage(result, {}, candidates);
    },
  }),
  defineOperation({
    ...shared,
    name: "rename_grocery_line",
    path: `${path}/rename`,
    input: versions.extend({ name: fieldsSchema.shape.name.unwrap().unwrap() }),
    handler(input, context) {
      const line = batchLine(input, context, true);
      line.guard(input.name);
      return line.commit(undefined, { name: input.name });
    },
  }),
  defineOperation({
    ...shared,
    name: "edit_grocery_line_food_kcal",
    path: `${path}/food-kcal`,
    input: versions.extend({ kcal: fieldsSchema.shape.kcal.unwrap().unwrap() }),
    handler(input, context) {
      const line = batchLine(input, context, true);
      const { database } = context;
      writeTransaction(database, (scope) => {
        const draft = line.check();
        if (!draft.food_id) return invalid();
        line.guard(JSON.stringify(draft));
        const owner = { id: draft.food_id, user_id: line.owner.userId };
        const food = editOwnedFood(scope, owner, { kcal: input.kcal });
        if (input.kcal === 0 && food.provenance !== "label")
          throw new OperationError(400, "unverified_zero_kcal");
      });
      return line.commit(undefined);
    },
  }),
  defineOperation({
    ...shared,
    name: "attach_grocery_line_label",
    path: `${path}/label`,
    input: versions.extend(labelInput.shape),
    handler(input, context) {
      const line = batchLine(input, context, true);
      line.guard(JSON.stringify(input));
      const {
        batch_id: _batchId,
        batch_revision: _batchRevision,
        line: _number,
        line_revision: _revision,
        ...label
      } = input;
      return line.commit({ label: { ...label, provenance: "label" } });
    },
  }),
  defineOperation({
    ...shared,
    name: "set_grocery_line_nutrients",
    path: `${path}/nutrients`,
    input: versions.extend(manualInput.shape),
    handler(input, context) {
      const line = batchLine(input, context, true);
      line.guard(JSON.stringify(input));
      if (input.kcal === 0)
        throw new OperationError(400, "unverified_zero_kcal");
      const {
        batch_id: _batchId,
        batch_revision: _batchRevision,
        line: _number,
        line_revision: _revision,
        ...nutrients
      } = input;
      return line.commit({
        manual_nutrients: { ...nutrients, provenance: "estimated" },
      });
    },
  }),
  defineOperation({
    ...shared,
    name: "confirm_grocery_line_stock_unit",
    path: `${path}/stock-unit`,
    input: versions.extend({ unit: stockUnitInput }),
    handler(input, context) {
      const line = batchLine(input, context, true);
      line.guard(JSON.stringify(input));
      const { amount, stock_intent, food_id, picked_source } = line.draft;
      if (!stock_intent || amount == null) return invalid();
      if (picked_source && !food_id)
        checkOwnedFood(
          context.database,
          ownedFoodValues({ ...picked_source, provenance: "label" }),
        );
      const selection = input.unit;
      const stock_unit =
        "id" in selection ? selection.name : selection.create.name;
      const unit = "id" in selection ? { id: selection.id } : selection;
      return line.commit(
        { stock_confirmation: { amount, unit: stock_unit, unit_target: unit } },
        { stock_intent: { ...stock_intent, stock_unit, unit } },
      );
    },
  }),
];
