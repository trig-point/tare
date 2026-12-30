import { agentTokenOperations } from "../auth/agent-tokens.ts";
import { authOperations } from "../auth/routes.ts";
import { calendarOperations } from "../calendar/operations.ts";
import { goalOperations } from "../days/goals.ts";
import { dayReadOperations } from "../days/operations.ts";
import { daySignOffOperations } from "../days/sign-off.ts";
import { attachBarcodeOperation } from "../foods/barcodes.ts";
import { foodOperations } from "../foods/create.ts";
import { groceryBatchLineOperations } from "../grocery/batch-line-operations.ts";
import { groceryBatchOperations } from "../grocery/batch-operations.ts";
import { mappingOperations } from "../grocery/mapping-operations.ts";
import { groceryOperations } from "../grocery/operations.ts";
import { groceryOrderOperations } from "../grocery/order-operations.ts";
import { inboundTokenOperations } from "../inbound/tokens.ts";
import { loggingOperations } from "../logging/operations.ts";
import { lookupOperations } from "../lookup/operations.ts";
import { medicationOperations } from "../medications/operations.ts";
import { orderOperations } from "../orders/operations.ts";
import { ouraOperations } from "../oura/operations.ts";
import { pantryOperations } from "../pantry/operations.ts";
import { checkWeekOperation } from "../plan/check.ts";
import { foodPurchaseOperations } from "../plan/food-purchases.ts";
import { planOperations } from "../plan/operations.ts";
import { planOrderDriverOperations } from "../plan/order-driver-operations.ts";
import { planOrderOperations } from "../plan/order-operations.ts";
import { payerCardOperations } from "../plan/payer-cards.ts";
import { submitWeekOperation } from "../plan/submit-week.ts";
import { readWeekContext } from "../plan/week-context.ts";
import { planWeekOperations } from "../plan/week-operations.ts";
import { listOpenWeeks, readWeekView } from "../plan/week-view.ts";
import { planBatchOperation } from "../prep/batches.ts";
import { containerOperations } from "../prep/container-operations.ts";
import {
  markBatchBoughtOperation,
  unmarkBatchBoughtOperation,
} from "../prep/mark-bought.ts";
import { markBatchPreppedOperation } from "../prep/mark-prepped.ts";
import { profileOperations } from "../profile/operations.ts";
import { questionOperations } from "../questions/operations.ts";
import { recipeOperations } from "../recipes/operations.ts";
import { regularMealOperations } from "../regular-meals/operations.ts";
import { restaurantItemOperations } from "../restaurant-items/operations.ts";
import { signalOperations } from "../signals/operations.ts";
import { targetNoticeOperations } from "../target/operations.ts";
import { trendOperations } from "../trend/operations.ts";
import { coachOperations } from "../workout/coach-operations.ts";
import { movementOperations } from "../workout/movements.ts";
import { workoutOperations } from "../workout/operations.ts";
import { restOperations } from "../workout/rest.ts";
import { trainingOperations } from "../workout/training-context.ts";
import type { Operation } from "./registry.ts";

export const operations: Operation[] = [
  ...authOperations,
  ...ouraOperations,
  ...calendarOperations,
  ...agentTokenOperations,
  ...inboundTokenOperations,
  ...loggingOperations,
  ...dayReadOperations,
  ...daySignOffOperations,
  ...goalOperations,
  ...trendOperations,
  ...lookupOperations,
  ...questionOperations,
  ...signalOperations,
  ...orderOperations,
  ...profileOperations,
  ...targetNoticeOperations,
  ...regularMealOperations,
  ...restaurantItemOperations,
  ...foodOperations,
  attachBarcodeOperation,
  ...recipeOperations,
  ...planOperations,
  ...planWeekOperations,
  ...foodPurchaseOperations,
  ...planOrderOperations,
  ...planOrderDriverOperations,
  ...payerCardOperations,
  checkWeekOperation,
  submitWeekOperation,
  readWeekContext,
  readWeekView,
  listOpenWeeks,
  planBatchOperation,
  markBatchBoughtOperation,
  unmarkBatchBoughtOperation,
  markBatchPreppedOperation,
  ...containerOperations,
  ...pantryOperations,
  ...groceryOperations,
  ...groceryOrderOperations,
  ...groceryBatchOperations,
  ...groceryBatchLineOperations,
  ...mappingOperations,
  ...workoutOperations,
  ...coachOperations,
  ...restOperations,
  ...movementOperations,
  ...trainingOperations,
  ...medicationOperations,
];
export const agentOperations = operations.filter(
  (operation) => operation.callerClass === "browser_and_agent",
);

export function agentOperationsFor(mode: "access" | "fallback") {
  return operations.filter(
    (operation) =>
      operation.callerClass === "browser_and_agent" &&
      operation.modes.includes(mode),
  );
}
