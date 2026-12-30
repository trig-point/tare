import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
  operationStock,
} from "../operations/registry.ts";
import {
  actOnPlannedItem,
  plannedItemActionInput,
  plannedItemActionOutput,
} from "../orders/eat.ts";
import { availabilitySchema } from "../pantry/availability.ts";
import { unlinkItemContainer } from "../prep/containers.ts";
import { clearIntakeSlots } from "../queries/clear-intake-slots.ts";
import { countSignedOffDays } from "../queries/count-signed-off-days.ts";
import { deleteDayTemplate } from "../queries/delete-day-template.ts";
import { deleteDayType } from "../queries/delete-day-type.ts";
import { deleteTemplateSlots } from "../queries/delete-template-slots.ts";
import { detachPlannedItems } from "../queries/detach-planned-items.ts";
import { insertDayTemplate } from "../queries/insert-day-template.ts";
import { insertDayType } from "../queries/insert-day-type.ts";
import { insertTemplateSlot } from "../queries/insert-template-slot.ts";
import { supersedeLunchQuestions } from "../queries/plan-lunch/supersede-lunch-questions.ts";
import { selectDayTemplate } from "../queries/select-day-template.ts";
import { selectDayType } from "../queries/select-day-type.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import { selectSignedOffIntake } from "../queries/select-signed-off-intake.ts";
import { selectTemplateSlots } from "../queries/select-template-slots.ts";
import { setDayType } from "../queries/set-day-type.ts";
import { setDefaultDayType } from "../queries/set-default-day-type.ts";
import { skipPlannedItemsOffTemplate } from "../queries/skip-planned-items-off-template.ts";
import { updateDayTemplate } from "../queries/update-day-template.ts";
import { updateDayType } from "../queries/update-day-type.ts";
import { updateSlotShare } from "../queries/update-slot-share.ts";
import { readTarget } from "../target/reader.ts";
import { resolvePlanDay } from "./future-days.ts";
import { planSlot, readPlannedItems } from "./items.ts";
import { selectedTemplate } from "./reader.ts";
import {
  budgetStatus,
  dayTypeSchema,
  identifier,
  planDayInput,
  planDayPath,
  plannedItemSchema,
  planSchema,
  planSlotInput,
  saveSharesInput,
  saveTemplateInput,
  saveTypeInput,
  slotBudgetSchema,
  slotSchema,
  templateSchema,
  validateSlots,
} from "./schema.ts";
import {
  assignSlot,
  minuteOfDay,
  slotBudgets,
  suggestShares,
} from "./slots.ts";
import { advanceWeekRevision, personToday } from "./weeks.ts";

type TargetConfig = Pick<
  OperationContext["config"],
  "tdee" | "activityCredit" | "activityBonusCap"
>;

export function readDayPlan(
  database: Database,
  person: Person,
  now: Date,
  config: TargetConfig,
  requestedDay?: string,
) {
  const { day, today } = resolvePlanDay(database, person, now, requestedDay);
  const plan = selectedTemplate(database, person, day, now);
  const target = readTarget(database, person, now, config);
  const status = plan.status === "no_day_type" ? plan.status : target.status;
  // A later day cannot know its activity bonus, so it budgets the base kcal.
  const dayTarget =
    target.status === "ready"
      ? {
          kcal: day > today ? target.base_kcal : target.kcal,
          protein_g: target.protein_g,
        }
      : null;
  const budgets =
    status === "ready" && dayTarget
      ? {
          status,
          target: dayTarget,
          slots: slotBudgets(
            plan.slots,
            selectLedgerEntries(database, { user_id: person.id, day }),
            dayTarget,
            day,
            now.toISOString(),
            person,
          ),
        }
      : { status, target: null, slots: [] };
  return { ...plan, budgets };
}

const readPlan = (context: OperationContext, day?: string) =>
  readDayPlan(
    context.database,
    operationPerson(context),
    context.clock.now(),
    context.config,
    day,
  );

export function nextSlot(
  database: Database,
  person: Person,
  now: Date,
  config: TargetConfig,
) {
  const plan = readDayPlan(database, person, now, config);
  const open = plan.slots.filter((slot) =>
    plan.budgets.slots.some(
      (row) => row.position === slot.position && !row.ended,
    ),
  );
  const next = assignSlot(open, minuteOfDay(now.toISOString(), person));
  return {
    status: plan.budgets.status,
    day: plan.day,
    slot:
      plan.budgets.slots.find((slot) => slot.position === next?.position) ??
      null,
    last: plan.budgets.slots.at(-1)?.position ?? null,
  };
}

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
const write = { ...shared, method: "POST", bodyLimit: 16384 } as const;
function owned<Value>(value: Value | null): Value {
  if (value === null) throw new OperationError(404, "not_found");
  return value;
}
function restricted<Result>(code: string, callback: () => Result): Result {
  try {
    return callback();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "SQLITE_CONSTRAINT_FOREIGNKEY"
    )
      throw new OperationError(409, code);
    throw error;
  }
}
export const planOperations = [
  defineOperation({
    ...write,
    name: "save_day_template",
    path: "/api/plan/templates",
    input: saveTemplateInput,
    output: zod
      .strictObject({
        deleted: zod.literal(true).optional(),
        template: templateSchema.optional(),
        slots: zod.array(slotSchema).min(1).optional(),
      })
      .refine((body) =>
        body.deleted === true
          ? body.template === undefined && body.slots === undefined
          : body.template !== undefined && body.slots !== undefined,
      ),
    handler(input, context) {
      const id = input.id as number;
      const name = input.name as string;
      const slots = input.slots as NonNullable<typeof input.slots>;
      const body = restricted("template_in_use", () =>
        writeTransaction(context.database, (scope) => {
          const user_id = operationPerson(context).id;
          if (input.action !== "create") {
            owned(selectDayTemplate(context.database, { user_id, id }));
            // Saves reuse positions and a deleted id can return, so stored
            // links would name another window; reads reassign these by time.
            clearIntakeSlots(context.database, { user_id, template_id: id });
            const detached = detachPlannedItems(
              context.database,
              { updated_at: context.clock.now().toISOString() },
              { user_id, template_id: id },
            );
            for (const row of detached)
              if (row.state === "planned")
                unlinkItemContainer(scope, user_id, row.id);
          }
          if (input.action !== "delete") validateSlots(slots);
          if (input.action === "delete") {
            deleteTemplateSlots(context.database, {
              user_id,
              template_id: id,
            });
            deleteDayTemplate(context.database, { user_id, id });
            return { deleted: true };
          }
          const template =
            input.action === "create"
              ? insertDayTemplate(context.database, {
                  user_id,
                  name,
                  created_at: context.clock.now().toISOString(),
                })
              : updateDayTemplate(context.database, { name }, { user_id, id });
          if (!template) throw new Error("Template save returned no row");
          const key = { user_id, template_id: template.id };
          deleteTemplateSlots(context.database, key);
          slots.forEach((slot, position) =>
            insertTemplateSlot(context.database, {
              ...key,
              position,
              name: slot.name,
              start_minute: slot.start_minute,
              end_minute: slot.end_minute,
              share_bp: Math.round(slot.share * 100),
              fill_hint: slot.fill_hint ?? null,
            }),
          );
          return {
            template,
            slots: selectTemplateSlots(context.database, key),
          };
        }),
      );
      return { status: input.action === "create" ? 201 : 200, body };
    },
  }),
  defineOperation({
    ...write,
    name: "save_slot_shares",
    path: "/api/plan/shares",
    input: saveSharesInput,
    output: zod.strictObject({ slots: zod.array(slotSchema).min(1) }),
    handler(input, context) {
      const slots = writeTransaction(context.database, () => {
        const key = {
          user_id: operationPerson(context).id,
          template_id: input.template_id,
        };
        owned(
          selectDayTemplate(context.database, {
            user_id: key.user_id,
            id: key.template_id,
          }),
        );
        const current = selectTemplateSlots(context.database, key);
        const positions = input.shares
          .map((value) => value.position)
          .toSorted((left, right) => left - right);
        if (
          positions.length !== current.length ||
          current.some((slot, index) => slot.position !== positions[index])
        )
          throw new OperationError(400, "slot_positions_mismatch");
        const share = (position: number) =>
          input.shares.find((value) => value.position === position)
            ?.share as number;
        validateSlots(
          current.map((slot) => ({
            name: slot.name,
            start_minute: slot.start_minute,
            end_minute: slot.end_minute,
            share: share(slot.position),
          })),
        );
        for (const slot of current)
          updateSlotShare(
            context.database,
            { share_bp: Math.round(share(slot.position) * 100) },
            { ...key, position: slot.position },
          );
        return selectTemplateSlots(context.database, key);
      });
      return { status: 200, body: { slots } };
    },
  }),
  defineOperation({
    ...write,
    name: "save_day_type",
    path: "/api/plan/day-types",
    input: saveTypeInput,
    output: zod
      .strictObject({
        deleted: zod.literal(true).optional(),
        day_type: dayTypeSchema.optional(),
      })
      .refine(
        (body) =>
          (body.deleted === undefined) !== (body.day_type === undefined),
      ),
    handler(input, context) {
      const id = input.id as number;
      const body = restricted("day_type_in_use", () =>
        writeTransaction(context.database, () => {
          const user_id = operationPerson(context).id;
          if (input.action !== "create")
            owned(selectDayType(context.database, { user_id, id }));
          if (input.action === "delete") {
            deleteDayType(context.database, { user_id, id });
            return { deleted: true };
          }
          owned(
            selectDayTemplate(context.database, {
              user_id,
              id: input.template_id as number,
            }),
          );
          const values = {
            name: input.name as string,
            template_id: input.template_id as number,
          };
          const day_type =
            input.action === "create"
              ? insertDayType(context.database, { user_id, ...values })
              : updateDayType(context.database, values, {
                  user_id,
                  id,
                });
          if (!day_type) throw new Error("Day type save returned no row");
          return { day_type };
        }),
      );
      return { status: input.action === "create" ? 201 : 200, body };
    },
  }),
  defineOperation({
    ...write,
    name: "set_default_day_type",
    path: "/api/plan/default-day-type",
    input: zod.strictObject({ day_type_id: identifier }),
    output: zod.strictObject({ day_type: dayTypeSchema }),
    handler(input, context) {
      const day_type = writeTransaction(context.database, () => {
        const user_id = operationPerson(context).id;
        const row = owned(
          selectDayType(context.database, { user_id, id: input.day_type_id }),
        );
        setDefaultDayType(context.database, { user_id, ...input });
        return row;
      });
      return { status: 200, body: { day_type } };
    },
  }),
  defineOperation({
    ...write,
    name: "set_day_type",
    path: "/api/plan/day-type",
    description:
      "Choose a day's type. On a later day inside a plan week, open planned items under the previous template are skipped and the week's revision advances. A change of template closes the day's open order_lunch_today question.",
    input: zod.strictObject({
      day_type_id: identifier,
      day: zod.iso.date().optional(),
    }),
    output: zod.strictObject({
      day: zod.iso.date(),
      day_type: dayTypeSchema,
      week_revision: identifier.optional(),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const day = input.day ?? personToday(person, now);
      const { day_type, week_revision } = writeTransaction(
        context.database,
        (scope) => {
          const row = owned(
            selectDayType(context.database, {
              user_id: person.id,
              id: input.day_type_id,
            }),
          );
          const templateBefore = selectedTemplate(
            context.database,
            person,
            day,
            now,
          ).template?.id;
          setDayType(context.database, {
            user_id: person.id,
            day,
            day_type_id: row.id,
          });
          // A different template changes which lunch a Yes would release.
          if (
            selectedTemplate(context.database, person, day, now).template
              ?.id !== templateBefore
          )
            supersedeLunchQuestions(
              context.database,
              { now: now.toISOString() },
              { user_id: person.id, subject_ref: day },
            );
          const revision =
            advanceWeekRevision(context.database, person.id, day, now)
              ?.revision ?? null;
          // The agent replans a changed day, so items left under the old template would only hide.
          if (revision !== null && day > personToday(person, now))
            for (const skipped of skipPlannedItemsOffTemplate(
              context.database,
              { updated_at: now.toISOString() },
              { user_id: person.id, day, template_id: row.template_id },
            ))
              unlinkItemContainer(scope, person.id, skipped.id);
          return { day_type: row, week_revision: revision };
        },
      );
      return {
        status: 200,
        body: {
          day,
          day_type,
          ...(week_revision === null ? {} : { week_revision }),
        },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "read_day_plan",
    method: "GET",
    path: `/api/plan/today/${planDayPath}`,
    input: planDayInput,
    output: planSchema,
    handler(input, context) {
      return {
        status: 200,
        body: readPlan(context, input.day),
      };
    },
  }),
  defineOperation({
    ...write,
    name: "plan_slot",
    path: "/api/plan/slot",
    description:
      "Plan a food or meal in a slot. Use item_id and revision to replace an open item. Find proposals in read_week_context. For an ordinary food, send needs_buying: false only if the person said they have enough, the pantry shows enough, or these servings move off a bought row of that food. Send true for an added row, extra servings or doubt. A to_buy item stays out of read_plan until confirmed on Week. Replanning the same bought food keeps it bought. Omit needs_buying for meals and prep batch foods. A batch food takes one free container and needs servings 1. Errors: 400 needs_buying_required, needs_buying_not_allowed, container_servings; 403 person_only; 409 purchase_requires_week, batch_fully_placed, container_spoils, before_prep_day.",
    input: planSlotInput,
    output: zod.strictObject({
      item: plannedItemSchema,
      pantry: availabilitySchema.optional(),
      week_revision: identifier.optional(),
    }),
    handler: planSlot,
  }),
  defineOperation({
    ...write,
    name: "planned_item_action",
    description:
      'Eat or skip a planned item. Eligible restaurant items default to eating out. Use eating_out only when eating. Eating a to_buy item returns 409 food_not_bought. A prep container\'s item cannot be eaten while the container is still planned_prep: 409 container_not_prepped with issues ["batch:<id>"]. Eating it from the fridge marks the container eaten; skipping unlinks it.',
    path: "/api/plan/items/action",
    bodyLimit: 8192,
    input: plannedItemActionInput,
    output: plannedItemActionOutput,
    handler(input, context) {
      return writeTransaction(context.database, (scope) => ({
        status: 200,
        body: actOnPlannedItem(
          scope,
          operationPerson(context),
          input,
          context.clock.now().toISOString(),
          operationStock(context),
        ),
      }));
    },
  }),
  defineOperation({
    ...shared,
    name: "read_plan",
    method: "GET",
    path: `/api/plan/${planDayPath}`,
    input: planDayInput,
    output: planSchema.safeExtend({
      planned_items: zod.array(plannedItemSchema),
      suggested_shares: zod
        .array(
          zod.strictObject({
            position: zod.number().int().nonnegative(),
            share: zod.number().int().min(1).max(100),
          }),
        )
        .nullable(),
    }),
    handler(input, context) {
      const plan = readPlan(context, input.day);
      const person = operationPerson(context);
      const user_id = { user_id: person.id };
      const signedOff = countSignedOffDays(context.database, user_id);
      if (!signedOff) throw new Error("Signed-off day count returned no row");
      return {
        status: 200,
        body: {
          ...plan,
          suggested_shares: suggestShares(
            plan.slots,
            selectSignedOffIntake(context.database, user_id),
            signedOff.count,
            person,
          ),
          planned_items: plan.template
            ? readPlannedItems(
                context.database,
                person.id,
                plan.day,
                plan.template.id,
              )
            : [],
        },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "next_slot",
    method: "GET",
    path: "/api/plan/next-slot",
    input: zod.strictObject({}),
    output: zod.strictObject({
      status: budgetStatus,
      slot: slotBudgetSchema.nullable(),
    }),
    handler(_input, context) {
      const { status, slot } = nextSlot(
        context.database,
        operationPerson(context),
        context.clock.now(),
        context.config,
      );
      return { status: 200, body: { status, slot } };
    },
  }),
];
