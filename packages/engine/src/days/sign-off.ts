import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import { localDay } from "../logging/day.ts";
import { doseSchema, readDayDoses } from "../medications/read.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { appendDayNote } from "../queries/append-day-note.ts";
import { selectDay } from "../queries/select-day.ts";
import { selectUnsignedDays } from "../queries/select-unsigned-days.ts";
import { signOffDay } from "../queries/sign-off-day.ts";
import { skipDay } from "../queries/skip-day.ts";
import { isHoliday, markHoliday, unmarkHoliday } from "./holiday.ts";
import { holidayDefaultKcal } from "./holiday-total.ts";
import {
  dayRange,
  kcalRangeSchema,
  ledgerSchema,
  readLedgerView,
} from "./ledger.ts";
import { askDaySignOff, closeDayRequest } from "./sign-off-request.ts";

const dayInput = zod.strictObject({ day: zod.iso.date() });
const rating = zod.number().int().min(1).max(5).nullable();
const metadata = zod.strictObject({
  day: zod.iso.date(),
  signed_off_at: zod.iso.datetime().nullable(),
  hunger: rating,
  fullness: rating,
  notes: zod.string().nullable(),
});
const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;

function today(context: OperationContext) {
  const person = operationPerson(context);
  return localDay(
    context.clock.now().toISOString(),
    person.timezone,
    person.day_start_hour,
  );
}

function rejectFuture(day: string, context: OperationContext) {
  if (day > today(context)) throw new OperationError(400, "day_in_future");
}

const holidayOutput = zod.strictObject({
  day: zod.iso.date(),
  holiday: zod.boolean(),
});

export const daySignOffOperations = [
  defineOperation({
    ...shared,
    name: "mark_holiday",
    description:
      "Mark today or a past day as a holiday with a total in kcal (default 3000). Adds one estimated entry named Holiday for the difference between the total and what is logged. A new total changes that entry; the same total again changes nothing. Food logged later adds on top. The day's goals then cover medication only.",
    method: "POST",
    path: "/api/days/holiday",
    bodyLimit: 1024,
    input: dayInput.extend({
      kcal: zod.number().positive().max(20000).default(holidayDefaultKcal),
    }),
    output: holidayOutput,
    handler(input, context) {
      rejectFuture(input.day, context);
      writeTransaction(context.database, (scope) =>
        markHoliday(
          scope,
          operationPerson(context),
          input.day,
          input.kcal,
          context.clock,
        ),
      );
      return { status: 200, body: { day: input.day, holiday: true } };
    },
  }),
  defineOperation({
    ...shared,
    name: "unmark_holiday",
    description:
      "Remove a day's holiday mark and the Holiday entry it added. An entry edited by hand is kept.",
    method: "POST",
    path: "/api/days/holiday/remove",
    bodyLimit: 1024,
    input: dayInput,
    output: holidayOutput,
    handler(input, context) {
      rejectFuture(input.day, context);
      writeTransaction(context.database, (scope) =>
        unmarkHoliday(scope, operationPerson(context), input.day),
      );
      return { status: 200, body: { day: input.day, holiday: false } };
    },
  }),
  defineOperation({
    ...shared,
    name: "sign_off_day",
    callerClass: "browser",
    method: "POST",
    path: "/api/days/sign-off",
    bodyLimit: 8192,
    input: dayInput.extend({
      hunger: rating.optional(),
      fullness: rating.optional(),
      notes: zod.string().nullable().optional(),
    }),
    output: metadata,
    handler(input, context) {
      rejectFuture(input.day, context);
      const body = writeTransaction(context.database, () => {
        const result = signOffDay(context.database, {
          user_id: operationPerson(context).id,
          day: input.day,
          signed_off_at: context.clock.now().toISOString(),
          hunger: input.hunger ?? null,
          fullness: input.fullness ?? null,
          notes: input.notes ?? null,
          set_hunger: Number(input.hunger !== undefined),
          set_fullness: Number(input.fullness !== undefined),
          set_notes: Number(input.notes !== undefined),
        });
        if (!result) throw new Error("Day sign-off returned no row");
        closeDayRequest(
          context.database,
          operationPerson(context).id,
          input.day,
          context.clock,
        );
        return result;
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    ...shared,
    name: "request_day_sign_off",
    description:
      "Ask the owner to sign off a day. This signs nothing: only the owner can approve, in the app. A request still in list_questions is waiting. The result is signed_off_at from read_day. Ask again only if the day's entries changed or the owner asks. Refusals: day_in_future (the day has not started), day_signed_off (already signed off), day_empty (no entries), day_incomplete (an entry has no calories; ask for them with ask_entry_nutrition).",
    method: "POST",
    path: "/api/days/sign-off-request",
    bodyLimit: 8192,
    input: dayInput,
    output: zod.strictObject({ id: zod.number().int() }),
    handler(input, context) {
      rejectFuture(input.day, context);
      return askDaySignOff(input.day, context);
    },
  }),
  defineOperation({
    ...shared,
    name: "skip_day",
    description: "Hide an unsigned day from the review list.",
    method: "POST",
    path: "/api/days/skip",
    bodyLimit: 8192,
    input: dayInput,
    output: zod.strictObject({ skipped: zod.boolean() }),
    handler(input, context) {
      if (input.day >= today(context))
        throw new OperationError(400, "day_not_past");
      const updated = skipDay(
        context.database,
        { skipped_at: context.clock.now().toISOString() },
        { user_id: operationPerson(context).id, day: input.day },
      );
      return { status: 200, body: { skipped: updated.length > 0 } };
    },
  }),
  defineOperation({
    ...shared,
    name: "add_day_note",
    method: "POST",
    path: "/api/days/note",
    bodyLimit: 16384,
    input: dayInput.extend({ note: zod.string().trim().min(1).max(2000) }),
    output: metadata,
    handler(input, context) {
      rejectFuture(input.day, context);
      const body = writeTransaction(context.database, () => {
        const result = appendDayNote(context.database, {
          ...input,
          user_id: operationPerson(context).id,
        });
        if (!result) throw new Error("Day note returned no row");
        return result;
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    ...shared,
    name: "list_unsigned_days",
    method: "GET",
    path: "/api/days/unsigned",
    input: zod.strictObject({}),
    output: zod.strictObject({ days: zod.array(metadata) }),
    handler(_input, context) {
      return {
        status: 200,
        body: {
          days: selectUnsignedDays(context.database, {
            user_id: operationPerson(context).id,
            today: today(context),
          }),
        },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "read_day",
    method: "GET",
    path: "/api/days/:day",
    input: dayInput,
    output: ledgerSchema.extend({
      ...metadata.shape,
      kcal_range: kcalRangeSchema,
      doses: zod.array(doseSchema),
      holiday: zod.boolean(),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const stored = selectDay(context.database, {
        user_id: person.id,
        day: input.day,
      });
      const ledger = readLedgerView(context.database, person.id, input.day);
      return {
        status: 200,
        body: {
          ...ledger,
          holiday: isHoliday(context.database, person.id, input.day),
          kcal_range: dayRange(
            ledger.entries,
            context.config.tdee.defaultRange,
          ),
          doses: readDayDoses(
            context.database,
            person,
            input.day,
            context.clock.now().toISOString(),
          ),
          signed_off_at: stored?.signed_off_at ?? null,
          hunger: stored?.hunger ?? null,
          fullness: stored?.fullness ?? null,
          notes: stored?.notes ?? null,
        },
      };
    },
  }),
];
