import type { Database } from "better-sqlite3";
import { z } from "zod";
import type { Person } from "../auth/middleware.ts";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { listPlannedItems } from "../queries/list-planned-items.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { selectFood } from "../queries/select-food.ts";
import { setPlannedItemPurchase } from "../queries/set-planned-item-purchase.ts";
import { selectedTemplate } from "./reader.ts";
import { foodPurchase, identifier } from "./schema.ts";
import { findWeek, personToday, weekEnd } from "./weeks.ts";

export const weekFoodPurchase = z.strictObject({
  food_id: identifier,
  name: z.string(),
  day: z.iso.date(),
  servings: z.number().positive(),
  purchase: foodPurchase,
});

function weekFoodPurchaseRows(
  database: Database,
  person: Person,
  now: Date,
  weekId: number,
) {
  const user_id = person.id;
  const today = personToday(person, now);
  return listPlanWeekDays(database, { user_id, week_id: weekId }).flatMap(
    ({ day }) => {
      if (day < today) return [];
      const { template } = selectedTemplate(database, person, day, now);
      if (!template) return [];
      return listPlannedItems(database, {
        user_id,
        day,
        template_id: template.id,
      }).filter((item) => item.state === "planned" && item.purchase !== null);
    },
  );
}

export function readWeekFoodPurchases(
  database: Database,
  person: Person,
  now: Date,
  weekId: number,
) {
  return weekFoodPurchaseRows(database, person, now, weekId).map(
    ({ food_id, day, servings, purchase }) => {
      const food = selectFood(database, {
        user_id: person.id,
        id: food_id as number,
      });
      if (!food) throw new Error("Planned food is missing");
      return { food_id, name: food.name, day, servings, purchase };
    },
  );
}

export const foodPurchaseOperations = (["bought", "to_buy"] as const).map(
  (purchase) => {
    const undo = purchase === "to_buy";
    return defineOperation({
      name: undo ? "unmark_food_bought" : "mark_food_bought",
      description: undo
        ? "Undo confirmation for the week's open servings of this food."
        : "Confirm the week's open servings of this food.",
      method: "POST",
      path: undo ? "/api/plan/food/bought/undo" : "/api/plan/food/bought",
      modes: ["access", "fallback"],
      callerClass: "browser",
      admin: false,
      bodyLimit: 1024,
      input: z.strictObject({ week_start: z.iso.date(), food_id: identifier }),
      output: z.strictObject({ updated: z.number().int().nonnegative() }),
      handler(input, context) {
        const { database } = context;
        const person = operationPerson(context);
        const now = context.clock.now();
        return writeTransaction(database, () => {
          const week = findWeek(database, person.id, input.week_start);
          if (!week) throw new OperationError(404, "week_not_found");
          const food = selectFood(database, {
            user_id: person.id,
            id: input.food_id,
          });
          if (!food) throw new OperationError(404, "food_not_found");
          if (weekEnd(week.start_day) < personToday(person, now))
            throw new OperationError(409, "week_closed");
          const rows = weekFoodPurchaseRows(
            database,
            person,
            now,
            week.id,
          ).filter(
            (row) => row.food_id === food.id && row.purchase !== purchase,
          );
          for (const { id } of rows) {
            const { changes } = setPlannedItemPurchase(
              database,
              { purchase, updated_at: now.toISOString() },
              { user_id: person.id, id },
            );
            if (changes !== 1)
              throw new Error("Planned food update found no row");
          }
          return { status: 200, body: { updated: rows.length } };
        });
      },
    });
  },
);
