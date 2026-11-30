import { z } from "zod";
import { ownedFoodValues } from "../foods/create.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import {
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { bumpLineRevision } from "../queries/grocery/bump-line-revision.ts";
import { deleteLineAttachment } from "../queries/grocery/delete-line-attachment.ts";
import { insertLineAttachment } from "../queries/grocery/insert-line-attachment.ts";
import { readStagedSetup } from "../queries/grocery/read-staged-setup.ts";
import { saveStagedSetup } from "../queries/grocery/save-staged-setup.ts";
import { scanOrderLine } from "../queries/grocery/scan-order-line.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import type { BarcodeFormat } from "./barcode.ts";
import { addOf, type GroceryService, groceryInput, sha256 } from "./flow.ts";
import { barcodeFormat } from "./mapping.ts";
import { strictBarcodeKey } from "./mapping-key.ts";
import {
  bestBefore,
  orderAmount,
  receiptMatches,
  scaledLineAmount,
  stockMicros,
} from "./order-amounts.ts";
import {
  changeOrder,
  groceryOrderOutput,
  ignoreGroceryOrderInput,
  type OrderContext,
  openOrderLine,
  readOpenOrderLine,
  type StoredLine,
} from "./orders.ts";
import { currentNonce } from "./store.ts";

const setupInput = groceryInput.pick({
  food: true,
  unit: true,
  location: true,
  product: true,
  quantity_per_serving: true,
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const code = z.string().regex(/^[0-9A-Za-z]{1,48}$/);
export const stageInput = ignoreGroceryOrderInput.extend({ input: setupInput });
export const stageOutput = groceryOrderOutput.extend({ setup_hash: hash });
export const attachInput = ignoreGroceryOrderInput.extend({
  setup_hash: hash,
  stock_per_unit: z
    .string()
    .regex(/^\d{1,16}(\.\d{1,6})?$/)
    .transform(stockMicros)
    .pipe(z.number().int().positive()),
  shelf_life_days: z.number().int().min(0).max(3650).nullable(),
});
export const scanInput = ignoreGroceryOrderInput.extend({
  code,
  format: barcodeFormat.optional(),
});

type LineInput = z.output<typeof ignoreGroceryOrderInput>;
type SetupContext = OrderContext & {
  grocy: GrocyConfig;
  grocery?: GroceryService;
  options: OperationOptions;
};

const connectionChanged = () =>
  new OperationError(409, "grocery_connection_changed");
const orderChanged = () => new OperationError(409, "grocery_order_changed");
const missing = () => new OperationError(404, "grocery_setup_missing");
const mismatch = () => new OperationError(409, "grocery_plan_mismatch");

function connection(context: SetupContext) {
  const row = readConnection(context.database);
  if (
    !row ||
    row.reset_required ||
    row.user_id !== context.user_id ||
    row.url !== context.grocy.url ||
    row.username !== context.grocy.username
  )
    throw connectionChanged();
  return {
    generation: row.generation,
    restore_nonce: currentNonce(context.database),
  };
}

const formats = {
  upc_e: /^[01]\d{7}$/,
  ean_8: /^\d{8}$/,
  upc_a: /^\d{12}$/,
  ean_13: /^\d{13}$/,
};

export function classifyLineBarcode(raw: string, format?: BarcodeFormat) {
  if (!code.safeParse(raw).success || (format && !formats[format].test(raw)))
    return { kind: "refused", reason: "invalid_request" } as const;
  const result = strictBarcodeKey(raw, format);
  return result.kind === "exact"
    ? ({ kind: "refused", reason: "barcode_not_retail" } as const)
    : result;
}

function lineKeys(input: LineInput, line: StoredLine) {
  const keys: Parameters<GroceryService["decideLine"]>[1][number][] = [
    {
      kind: "store",
      issuer: input.issuer,
      productId: line.issuer_product_id,
      packText: line.pack_text,
    },
  ];
  const format = barcodeFormat.safeParse(line.scanned_format);
  const barcodes = [
    { code: line.barcode, format: undefined },
    {
      code:
        line.scanned_revision === line.revision ? line.scanned_barcode : null,
      format: format.data,
    },
  ];
  for (const barcode of barcodes)
    if (
      barcode.code &&
      classifyLineBarcode(barcode.code, barcode.format).kind === "retail"
    )
      keys.push({ ...barcode, kind: "barcode", code: barcode.code });
  return keys;
}

function service(context: SetupContext) {
  if (!context.grocery) throw new OperationError(503, "pantry_unavailable");
  return context.grocery;
}

function commitLine(
  context: SetupContext,
  input: LineInput,
  before: StoredLine,
  pair: ReturnType<typeof connection>,
  write: (line: StoredLine) => void,
) {
  return changeOrder(context, input, (_order, lines) => {
    const line = openOrderLine(lines, input.source_line_id);
    if (line.id !== before.id || line.revision !== before.revision)
      throw orderChanged();
    const current = connection(context);
    if (
      current.generation !== pair.generation ||
      current.restore_nonce !== pair.restore_nonce
    )
      throw connectionChanged();
    write(line);
    return true;
  });
}

const bump = (context: SetupContext, line: StoredLine) =>
  bumpLineRevision(context.database, { now: context.now }, { id: line.id });

export async function stageSetup(
  context: SetupContext,
  input: z.output<typeof stageInput>,
) {
  const grocery = service(context);
  const line = readOpenOrderLine(context, input);
  const pair = connection(context);
  const { food } = input.input;
  const text = JSON.stringify(
    setupInput.parse({
      ...input.input,
      food: "create" in food ? { create: ownedFoodValues(food.create) } : food,
    }),
  );
  if (context.options.unsafeEgress?.(text))
    throw new OperationError(400, "invalid_request");
  const keys = lineKeys(input, line);
  const decision = await grocery.decideLine(
    context.user_id,
    keys,
    context.options,
  );
  const setup_hash = sha256(text);
  const order = commitLine(context, input, line, pair, () => {
    if (
      decision.kind !== "unmapped" ||
      grocery.hasLineEvidence(context.user_id, keys)
    )
      throw new OperationError(409, "grocery_not_pending");
    deleteLineAttachment(context.database, { line_id: line.id });
    saveStagedSetup(context.database, {
      ...pair,
      line_id: line.id,
      input: text,
      input_hash: setup_hash,
      order_revision_seen: input.expected_revision + 1,
      created_at: context.now,
    });
    bump(context, line);
  });
  return { ...order, setup_hash };
}

export async function attachSetup(
  context: SetupContext,
  input: z.output<typeof attachInput>,
) {
  const grocery = service(context);
  const line = readOpenOrderLine(context, input);
  const readSetup = () => {
    const setup = readStagedSetup(context.database, { line_id: line.id });
    if (!setup) throw missing();
    if (setup.input_hash !== input.setup_hash)
      throw new OperationError(409, "grocery_setup_changed");
    return setup;
  };
  const setup = readSetup();
  const pair = connection(context);
  if (
    setup.generation !== pair.generation ||
    setup.restore_nonce !== pair.restore_nonce
  )
    throw connectionChanged();
  if (setup.order_revision_seen !== input.expected_revision)
    throw orderChanged();
  const { purchased_date } = line;
  const scaled = scaledLineAmount(line.delivered_micros, input.stock_per_unit);
  const amount = orderAmount(scaled);
  const expiry =
    purchased_date && bestBefore(purchased_date, input.shelf_life_days);
  if (amount === null || !purchased_date || !expiry) throw mismatch();
  if (context.options.unsafeEgress?.(setup.input))
    throw new OperationError(400, "invalid_request");
  const keys = lineKeys(input, line);
  const decision = await grocery.decideLine(
    context.user_id,
    keys,
    context.options,
  );
  const proposal =
    decision.kind === "unmapped"
      ? await grocery.proposeLinked(
          context.user_id,
          {
            ...setupInput.parse(JSON.parse(setup.input)),
            barcode: null,
            amount,
            purchased_date,
            best_before_date: expiry,
          },
          context.options,
        )
      : null;
  return commitLine(context, input, line, pair, () => {
    const current = readSetup();
    if (
      current.id !== setup.id ||
      current.order_revision_seen !== setup.order_revision_seen
    )
      throw orderChanged();
    if (
      current.generation !== pair.generation ||
      current.restore_nonce !== pair.restore_nonce
    )
      throw connectionChanged();
    if (
      decision.kind !== "unmapped" ||
      grocery.hasLineEvidence(context.user_id, keys)
    )
      throw new OperationError(409, "grocery_not_pending");
    const plan = proposal?.plan;
    if (
      !plan ||
      proposal.steps.filter((step) => step === "stock_add").length !== 1 ||
      plan.best_before_date !== expiry ||
      plan.barcode !== null
    )
      throw mismatch();
    const add = addOf(plan, "id" in plan.location ? plan.location.id : 1);
    if (
      add.purchased_date !== purchased_date ||
      !receiptMatches(add, "id" in plan.product ? plan.product.id : 1, scaled, [
        scaled,
      ])
    )
      throw mismatch();
    insertLineAttachment(context.database, {
      ...pair,
      line_id: line.id,
      setup_id: setup.id,
      setup_hash: setup.input_hash,
      line_revision_seen: line.revision + 1,
      stock_per_unit_micros: input.stock_per_unit,
      shelf_life_days: input.shelf_life_days,
      created_at: context.now,
    });
    bump(context, line);
  });
}

export function detachSetup(context: SetupContext, input: LineInput) {
  return changeOrder(context, input, (_order, lines) => {
    const line = openOrderLine(lines, input.source_line_id);
    connection(context);
    if (
      deleteLineAttachment(context.database, { line_id: line.id }).changes !== 1
    )
      throw missing();
    bump(context, line);
    return true;
  });
}

export function scanLine(
  context: SetupContext,
  input: z.output<typeof scanInput>,
) {
  return changeOrder(context, input, (_order, lines) => {
    const line = openOrderLine(lines, input.source_line_id);
    connection(context);
    const key = classifyLineBarcode(input.code, input.format);
    if (key.kind === "refused") throw new OperationError(400, key.reason);
    scanOrderLine(
      context.database,
      {
        code: input.code,
        format: input.format ?? null,
        now: context.now,
      },
      { id: line.id },
    );
    return true;
  });
}
