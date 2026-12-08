import { foldName } from "@tare/nutrition";
import { z } from "zod";
import { groceryBarcode } from "../grocery/barcode.ts";
import {
  type Candidates,
  lookupEvidence,
} from "../grocery/batch-line-operations.ts";
import { definiteMiss, evidenceSchema } from "../grocery/batch-lines.ts";
import {
  type Draft,
  readGroceryBatch,
  upsertBatchLine,
} from "../grocery/batch-store.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import type { createGroceryClient } from "../grocy/grocery.ts";
import { operations } from "../operations/index.ts";
import {
  executeOperation,
  type OperationDependencies,
  OperationError,
  type OperationIdentity,
  type OperationOptions,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import type { VendorRequest } from "../sources/vendor-request.ts";
import type { AgentToolInput, AgentToolName } from "./client.ts";

export interface ToolContext {
  /** Carries the turn's budgeted vendor adapters. */
  deps: OperationDependencies;
  identity: OperationIdentity;
  owner: { userId: number; config: GrocyConfig };
  grocery: ReturnType<typeof createGroceryClient>;
  call: Required<
    Pick<VendorRequest, "signal" | "vendorCalls" | "unsafeEgress">
  >;
  progress: Set<number>;
}

type Bound = Exclude<ReturnType<typeof bind>, { error: string }>;
type Sources = NonNullable<
  z.output<typeof evidenceSchema.shape.lookup>
>["sources"];
const grocyListBound = 500;
const nameLimit = 5;
const sources = evidenceSchema.shape.lookup.unwrap().shape.sources;
const lookupBody = z.looseObject({
  result: z.enum(["match", "ambiguous", "no_match"]),
  foods: z.array(z.looseObject({ name: z.string() })),
  sources,
});
const stageable = z.looseObject({
  source: z.enum(["usda", "off"]),
  source_food_id: z.int().positive(),
  source_key: z.string(),
  name: z.string(),
});

const operation = (name: string) => {
  const found = operations.find((entry) => entry.name === name);
  if (!found) throw new Error(`Unknown operation ${name}`);
  return found;
};
const options = (
  { call }: ToolContext,
  extra: OperationOptions = {},
): OperationOptions => ({ ...call, skipHomeAssistantRefresh: true, ...extra });
const names = (foods: readonly { name: string }[]) =>
  foods.slice(0, nameLimit).map(({ name }) => name);

/** The line must exist in the current batch and still be a draft; the model only names a number. */
function bind(context: ToolContext, number: number) {
  const { database, config, clock } = context.deps;
  const { batch } = readGroceryBatch(database, {
    ...context.owner,
    clock,
    timezone: config.timezone,
  });
  const line = batch?.lines.find((entry) => entry.number === number);
  if (!batch || !line || line.state !== "draft")
    return { error: "invalid_line" } as const;
  if (batch.connection !== "current")
    return { error: "connection_changed" } as const;
  return {
    number,
    draft: line.draft,
    provenance: line.provenance,
    versions: {
      batchId: batch.id,
      batchRevision: batch.revision,
      line: number,
      lineRevision: line.revision,
    },
  };
}

/** One revision-checked write against the versions the tool read; a refusal is data, not a crash. */
function write(
  context: ToolContext,
  bound: Bound,
  input: {
    writer: "model" | "wrapper";
    fields?: unknown;
    evidence?: Parameters<typeof upsertBatchLine>[1]["evidence"];
  },
) {
  const { database, config, clock } = context.deps;
  // A caller that has gone must not leave a write behind.
  context.call.signal.throwIfAborted();
  try {
    upsertBatchLine(database, {
      ...context.owner,
      clock,
      timezone: config.timezone,
      ...bound.versions,
      writer: input.writer,
      fields: input.fields ?? {},
      evidence: input.evidence,
      unsafeText: configuredEgressPredicate(config),
    });
    context.progress.add(bound.number);
    return { saved: true };
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return { saved: false, refused: error.code, fields: error.issues };
  }
}

const lineTool =
  <Name extends AgentToolName>(
    run: (
      context: ToolContext,
      bound: Bound,
      input: AgentToolInput<Name>,
    ) => Promise<object>,
  ) =>
  async (context: ToolContext, input: AgentToolInput<Name>) => {
    const bound = bind(context, input.line);
    return "error" in bound ? bound : run(context, bound, input);
  };

export function lookupOutcome(
  result: "match" | "ambiguous" | "no_match",
  found: Sources,
  rejected: number,
) {
  if (result !== "no_match") return result;
  if (found.usda === "skipped" && found.off === "skipped")
    return "lookup_unavailable";
  // Both not_called: the cache answered for good.
  const cached = found.usda === "not_called" && found.off === "not_called";
  return cached || definiteMiss(found, rejected)
    ? "definite_miss"
    : "needs_label";
}

/** A refused operation is data for the model; anything else is a wiring bug and rethrows. */
async function readOperation(
  context: ToolContext,
  name: string,
  input: object,
  extra?: OperationOptions,
) {
  try {
    const { body } = await executeOperation(
      operation(name),
      input,
      context.identity,
      context.deps,
      options(context, extra),
    );
    return { body };
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return { refused: error.code };
  }
}

/** What the model hears for a stored lookup: only a lookup every source answered is a definite miss. */
function storedOutcome(lookup: NonNullable<Draft["lookup"]>) {
  const { result, sources, rejected } = lookup;
  if (result === "match" || result === "ambiguous") return result;
  if (sources.usda === "skipped" && sources.off === "skipped")
    return "lookup_unavailable";
  return result === "no_match" && definiteMiss(sources, rejected)
    ? "definite_miss"
    : "needs_label";
}

async function vendorLookup(
  context: ToolContext,
  bound: Bound,
  name: "lookup_barcode" | "search_online",
  input: object,
) {
  let rejected = 0;
  const read = await readOperation(context, name, input, {
    collectLookup: (details) => {
      if (details.kind === "online") rejected = details.rejected;
    },
  });
  if ("refused" in read) return { outcome: read.refused };
  const parsed = lookupBody.parse(read.body);
  const foods = parsed.foods.flatMap((food) => {
    const found = stageable.safeParse(food);
    return found.success ? [found.data] : [];
  });
  // A saved food answered locally; there is nothing to stage.
  if (parsed.result === "match" && foods.length === 0)
    return { outcome: "match", foods: names(parsed.foods) };
  const evidence = lookupEvidence(
    { result: parsed.result, sources: parsed.sources, foods },
    rejected,
    bound.draft.candidates,
  );
  return {
    // A fresh cache-final miss is definite even though no vendor was called.
    outcome:
      evidence.lookup.result === "match" ||
      evidence.lookup.result === "ambiguous"
        ? evidence.lookup.result
        : lookupOutcome("no_match", parsed.sources, rejected),
    sources: parsed.sources,
    foods: names(parsed.foods),
    ...write(context, bound, { writer: "wrapper", evidence }),
  };
}

const candidateBody = z.looseObject({
  candidates: z.array(
    z.looseObject({ fdc_id: z.int().positive(), name: z.string() }),
  ),
});

async function grocyLookup(context: ToolContext, bound: Bound) {
  const { userId } = context.owner;
  const { call } = context;
  const { barcode, barcode_format, name } = bound.draft;
  const productIds = new Set<number>();
  for (const form of barcode
    ? groceryBarcode(barcode.code, barcode_format ?? undefined).forms
    : []) {
    const rows = await context.grocery.barcodeRows(userId, form, call);
    if (rows?.status !== "ok") return { grocy: "unavailable" };
    for (const row of rows.value) productIds.add(row.product_id);
  }
  let matches: { id: number; active: number }[] = [];
  if (productIds.size === 1) {
    const [id] = productIds;
    const product = id && (await context.grocery.product(userId, id, call));
    if (!product || product.status !== "ok") return { grocy: "unavailable" };
    matches = [product.value];
  } else if (productIds.size === 0 && name) {
    const list = await context.grocery.productList(
      userId,
      grocyListBound,
      call,
    );
    if (list?.status !== "ok") return { grocy: "unavailable" };
    if (list.value.length > grocyListBound) return { grocy: "incomplete" };
    matches = list.value.filter((row) => foldName(row.name) === foldName(name));
  }
  const active = matches.filter((row) => row.active === 1);
  const unique =
    productIds.size <= 1 && active.length === 1 && matches.length === 1;
  if (!unique) {
    const outcome =
      productIds.size > 1
        ? "ambiguous"
        : matches.length > active.length
          ? "inactive_collision"
          : active.length
            ? "ambiguous"
            : "none";
    // The earlier match no longer holds; a browser's own pick stays.
    return bound.provenance.grocy_product_id === "wrapper_match" &&
      bound.draft.grocy_product_id != null
      ? {
          grocy: outcome,
          ...write(context, bound, {
            writer: "wrapper",
            fields: { grocy_product_id: null },
          }),
        }
      : { grocy: outcome };
  }
  const [match] = active;
  return {
    grocy: "matched",
    ...write(context, bound, {
      writer: "wrapper",
      fields: { grocy_product_id: match?.id },
    }),
  };
}

/** Every model tool: add an entry here and its schema in client.ts; the turn loop reads only this table. */
export const agentToolTable = {
  find_food: lineTool<"find_food">(async (context, bound) => {
    const { name } = bound.draft;
    if (!name) return { error: "line_has_no_name" };
    let ambiguous: readonly { name: string }[] = [];
    const read = await readOperation(
      context,
      "find_food",
      { name },
      {
        collectLookup: (details) => {
          ambiguous = details.ambiguous;
        },
      },
    );
    if ("refused" in read) return { outcome: read.refused };
    const found = z
      .looseObject({
        result: z.string(),
        foods: z.array(z.looseObject({ name: z.string() })),
      })
      .parse(read.body);
    return {
      result: found.result,
      foods: names([...found.foods, ...ambiguous]),
    };
  }),
  grocy_lookup: lineTool<"grocy_lookup">(grocyLookup),
  lookup_barcode: lineTool<"lookup_barcode">(async (context, bound) => {
    const { barcode, barcode_format } = bound.draft;
    if (!barcode) return { error: "line_has_no_barcode" };
    const { forms } = groceryBarcode(barcode.code, barcode_format ?? undefined);
    const code =
      barcode_format === "upc_e"
        ? forms.find((form) => form.length === 12)
        : barcode.code;
    if (!code || !/^\d{8,14}$/.test(code))
      return { error: "line_barcode_unusable" };
    return vendorLookup(context, bound, "lookup_barcode", { barcode: code });
  }),
  search_online: lineTool<"search_online">(async (context, bound) => {
    const { name } = bound.draft;
    if (!name) return { error: "line_has_no_name" };
    // The line has no brand, so the unbranded attempt is the only one.
    return vendorLookup(context, bound, "search_online", { name });
  }),
  search_food_candidates: lineTool<"search_food_candidates">(
    async (context, bound) => {
      const { name } = bound.draft;
      if (!name) return { error: "line_has_no_name" };
      // Like the browser search, an install without USDA never calls it.
      if (!context.deps.lookup?.usda.configured)
        return { outcome: "lookup_unavailable" };
      const read = await readOperation(context, "search_food_candidates", {
        query: name,
      });
      if ("refused" in read) return { outcome: read.refused };
      const { candidates } = candidateBody.parse(read.body);
      const { lookup } = bound.draft;
      if (candidates.length === 0)
        return { outcome: lookup ? storedOutcome(lookup) : "none", foods: [] };
      const staged: Candidates = candidates.map((candidate) => ({
        source: "usda",
        fdc_id: candidate.fdc_id,
        name: candidate.name.trim().slice(0, 255),
      }));
      const evidence = lookupEvidence(
        {
          result: "no_match",
          sources: lookup?.sources ?? { usda: "ok", off: "not_called" },
          foods: [],
        },
        lookup?.rejected ?? 0,
        [...(bound.draft.candidates ?? []), ...staged],
      );
      return {
        outcome: storedOutcome(evidence.lookup),
        foods: names(candidates),
        ...write(context, bound, { writer: "wrapper", evidence }),
      };
    },
  ),
  update_line: lineTool<"update_line">((context, bound, input) =>
    Promise.resolve(
      write(context, bound, { writer: "model", fields: input.fields }),
    ),
  ),
} satisfies Record<
  AgentToolName,
  (context: ToolContext, input: never) => Promise<object>
>;

export function runTool(
  context: ToolContext,
  name: AgentToolName,
  input: AgentToolInput<AgentToolName>,
): Promise<object> {
  const run = agentToolTable[name] as (
    context: ToolContext,
    input: AgentToolInput<AgentToolName>,
  ) => Promise<object>;
  return run(context, input);
}
