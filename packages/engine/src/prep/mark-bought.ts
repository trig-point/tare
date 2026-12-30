import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  defineOperation,
  isPersonCredential,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { personToday, weekEnd } from "../plan/weeks.ts";
import { insertPersonPurchase } from "../queries/prep/insert-person-purchase.ts";
import { listBatchContainers } from "../queries/prep/list-batch-containers.ts";
import { selectActivePurchase } from "../queries/prep/select-active-purchase.ts";
import { selectPrepBatchPrep } from "../queries/prep/select-prep-batch-prep.ts";
import { selectPrepBatchWeek } from "../queries/prep/select-prep-batch-week.ts";
import {
  type SelectPurchaseResult,
  selectPurchase,
} from "../queries/prep/select-purchase.ts";
import { selectPurchaseByMutation } from "../queries/prep/select-purchase-by-mutation.ts";
import { selectPurchaseByTakeBack } from "../queries/prep/select-purchase-by-take-back.ts";
import { takeBackPurchase } from "../queries/prep/take-back-purchase.ts";

const identifier = zod.number().int().positive();
export const boughtSchema = zod.strictObject({
  id: identifier,
  source: zod.enum(["person", "plan_order"]),
  at: zod.iso.datetime(),
});
const purchaseReceipt = boughtSchema.extend({
  batch_id: identifier,
  taken_back_at: zod.iso.datetime().nullable(),
});

function purchaseView({ created_at, ...receipt }: SelectPurchaseResult) {
  return purchaseReceipt.parse({ ...receipt, at: created_at });
}

export const markBatchBoughtOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "mark_batch_bought",
  method: "POST",
  path: "/api/plan/batch/bought",
  bodyLimit: 1024,
  description:
    "The person confirms they got the groceries for a batch on the Week page. Send a UUID mutation_id and the batch_id. If you are an agent, ask the person to use Got the groceries on the Week page. The week revision does not change. Returns 201 for a new purchase and 200 for a retry, including taken_back_at if it was undone. Errors: 403 person_only; 404 batch_not_found; 409 mutation_conflict, batch_already_prepped, week_closed, no_containers_to_prep, batch_already_bought.",
  input: zod.strictObject({ mutation_id: zod.uuid(), batch_id: identifier }),
  output: purchaseReceipt,
  handler(input, context) {
    if (!isPersonCredential(context))
      throw new OperationError(403, "person_only");
    const person = operationPerson(context);
    const now = context.clock.now();
    const mutation = {
      user_id: person.id,
      mutation_id: input.mutation_id.toLowerCase(),
    };
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const [prior] = selectPurchaseByMutation(database, mutation);
      if (prior) {
        if (prior.batch_id !== input.batch_id)
          throw new OperationError(409, "mutation_conflict");
        return { status: 200, body: purchaseView(prior) };
      }
      const [batch] = selectPrepBatchWeek(database, {
        user_id: person.id,
        id: input.batch_id,
      });
      if (!batch) throw new OperationError(404, "batch_not_found");
      const key = { user_id: person.id, batch_id: batch.id };
      if (selectPrepBatchPrep(database, key).length > 0)
        throw new OperationError(409, "batch_already_prepped");
      if (weekEnd(batch.week_start) < personToday(person, now))
        throw new OperationError(409, "week_closed");
      if (
        !listBatchContainers(database, key).some(
          ({ state }) => state === "planned_prep",
        )
      )
        throw new OperationError(409, "no_containers_to_prep");
      if (selectActivePurchase(database, key).length > 0)
        throw new OperationError(409, "batch_already_bought");
      const body = insertPersonPurchase(database, {
        ...mutation,
        batch_id: batch.id,
        created_at: now.toISOString(),
      });
      if (!body) throw new Error("Purchase insert returned no receipt");
      return { status: 201, body: purchaseView(body) };
    });
  },
});

export const unmarkBatchBoughtOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser",
  admin: false,
  name: "unmark_batch_bought",
  method: "POST",
  path: "/api/plan/batch/bought/undo",
  bodyLimit: 1024,
  description:
    "Undo a grocery confirmation before the batch is prepped. Send a UUID mutation_id and the purchase_id from the Week page. Retries return the same taken-back receipt. The week revision does not change. Errors: 404 purchase_not_found; 409 mutation_conflict, batch_already_prepped, purchase_already_taken_back.",
  input: zod.strictObject({ mutation_id: zod.uuid(), purchase_id: identifier }),
  output: purchaseReceipt,
  handler(input, context) {
    const mutation = {
      user_id: operationPerson(context).id,
      mutation_id: input.mutation_id.toLowerCase(),
    };
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const [prior] = selectPurchaseByTakeBack(database, mutation);
      if (prior) {
        if (prior.id !== input.purchase_id)
          throw new OperationError(409, "mutation_conflict");
        return { status: 200, body: purchaseView(prior) };
      }
      const key = { user_id: mutation.user_id, id: input.purchase_id };
      const [purchase] = selectPurchase(database, key);
      if (!purchase) throw new OperationError(404, "purchase_not_found");
      if (
        selectPrepBatchPrep(database, {
          user_id: key.user_id,
          batch_id: purchase.batch_id,
        }).length > 0
      )
        throw new OperationError(409, "batch_already_prepped");
      if (purchase.taken_back_at !== null)
        throw new OperationError(409, "purchase_already_taken_back");
      const [body] = takeBackPurchase(
        database,
        {
          mutation_id: mutation.mutation_id,
          taken_back_at: context.clock.now().toISOString(),
        },
        key,
      );
      if (!body) throw new Error("Purchase undo returned no receipt");
      return { status: 200, body: purchaseView(body) };
    });
  },
});
