import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
  operationStock,
} from "../operations/registry.ts";
import { returnEatenMeal } from "../orders/eat.ts";
import { stockResult, stockView } from "../pantry/stock-view.ts";
import { deleteIntake } from "../queries/delete-intake.ts";
import { deleteWeight } from "../queries/delete-weight.ts";
import { selectIntakeEntry } from "../queries/select-intake-entry.ts";
import { selectWeight } from "../queries/select-weight.ts";
import { updateEatingOut } from "../queries/update-eating-out.ts";
import { updateIntake } from "../queries/update-intake.ts";
import { updateWeight } from "../queries/update-weight.ts";
import { canonicalInstant, localDay } from "./day.ts";
import {
  adHocBasis,
  canTagEatingOut,
  eatingOutValue,
  intakeRead,
  isOrderEntry,
  takesMenuNumbers,
} from "./eating-out.ts";
import {
  insertIntake,
  readReferenceFood,
  readServingRange,
  referenceSnapshot,
} from "./intake.ts";
import { logMealParts } from "./meal-parts.ts";
import { resolveProvenance } from "./provenance.ts";
import {
  editIntakeInput,
  editWeightInput,
  idInput,
  intakeReadRow,
  logFoodInput,
  logWeightInput,
  numbersFrom,
  nutrientKeys,
  validateNumbers,
  weightRow,
} from "./schemas.ts";
import { toppingChangedFood } from "./topping-changes.ts";
import { insertWeight } from "./weight.ts";

const shared = {
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
const base = { ...shared, modes: [...shared.modes], bodyLimit: 8192 };
const logFood = defineOperation({
  ...base,
  name: "log_food",
  description:
    "Use eat_meal for meal kits. If a meal-kit meal is already logged, use link_meal_entry instead. Ask with ask_entry_nutrition for missing label values. Never estimate nutrition. Use one food_id or source_food_id with servings and no name, source or nutrients. To log a restaurant item with a default topping left off or halved, send topping_changes with its food_id: promote the item first with promote_restaurant_variant, take topping names from the pick's savings line or from the refusal, and note that the change applies to every serving. For ad hoc food, omit servings and provide a name and at least one of kcal, protein_g, carbs_g, fat_g or fiber_g. For an ad hoc food, optionally send serving_size and serving_unit together to set its saved serving. With both set, an optional barcode attaches to the saved food in the same write. Use amount_estimated: true for a guessed portion, with both servings bounds or neither. Omit provenance for an estimated amount. Eligible restaurant meals default to eating out. Use eating_out to override. For ad hoc entries, send packaged_food for a package or kcal_basis with non-null kcal for a posted menu. An ad hoc entry is also saved as a food with restaurant if sent, and links to it; the same name with the same values reuses that food. saved_food is name_taken when another food already has the name, and the entry stays unlinked.",
  method: "POST",
  path: "/api/intake",
  input: logFoodInput,
  inputIssues: true,
  output: zod.object({
    entry: intakeReadRow,
    created: zod.boolean(),
    saved_food: zod.enum(["created", "reused", "name_taken"]).optional(),
    stock: stockResult.optional(),
  }),
  handler({ barcode, ...input }, context) {
    const { stock, ...body } = writeTransaction(context.database, (scope) =>
      insertIntake(
        scope,
        operationPerson(context),
        input.food_id !== undefined || input.source_food_id !== undefined
          ? {
              ...input,
              servings: input.servings as number,
              reference:
                input.food_id !== undefined
                  ? { kind: "food", id: input.food_id }
                  : { kind: "source_food", id: input.source_food_id as number },
              claim: { provenance: input.provenance },
              estimatedRange: input.amount_estimated
                ? readServingRange(
                    input.servings as number,
                    input.servings_low,
                    input.servings_high,
                  )
                : undefined,
            }
          : {
              ...input,
              name: input.name as string,
              numbers: numbersFrom(input),
              claim: { provenance: input.provenance, source: input.source },
              saveFood:
                input.serving_size !== undefined &&
                input.serving_unit !== undefined
                  ? {
                      numbers: numbersFrom(input),
                      servings: 1,
                      serving_size: input.serving_size,
                      serving_unit: input.serving_unit,
                      ...(barcode === undefined ? {} : { barcode }),
                    }
                  : true,
            },
        context.clock,
        operationStock(context),
      ),
    );
    return {
      status: body.created ? 201 : 200,
      body: {
        ...body,
        entry: intakeRead(context.database, body.entry),
        stock: stockView(context.database, stock),
      },
    };
  },
});
const logWeight = defineOperation({
  ...base,
  name: "log_weight",
  description: "Log a weigh-in with an optional note.",
  method: "POST",
  path: "/api/weights",
  input: logWeightInput,
  output: zod.object({ entry: weightRow, created: zod.boolean() }),
  handler(input, context) {
    const body = writeTransaction(context.database, (scope) =>
      insertWeight(scope, operationPerson(context), input, context.clock),
    );
    return { status: body.created ? 201 : 200, body };
  },
});
const editIntake = defineOperation({
  ...base,
  name: "edit_intake",
  description:
    "Edit an intake entry's eaten_at or portion_note, servings for a referenced food, or name and nutrition numbers for ad hoc food. For an estimated amount, set both serving bounds to bracket servings or use amount_measured: true to clear the estimate without sending bounds. Send only eating_out to preserve sign-off. For a posted menu correction, send kcal and kcal_basis: menu together.",
  method: "PATCH",
  path: "/api/intake/:id",
  input: editIntakeInput,
  output: zod.object({ entry: intakeReadRow, stock: stockResult.optional() }),
  handler(input, context) {
    const person = operationPerson(context);
    const body = writeTransaction(context.database, (scope) => {
      const { id, eating_out, kcal_basis, ...changes } = input;
      const owner = { user_id: person.id, id };
      const stored = selectIntakeEntry(context.database, owner);
      if (!stored) throw new OperationError(404, "not_found");
      if (
        eating_out !== undefined &&
        kcal_basis === undefined &&
        Object.values(changes).every((value) => value === undefined)
      ) {
        const tag = eatingOutValue(
          eating_out,
          false,
          canTagEatingOut(context.database, stored),
        );
        const updated = updateEatingOut(
          context.database,
          { eating_out: tag },
          owner,
        )[0];
        if (!updated) throw new Error("Eating-out update returned no entry");
        return { entry: intakeRead(context.database, updated) };
      }
      const reference = stored.servings !== null;
      const estimated = stored.amount_estimated === 1;
      const changesRange =
        input.servings_low !== undefined || input.servings_high !== undefined;
      if (
        (!estimated && (changesRange || input.amount_measured)) ||
        (changesRange && input.amount_measured)
      )
        throw new OperationError(400, "invalid_request");
      const changesNumbers = nutrientKeys.some(
        (key) => input[key] !== undefined,
      );
      if (
        reference &&
        Object.keys(input).some(
          (key) =>
            ![
              "id",
              "eaten_at",
              "servings",
              "portion_note",
              "eating_out",
              "amount_measured",
              "servings_low",
              "servings_high",
            ].includes(key),
        )
      )
        throw new OperationError(400, "invalid_request");
      if (!reference && input.servings !== undefined)
        throw new OperationError(400, "invalid_request");
      // A claim only applies to new numbers, so a claim-only patch would be a silent no-op.
      if (
        !changesNumbers &&
        (input.provenance !== undefined || input.source !== undefined)
      )
        throw new OperationError(400, "invalid_request");
      if (kcal_basis !== undefined && input.kcal == null)
        throw new OperationError(400, "invalid_kcal_basis");
      let merged = {
        ...stored,
        ...changes,
        ...owner,
        provenance: stored.provenance,
        source: stored.source,
      };
      const resnapshot =
        reference &&
        (input.servings !== undefined || changesRange || input.amount_measured);
      if (resnapshot) {
        const ref =
          stored.food_id !== null
            ? { kind: "food" as const, id: stored.food_id }
            : {
                kind: "source_food" as const,
                id: stored.source_food_id as number,
              };
        const servings = input.servings ?? (stored.servings as number);
        const keptRange =
          stored.servings_low !== null &&
          stored.servings_high !== null &&
          stored.servings_low <= servings &&
          servings <= stored.servings_high
            ? { low: stored.servings_low, high: stored.servings_high }
            : null;
        const estimatedRange =
          estimated && !input.amount_measured
            ? changesRange
              ? readServingRange(
                  servings,
                  input.servings_low,
                  input.servings_high,
                )
              : keptRange
            : undefined;
        const food =
          ref.kind === "food" ? readReferenceFood(scope, person, ref) : null;
        const changed =
          food && "user_id" in food
            ? toppingChangedFood(context.database, stored, food)
            : null;
        merged = {
          ...merged,
          ...referenceSnapshot(
            scope,
            person,
            ref,
            servings,
            {},
            estimatedRange,
            isOrderEntry(context.database, stored),
            changed ?? undefined,
          ),
          ...(changed && { kcal_basis: stored.kcal_basis }),
        };
      } else if (changesNumbers) {
        merged.provenance = resolveProvenance(input, null);
        merged.source =
          input.source === undefined ? stored.source : input.source;
      }
      const replacesKcal = !reference && input.kcal !== undefined;
      const menuLabel =
        !reference &&
        merged.provenance === "label" &&
        takesMenuNumbers(context.database, stored);
      const label =
        !reference &&
        changesNumbers &&
        !menuLabel &&
        (stored.kcal_basis === "label" ||
          (stored.kcal_basis === "legacy" && stored.provenance === "label") ||
          input.provenance === "label");
      if (replacesKcal || label) {
        merged.kcal_basis = adHocBasis(
          menuLabel && merged.kcal !== null
            ? (kcal_basis ?? "menu")
            : kcal_basis,
          merged.kcal,
          label,
          stored.packaged_food === 1,
        );
      }
      if (eating_out !== undefined || resnapshot || replacesKcal || label)
        merged.eating_out = eatingOutValue(
          eating_out,
          stored.eating_out === 1,
          canTagEatingOut(context.database, merged),
        );
      if (!reference) validateNumbers(numbersFrom(merged));
      merged.eaten_at =
        input.eaten_at === undefined
          ? stored.eaten_at
          : canonicalInstant(input.eaten_at);
      merged.day =
        input.eaten_at === undefined
          ? stored.day
          : localDay(merged.eaten_at, person.timezone, person.day_start_hour);
      merged.updated_at = context.clock.now().toISOString();
      if (merged.eaten_at !== stored.eaten_at) {
        merged.slot_template_id = null;
        merged.slot_position = null;
      }
      const updated = updateIntake(context.database, merged, owner)[0];
      if (!updated) throw new Error("Intake update returned no entry");
      // The servings trigger has already resized or frozen the request; this only reads it.
      const outcome = estimated
        ? null
        : operationStock(context).record(scope, person.id, updated, false);
      return {
        entry: intakeRead(context.database, updated),
        stock: stockView(context.database, outcome),
      };
    });
    return { status: 200, body };
  },
});
const editWeight = defineOperation({
  ...base,
  name: "edit_weight",
  description: "Edit a weigh-in. Set note to null to clear it.",
  method: "PATCH",
  path: "/api/weights/:id",
  input: editWeightInput,
  output: zod.object({ entry: weightRow }),
  handler(input, context) {
    const person = operationPerson(context);
    const entry = writeTransaction(context.database, () => {
      const owner = { user_id: person.id, id: input.id };
      const stored = selectWeight(context.database, owner);
      if (!stored) throw new OperationError(404, "not_found");
      const measured_at =
        input.measured_at === undefined
          ? stored.measured_at
          : canonicalInstant(input.measured_at);
      const updated = updateWeight(
        context.database,
        {
          ...stored,
          ...input,
          ...owner,
          measured_at,
          day:
            input.measured_at === undefined
              ? stored.day
              : localDay(measured_at, person.timezone, person.day_start_hour),
        },
        owner,
      )[0];
      if (!updated) throw new Error("Weight update returned no entry");
      return updated;
    });
    return { status: 200, body: { entry } };
  },
});
const deleted = zod.object({ deleted: zod.literal(true), id: zod.number() });
const removeIntake = defineOperation({
  ...base,
  name: "delete_intake",
  path: "/api/intake/:id",
  method: "DELETE",
  input: idInput,
  output: deleted.extend({ stock: stockResult.optional() }),
  handler(input, context) {
    const person = operationPerson(context);
    const body = writeTransaction(context.database, (scope) => {
      const owner = { id: input.id, user_id: person.id };
      const stored = selectIntakeEntry(context.database, owner);
      if (!stored) throw new OperationError(404, "not_found");
      const outcome = operationStock(context).record(
        scope,
        person.id,
        stored,
        false,
      );
      // The delete trigger cancels or detaches the request; report its state afterwards.
      deleteIntake(context.database, owner);
      returnEatenMeal(scope, person, stored, context.clock.now().toISOString());
      return {
        deleted: true as const,
        id: stored.id,
        stock: outcome?.request_id
          ? stockView(context.database, outcome)
          : undefined,
      };
    });
    return { status: 200, body };
  },
});
const removeWeight = defineOperation({
  ...base,
  name: "delete_weight",
  path: "/api/weights/:id",
  method: "DELETE",
  input: idInput,
  output: deleted,
  handler(input, context) {
    const removed = writeTransaction(context.database, () =>
      deleteWeight(context.database, {
        id: input.id,
        user_id: operationPerson(context).id,
      }),
    );
    if (!removed[0]) throw new OperationError(404, "not_found");
    return { status: 200, body: { deleted: true, id: removed[0].id } };
  },
});
export const loggingOperations = [
  logFood,
  logMealParts,
  editIntake,
  logWeight,
  editWeight,
  removeIntake,
  removeWeight,
];
