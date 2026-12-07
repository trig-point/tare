import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { personDayBounds, wallTime } from "../calendar/time.ts";
import { writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { bumpOrderRevision } from "../queries/grocery/bump-order-revision.ts";
import { insertOrder } from "../queries/grocery/insert-order.ts";
import { insertOrderLine } from "../queries/grocery/insert-order-line.ts";
import {
  type ReadOrderResult,
  readOrder,
} from "../queries/grocery/read-order.ts";
import { readOrderLines } from "../queries/grocery/read-order-lines.ts";
import { readRestoreTime } from "../queries/grocery/read-restore-time.ts";
import { updateOrderLine } from "../queries/grocery/update-order-line.ts";
import { stockPerUnitScale } from "./mapping.ts";

export const issuerProbeRecorded = { doordash: false, instacart: false };
export const linkedFreezeShipped = false;
export const groceryOrderLineLimit = 60;
const states = z.enum([
  "open",
  "held",
  "ignored",
  "frozen",
  "binding_pending",
  "needs_attention",
  "stocked",
]);
const day = z.iso.date();
const timestamp = z
  .union([day, z.iso.datetime({ offset: true })])
  .refine((value) => value.length <= 40 && Number.isFinite(Date.parse(value)))
  .nullable();

function micros(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * stockPerUnitScale + Number(fraction.padEnd(6, "0"));
}

const wellFormed = (value: string) => value.isWellFormed();
const lineId = z
  .string()
  .refine(wellFormed)
  .min(1)
  .max(64)
  .refine((value) => value.trim() !== "");
const lineInput = z.strictObject({
  source_line_id: lineId,
  name: z
    .string()
    .min(1)
    .max(120)
    .refine(wellFormed)
    .refine((value) => value.trim() !== ""),
  issuer_product_id: z
    .string()
    .min(1)
    .max(128)
    .refine(wellFormed)
    .refine((value) => value.trim() !== ""),
  barcode: z
    .string()
    .regex(/^[0-9A-Za-z]{1,48}$/)
    .optional(),
  pack_text: z.string().max(120).refine(wellFormed),
  delivered_quantity: z
    .string()
    .regex(/^\d{1,12}(\.\d{1,6})?$/)
    .refine((value) => Number.isSafeInteger(micros(value))),
});
export const groceryOrderMcpLines = z.array(lineInput).meta({
  description: `Up to ${groceryOrderLineLimit} lines per order`,
});
const lines = groceryOrderMcpLines.max(groceryOrderLineLimit);
const key = {
  issuer: z.enum(["doordash", "instacart"]),
  source_order_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
};
const revision = z.number().int().positive();
export const recordGroceryOrderInput = z.strictObject({
  ...key,
  placed_at: timestamp,
  delivered_at: timestamp,
  lines,
});
export const amendGroceryOrderInput = z.strictObject({
  ...key,
  expected_revision: revision,
  lines,
});
export const ignoreGroceryOrderInput = z.strictObject({
  ...key,
  expected_revision: revision,
  source_line_id: lineId,
});
export const reconcileOrderLineInput = ignoreGroceryOrderInput.extend({
  expected_line_revision: revision,
  decision: z.enum(["reopen", "mark_stocked", "ignore"]),
});
export const groceryOrderOutput = z.object({
  order_id: z.number(),
  revision,
  repeat: z.boolean(),
  lines: z.array(z.object({ source_line_id: lineId, state: states, revision })),
});

type RecordInput = z.infer<typeof recordGroceryOrderInput>;
type AmendInput = z.infer<typeof amendGroceryOrderInput>;
type IgnoreInput = z.infer<typeof ignoreGroceryOrderInput>;
export type OrderContext = {
  database: Database;
  user_id: number;
  timezone: string;
  now: string;
  enabled?: GroceryOrderIssuers;
  freezeEnabled?: boolean;
};
type OrderVersion = Pick<ReadOrderResult, "id" | "revision">;
export type GroceryOrderIssuers = Record<RecordInput["issuer"], boolean>;
type OrderKey = Pick<RecordInput, "issuer" | "source_order_id">;
type Times = Pick<RecordInput, "placed_at" | "delivered_at">;
export type StoredLine = ReturnType<typeof readOrderLines>[number];
const locked = () => new OperationError(409, "grocery_line_locked");
const tooLarge = () => new OperationError(400, "grocery_order_too_large");

function lineValues(input: z.infer<typeof lineInput>) {
  return {
    source_line_id: input.source_line_id,
    name: input.name,
    issuer_product_id: input.issuer_product_id,
    barcode: input.barcode ?? null,
    pack_text: input.pack_text,
    delivered_micros: micros(input.delivered_quantity),
  };
}

function incomingLines(input: RecordInput | AmendInput) {
  const values = input.lines.map(lineValues);
  if (values.length > groceryOrderLineLimit) throw tooLarge();
  if (new Set(values.map((line) => line.source_line_id)).size !== values.length)
    throw new OperationError(400, "grocery_line_duplicate");
  return values;
}

function findOrder({ database, user_id }: OrderContext, input: OrderKey) {
  return readOrder(database, { ...input, user_id });
}

function response(database: Database, order: OrderVersion, repeat: boolean) {
  return groceryOrderOutput.parse({
    order_id: order.id,
    revision: order.revision,
    repeat,
    lines: readOrderLines(database, { order_id: order.id }),
  });
}

function lineAdmission({ database, timezone }: OrderContext, times: Times) {
  const restore = readRestoreTime(database);
  if (!restore) throw new Error("Grocery restore time missing");
  const cutoff =
    restore.restored_at === null ? null : Date.parse(restore.restored_at);
  function after(value: string | null) {
    if (value === null || cutoff === null) return false;
    if (day.safeParse(value).success)
      return personDayBounds(value, timezone, 0).start.getTime() > cutoff;
    const instant = Date.parse(value);
    return (
      instant > cutoff ||
      (instant === cutoff && /\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(value))
    );
  }
  const delivery = times.delivered_at;
  const purchased_date =
    delivery === null || day.safeParse(delivery).success
      ? delivery
      : wallTime(new Date(delivery), timezone).toISOString().slice(0, 10);
  if (purchased_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(purchased_date))
    throw new OperationError(400, "invalid_request");
  return {
    state:
      cutoff === null || (after(times.placed_at) && after(delivery))
        ? "open"
        : "held",
    purchased_date,
  };
}

function admitIssuer(context: OrderContext, input: OrderKey) {
  if (!(context.enabled ?? issuerProbeRecorded)[input.issuer])
    throw new OperationError(409, "grocery_issuer_disabled");
}

export function recordGroceryOrder(context: OrderContext, input: RecordInput) {
  admitIssuer(context, input);
  const { database, user_id, now } = context;
  const lines = incomingLines(input);
  const { issuer, source_order_id, placed_at, delivered_at } = input;
  const sorted = lines.toSorted((left, right) =>
    left.source_line_id < right.source_line_id
      ? -1
      : Number(left.source_line_id > right.source_line_id),
  );
  const payload_hash = createHash("sha256")
    .update(
      JSON.stringify([
        issuer,
        source_order_id,
        placed_at,
        delivered_at,
        sorted,
      ]),
    )
    .digest("hex");
  return writeTransaction(database, () => {
    const existing = findOrder(context, input);
    if (existing) {
      if (existing.payload_hash !== payload_hash)
        throw new OperationError(409, "grocery_order_exists");
      return response(database, existing, true);
    }
    const order = insertOrder(database, {
      user_id,
      issuer,
      source_order_id,
      placed_at,
      delivered_at,
      payload_hash,
      now,
    });
    if (!order) throw new Error("Grocery order insert returned no row");
    const admission = lineAdmission(context, input);
    for (const line of lines)
      insertOrderLine(database, {
        ...line,
        ...admission,
        order_id: order.id,
        now,
      });
    return response(database, order, false);
  });
}

function orderAtRevision(
  context: OrderContext,
  input: OrderKey & { expected_revision: number },
) {
  const order = findOrder(context, input);
  if (!order) throw new OperationError(404, "grocery_not_found");
  if (order.revision !== input.expected_revision)
    throw new OperationError(409, "grocery_order_changed");
  return order;
}

function findOrderLine(lines: StoredLine[], sourceLineId: string) {
  const line = lines.find((line) => line.source_line_id === sourceLineId);
  if (!line) throw new OperationError(404, "grocery_not_found");
  return line;
}

export function requireOpenOrderLine(line: StoredLine) {
  if (line.state !== "open") throw locked();
  return line;
}

export function openOrderLine(lines: StoredLine[], sourceLineId: string) {
  return requireOpenOrderLine(findOrderLine(lines, sourceLineId));
}

export function readOrderLine(context: OrderContext, input: IgnoreInput) {
  const order = orderAtRevision(context, input);
  return findOrderLine(
    readOrderLines(context.database, { order_id: order.id }),
    input.source_line_id,
  );
}

export function changeOrder(
  context: OrderContext,
  input: OrderKey & { expected_revision: number },
  change: (order: ReadOrderResult, lines: StoredLine[]) => boolean,
) {
  const { database, now } = context;
  return writeTransaction(database, () => {
    const order = orderAtRevision(context, input);
    const lines = readOrderLines(database, { order_id: order.id });
    if (!change(order, lines)) return response(database, order, true);
    const { changes } = bumpOrderRevision(database, { now }, { id: order.id });
    if (changes !== 1) throw new Error("Grocery order update returned no row");
    const version = { id: order.id, revision: order.revision + 1 };
    return response(database, version, false);
  });
}

export function amendGroceryOrder(context: OrderContext, input: AmendInput) {
  admitIssuer(context, input);
  const { database, now } = context;
  const changes = incomingLines(input);
  return changeOrder(context, input, (order, lines) => {
    const find = (id: string) =>
      lines.find((line) => line.source_line_id === id);
    const appended = changes.filter((line) => !find(line.source_line_id));
    if (lines.length + appended.length > groceryOrderLineLimit)
      throw tooLarge();
    const admission = lineAdmission(context, order);
    let changed = false;
    for (const line of changes) {
      const current = find(line.source_line_id);
      if (!current) {
        insertOrderLine(database, {
          ...line,
          ...admission,
          order_id: order.id,
          now,
        });
      } else {
        if (current.state !== "open") throw locked();
        if (
          Object.entries(line).every(
            ([key, value]) => current[key as keyof StoredLine] === value,
          )
        )
          continue;
        updateOrderLine(
          database,
          { ...current, ...line, state: admission.state, now },
          { id: current.id },
        );
      }
      changed = true;
    }
    return changed;
  });
}

export function reconcileOrderLine(
  context: OrderContext,
  input: z.output<typeof reconcileOrderLineInput>,
) {
  const { database, now } = context;
  return changeOrder(context, input, (_order, lines) => {
    const line = findOrderLine(lines, input.source_line_id);
    if (line.revision !== input.expected_line_revision)
      throw new OperationError(409, "grocery_order_changed");
    if (line.state !== "held") throw locked();
    const states = {
      reopen: "open",
      mark_stocked: "stocked",
      ignore: "ignored",
    };
    const state = states[input.decision];
    if (state === "stocked" && line.delivered_micros === 0) throw locked();
    updateOrderLine(database, { ...line, state, now }, { id: line.id });
    return true;
  });
}

export function setGroceryOrderLineIgnored(
  context: OrderContext,
  input: IgnoreInput,
  ignored: boolean,
) {
  const { database, now } = context;
  return changeOrder(context, input, (order, lines) => {
    const line = findOrderLine(lines, input.source_line_id);
    if (ignored && line.state === "ignored") return false;
    if (line.state !== (ignored ? "open" : "ignored")) throw locked();
    const state = ignored ? "ignored" : lineAdmission(context, order).state;
    updateOrderLine(database, { ...line, state, now }, { id: line.id });
    return true;
  });
}
