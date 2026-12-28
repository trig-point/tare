import { z as zod } from "zod";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { effectiveSpoilBy } from "../prep/containers.ts";
import { selectOpenWeekApprovalQuestion } from "../queries/plan-weeks/select-open-week-approval-question.ts";
import { listBatchContainers } from "../queries/prep/list-batch-containers.ts";
import { listPrepBatchInputs } from "../queries/prep/list-prep-batch-inputs.ts";
import { selectRecipe } from "../queries/select-recipe.ts";
import { methodOf, methodView } from "../recipes/method.ts";
import { checkWeekAndOrders, checkWeekShape } from "./check.ts";
import { readPlannedItems } from "./items.ts";
import { plannedItemSchema, planSchema } from "./schema.ts";
import {
  available,
  batchSchema,
  field,
  readIntents,
  readWeek,
  ready,
  run,
  unavailable,
  weekBatches,
  weekDayPlans,
} from "./week-context.ts";
import {
  currentPlanSettings,
  findWeek,
  openWeeks,
  personToday,
  weekStates,
} from "./weeks.ts";

const dayPlansSchema = zod.array(
  zod.strictObject({
    day: zod.iso.date(),
    plan: planSchema
      .safeExtend({ planned_items: zod.array(plannedItemSchema) })
      .nullable(),
  }),
);
const checkSchema = available(
  zod.strictObject({
    limits: checkWeekShape.limits,
    days: checkWeekShape.days,
    orders: checkWeekShape.orders,
    pass: checkWeekShape.pass,
  }),
);
const containerSchema = batchSchema.shape.containers.element.extend({
  spoil_by: zod.iso.date().nullable(),
});
const viewBatchSchema = batchSchema.extend({
  ...methodView,
  containers: zod.array(containerSchema),
  inputs: zod.array(
    zod.strictObject({
      position: zod.number().int().nonnegative(),
      food_name: zod.string(),
      amount: zod.string(),
      note: zod.string().nullable(),
    }),
  ),
});
const weekShape = (field(readWeek, "week") as zod.ZodNullable).unwrap();

type WeekBatch = ReturnType<typeof weekBatches>[number];

/** Adds each container's spoil-by (planned prep counts from its prep day) and the batch's inputs in household measures. */
function viewBatch(
  context: Parameters<typeof run>[2],
  userId: number,
  keepDays: number,
  batch: WeekBatch,
) {
  const key = { user_id: userId, batch_id: batch.id };
  const stored = listBatchContainers(context.database, key);
  // Read from the recipe, not the batch, so batches already planned show it.
  const recipe = selectRecipe(context.database, {
    user_id: userId,
    id: batch.recipe_id,
  });
  return {
    ...batch,
    ...methodOf(recipe ?? null),
    containers: batch.containers.map((container) => {
      const row = stored.find((candidate) => candidate.id === container.id);
      const hasSpoilBy =
        container.state === "planned_prep" || row?.spoil_by != null;
      return {
        ...container,
        spoil_by:
          row && hasSpoilBy
            ? effectiveSpoilBy(row, batch.prep_day, keepDays)
            : null,
      };
    }),
    inputs: listPrepBatchInputs(context.database, key).map((input) => ({
      position: input.position,
      food_name: input.food_name,
      amount: input.amount_text,
      note: input.note,
    })),
  };
}

export const readWeekView = defineOperation({
  name: "read_week_view",
  description:
    "The Week page's read: the week with its state and revision, each day's plan and check result (totals, reasons), batches with inputs in household measures, containers with spoil-by and revision, order intents, and the approval state with its open approval question. Without a week start it reads next week when it exists, otherwise the week containing today; status is no_open_week when there is none.",
  method: "GET",
  path: "/api/plan/week-view/:week_start?",
  modes: ["access", "fallback"],
  callerClass: "browser",
  admin: false,
  input: zod.strictObject({ week_start: zod.iso.date().optional() }),
  output: zod.discriminatedUnion("status", [
    zod.strictObject({
      status: zod.literal("no_open_week"),
      today: zod.iso.date(),
    }),
    zod.strictObject({
      status: zod.literal("open_week"),
      today: zod.iso.date(),
      week: weekShape,
      day_plans: dayPlansSchema,
      check: checkSchema,
      batches: zod.array(viewBatchSchema),
      order_intents: field(readIntents, "intents"),
      approval: zod.strictObject({
        state: zod.enum(weekStates),
        question: zod
          .strictObject({ id: zod.number().int(), prompt: zod.string() })
          .nullable(),
      }),
    }),
  ]),
  async handler(input, context) {
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    const { week } = await run<{
      week: {
        start_day: string;
        state: (typeof weekStates)[number];
        days: { day: string }[];
      } | null;
    }>(readWeek, { week_start: input.week_start }, context);
    if (!week)
      return { status: 200, body: { status: "no_open_week" as const, today } };
    const stored = findWeek(context.database, person.id, week.start_day);
    if (!stored) throw new Error("Week disappeared during a read");
    const keepDays = currentPlanSettings(
      context.database,
      person.id,
      today,
    ).keep_days;
    const intents = await run<{ intents: unknown[] }>(
      readIntents,
      { week_start: week.start_day },
      context,
    );
    return {
      status: 200,
      body: {
        status: "open_week" as const,
        today,
        week,
        day_plans: dayPlans(context, week.days, today),
        check: checkPart(context, stored),
        batches: weekBatches(context.database, person.id, week.start_day).map(
          (batch) => viewBatch(context, person.id, keepDays, batch),
        ),
        order_intents: intents.intents,
        approval: {
          state: week.state,
          question:
            selectOpenWeekApprovalQuestion(context.database, {
              user_id: person.id,
              subject_ref: String(stored.id),
            }) ?? null,
        },
      },
    };
  },
});

export const listOpenWeeks = defineOperation({
  name: "list_open_weeks",
  description:
    "The start day and state of each of the person's plan weeks whose last day has not ended, earliest first. The Week page's week switch.",
  method: "GET",
  path: "/api/plan/open-weeks",
  modes: ["access", "fallback"],
  callerClass: "browser",
  admin: false,
  input: zod.strictObject({}),
  output: zod.strictObject({
    weeks: zod.array(
      zod.strictObject({
        start_day: zod.iso.date(),
        state: zod.enum(weekStates),
      }),
    ),
  }),
  handler(_input, context) {
    const person = operationPerson(context);
    const today = personToday(person, context.clock.now());
    return {
      status: 200,
      body: {
        weeks: openWeeks(context.database, person.id, today).map((week) => ({
          start_day: week.start_day,
          state: week.state as (typeof weekStates)[number],
        })),
      },
    };
  },
});

/** The day plans of read_week_context, each with the planned items read_plan returns for it. */
function dayPlans(
  context: Parameters<typeof run>[2],
  days: { day: string }[],
  today: string,
) {
  const userId = operationPerson(context).id;
  return weekDayPlans(context, days, today).map(({ day, plan }) => ({
    day,
    plan: plan && {
      ...plan,
      planned_items: plan.template
        ? readPlannedItems(context.database, userId, day, plan.template.id)
        : [],
    },
  }));
}

/** Without limits the check cannot run; the page needs to see that, not a pass. */
function checkPart(
  context: Parameters<typeof run>[2],
  week: NonNullable<ReturnType<typeof findWeek>>,
) {
  try {
    const { limits, days, orders, pass } = checkWeekAndOrders(
      context.database,
      operationPerson(context),
      context.clock.now(),
      context.config,
      week,
    );
    return ready({ limits, days, orders, pass });
  } catch (caught) {
    if (
      caught instanceof OperationError &&
      caught.code === "limits_unavailable"
    )
      return unavailable(caught.code);
    throw caught;
  }
}
