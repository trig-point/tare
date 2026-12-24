import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { deleteOrderLines } from "../queries/plan-orders/delete-order-lines.ts";
import { insertOrderIntent } from "../queries/plan-orders/insert-order-intent.ts";
import { selectLiveLunchIntent } from "../queries/plan-orders/select-live-lunch-intent.ts";
import { selectOrderIntent } from "../queries/plan-orders/select-order-intent.ts";
import { updateOrderIntent } from "../queries/plan-orders/update-order-intent.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { parseWindow } from "./clock.ts";
import { moveDayDelivery } from "./day-delivery.ts";
import {
  assertTransition,
  cancelIntent,
  returnToApproved,
} from "./order-lifecycle.ts";
import {
  assertPlacement,
  intentSchema,
  linesInput,
  linesTotal,
  payerNamed,
  payerWithId,
  storeLines,
  weekIntentViews,
  writableWeek,
} from "./orders.ts";
import { deliveryLabels, readPayers } from "./payers.ts";
import {
  advanceWeekRevision,
  defaultWeekStart,
  findWeek,
  personToday,
} from "./weeks.ts";

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
// 60 lines of the longest names and quantities fit this and the 64 KiB MCP request limit.
const write = { ...shared, method: "POST", bodyLimit: 65_536 } as const;
const date = zod.iso.date();
const revision = zod.number().int().min(1);
const intentId = zod.number().int().min(1);
const windowInput = zod.strictObject({
  start: zod.string(),
  end: zod.string(),
});
const written = zod.strictObject({
  intent: intentSchema,
  revision: zod.number().int(),
});

const addInput = zod.strictObject({
  day: date,
  revision,
  purpose: zod.enum(["groceries", "lunch"]),
  payer: zod.string().optional(),
  window: windowInput.optional(),
  lines: linesInput.optional(),
});
const changeInput = zod
  .strictObject({
    intent_id: intentId,
    revision,
    payer: zod.string().optional(),
    window: windowInput.optional(),
    lines: linesInput.optional(),
  })
  .refine(
    (input) =>
      input.payer !== undefined ||
      input.window !== undefined ||
      input.lines !== undefined,
  );

function writtenBody(
  database: Parameters<typeof weekIntentViews>[0],
  userId: number,
  weekId: number,
  id: number,
  newRevision: number,
) {
  const intent = weekIntentViews(database, userId, weekId).find(
    (view) => view.id === id,
  );
  if (!intent) throw new Error("Written intent is missing");
  return { intent, revision: newRevision };
}

function nextRevision(
  database: Parameters<typeof advanceWeekRevision>[0],
  userId: number,
  day: string,
  now: Date,
) {
  const next = advanceWeekRevision(database, userId, day, now);
  if (next === null) throw new Error("Week is missing");
  return next.revision;
}

export const planOrderOperations = [
  defineOperation({
    ...write,
    name: "add_order_intent",
    path: "/api/plan/orders",
    description:
      "Add an order intent for a day from today on in an open week, at the week's current revision; it advances the revision. A groceries intent needs payer (a saved payer's name that allows the weekday and the groceries channel), window (local HH:MM start and end inside one of the payer's) and 1 to 60 lines; its estimate is the sum of the line prices. A line has name, quantity text, estimate_cents and freshness: staple, frozen, or fresh with keep_days (1 to 60) and an optional freeze_on_arrival. A lunch intent takes only the day: its payer, window and estimate are the day's, and the day's budget use must be lunch. A capped payer's intents that are not cancelled or failed stay within its daily amount. The intent starts unapproved, or approved with a cart that needs confirmation once the week is approved.",
    input: addInput,
    output: written,
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const today = personToday(person, now);
      const body = writeTransaction(context.database, () => {
        const week = writableWeek(
          context.database,
          person.id,
          input.day,
          today,
          input.revision,
        );
        if (input.day < today) throw new OperationError(409, "day_in_past");
        const payers = readPayers(context.database, person.id);
        let placement: Omit<
          Parameters<typeof assertPlacement>[3],
          "day" | "purpose" | "exceptId"
        >;
        const lines = input.lines ?? [];
        if (input.purpose === "lunch") {
          if (input.payer !== undefined || input.window || input.lines)
            throw new OperationError(400, "lunch_follows_day");
          const day = listPlanWeekDays(context.database, {
            user_id: person.id,
            week_id: week.id,
          }).find((row) => row.day === input.day);
          if (!day) throw new Error("Week day is missing");
          if (day.budget_use !== "lunch")
            throw new OperationError(400, "not_a_lunch_day");
          if (day.lunch_payer_id === null)
            throw new OperationError(400, "lunch_details_required");
          if (
            selectLiveLunchIntent(context.database, {
              user_id: person.id,
              day: input.day,
            }).length > 0
          )
            throw new OperationError(409, "lunch_intent_exists");
          placement = {
            payer: payerWithId(payers, day.lunch_payer_id),
            startMinute: day.lunch_start_minute as number,
            endMinute: day.lunch_end_minute as number,
            estimateCents: day.lunch_estimate_cents as number,
          };
        } else {
          if (!input.payer || !input.window || !input.lines)
            throw new OperationError(400, "grocery_details_required");
          const window = parseWindow(input.window);
          placement = {
            payer: payerNamed(payers, input.payer),
            startMinute: window.start_minute,
            endMinute: window.end_minute,
            estimateCents: linesTotal(lines),
          };
        }
        assertPlacement(context.database, person, now, {
          day: input.day,
          purpose: input.purpose,
          exceptId: 0,
          ...placement,
        });
        const approved = week.state === "approved";
        const row = insertOrderIntent(context.database, {
          user_id: person.id,
          week_id: week.id,
          day: input.day,
          purpose: input.purpose,
          payer_id: placement.payer.id,
          start_minute: placement.startMinute,
          end_minute: placement.endMinute,
          estimate_cents: placement.estimateCents,
          state: approved ? "approved" : "unapproved",
          changed_after_approval: approved ? 1 : 0,
          created_at: now.toISOString(),
        });
        if (!row) throw new Error("Intent insert returned no row");
        storeLines(context.database, person.id, row.id, lines);
        return writtenBody(
          context.database,
          person.id,
          week.id,
          row.id,
          nextRevision(context.database, person.id, input.day, now),
        );
      });
      return { status: 201, body };
    },
  }),
  defineOperation({
    ...write,
    name: "change_order_intent",
    path: "/api/plan/orders/change",
    description:
      "Change a groceries intent's payer, window or lines (the lines replace the old ones) at the week's current revision; it advances the revision. The day and purpose cannot change. Only an unapproved, approved or awaiting_confirm intent can change; a change after approval clears its cart and needs a new confirmation. A lunch intent follows its day, so changing its payer, window or lines is rejected with lunch_follows_day.",
    input: changeInput,
    output: written,
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const today = personToday(person, now);
      const body = writeTransaction(context.database, () => {
        const [found] = selectOrderIntent(context.database, {
          user_id: person.id,
          id: input.intent_id,
        });
        if (!found) throw new OperationError(404, "not_found");
        const week = writableWeek(
          context.database,
          person.id,
          found.day,
          today,
          input.revision,
        );
        assertTransition(
          found.state,
          "change_intent",
          found.state === "unapproved" ? "unapproved" : "approved",
        );
        if (found.purpose === "lunch")
          throw new OperationError(409, "lunch_follows_day");
        const payers = readPayers(context.database, person.id);
        const payer = input.payer
          ? payerNamed(payers, input.payer)
          : payerWithId(payers, found.payer_id);
        const window = input.window
          ? parseWindow(input.window)
          : { start_minute: found.start_minute, end_minute: found.end_minute };
        const estimate = input.lines
          ? linesTotal(input.lines)
          : found.estimate_cents;
        assertPlacement(context.database, person, now, {
          day: found.day,
          purpose: "groceries",
          payer,
          startMinute: window.start_minute,
          endMinute: window.end_minute,
          estimateCents: estimate,
          exceptId: found.id,
        });
        updateOrderIntent(
          context.database,
          {
            payer_id: payer.id,
            start_minute: window.start_minute,
            end_minute: window.end_minute,
            estimate_cents: estimate,
          },
          { user_id: person.id, id: found.id },
        );
        if (input.lines) {
          deleteOrderLines(context.database, {
            user_id: person.id,
            intent_id: found.id,
          });
          storeLines(context.database, person.id, found.id, input.lines);
        }
        if (found.state !== "unapproved")
          returnToApproved(
            context.database,
            found,
            "change_intent",
            now.toISOString(),
          );
        return writtenBody(
          context.database,
          person.id,
          week.id,
          found.id,
          nextRevision(context.database, person.id, found.day, now),
        );
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    ...write,
    bodyLimit: 4096,
    name: "cancel_order_intent",
    path: "/api/plan/orders/cancel",
    description:
      "Cancel an order intent that is unapproved, approved, awaiting_confirm or claimable, at the week's current revision; it advances the revision. A cancelled intent no longer counts toward its payer's daily amount.",
    input: zod.strictObject({ intent_id: intentId, revision }),
    output: written,
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const body = writeTransaction(context.database, () => {
        const [found] = selectOrderIntent(context.database, {
          user_id: person.id,
          id: input.intent_id,
        });
        if (!found) throw new OperationError(404, "not_found");
        const week = writableWeek(
          context.database,
          person.id,
          found.day,
          personToday(person, now),
          input.revision,
        );
        cancelIntent(context.database, found, now.toISOString());
        return writtenBody(
          context.database,
          person.id,
          week.id,
          found.id,
          nextRevision(context.database, person.id, found.day, now),
        );
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    ...write,
    callerClass: "browser",
    bodyLimit: 4096,
    name: "move_day_delivery",
    path: "/api/plan/orders/day-delivery",
    description:
      "Move a day of an approved week to home or work delivery at the week's current revision. Only the person's browser session can call it.",
    input: zod.strictObject({
      day: date,
      revision,
      delivery: zod.enum(deliveryLabels),
      payer: zod.string().optional(),
    }),
    output: zod.strictObject({
      moved: zod.array(intentSchema),
      stayed: zod.array(intentSchema),
      // Set when the day's stored lunch payer changed.
      lunch_payer: zod.string().nullable(),
      nothing_ordered: zod.boolean(),
      revision: zod.number().int(),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const body = writeTransaction(context.database, () => {
        const week = writableWeek(
          context.database,
          person.id,
          input.day,
          personToday(person, now),
          input.revision,
        );
        if (week.state !== "approved")
          throw new OperationError(409, "week_not_approved");
        const result = moveDayDelivery(
          context.database,
          person,
          now,
          week.id,
          input,
        );
        const advanced = nextRevision(
          context.database,
          person.id,
          input.day,
          now,
        );
        const views = weekIntentViews(context.database, person.id, week.id);
        return {
          moved: views.filter((view) => result.moved.has(view.id)),
          stayed: views.filter((view) => result.stayed.has(view.id)),
          lunch_payer: result.lunchPayer,
          nothing_ordered: result.moved.size === 0,
          revision: advanced,
        };
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    ...shared,
    name: "read_order_intents",
    method: "GET",
    path: "/api/plan/orders/:week_start?",
    description:
      "Read a plan week's order intents in every state, with their lines, payer, delivery label and display cap (the payer's daily amount plus the overage cap; null for an uncapped payer). Without a week start it reads next week when it exists, otherwise the week containing today; week_start is null when there is none. Line positions count from 1.",
    input: zod.strictObject({ week_start: date.optional() }),
    output: zod.strictObject({
      week_start: date.nullable(),
      revision: zod.number().int().nullable(),
      intents: zod.array(intentSchema),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const today = personToday(person, context.clock.now());
      const start =
        input.week_start ??
        defaultWeekStart(context.database, person.id, today);
      const week =
        start === null ? null : findWeek(context.database, person.id, start);
      if (!week && input.week_start) throw new OperationError(404, "not_found");
      return {
        status: 200,
        body: {
          week_start: week?.start_day ?? null,
          revision: week?.revision ?? null,
          intents: week
            ? weekIntentViews(context.database, person.id, week.id)
            : [],
        },
      };
    },
  }),
];
