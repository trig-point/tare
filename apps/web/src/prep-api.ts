import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { refreshDays } from "./days-api.ts";
import { clientId } from "./outbox-store.ts";
import { refreshToday } from "./today-api.ts";
import { type Container, weekViewsKey } from "./week-api.ts";

const markPreppedResult = z.object({
  not_consumed: z.array(
    z.object({
      position: z.number(),
      food_name: z.string(),
      reason: z.string(),
    }),
  ),
});

// No pantry connected, or not the owner: nothing the person can act on.
const unnoticed = new Set(["disabled", "not_owner"]);
const stockText: Record<string, string> = {
  reset_required: "pantry needs a reset",
  no_binding: "no pantry product linked",
  product_missing: "pantry product missing",
  unit_mismatch: "pantry unit differs",
  tare_enabled: "pantry product uses tare weight",
};

const refusalText: Record<string, string> = {
  stale_revision: "Changed elsewhere, try again",
  container_not_found: "Container not found",
  batch_not_found: "Batch not found",
  container_not_in_fridge: "Not in the fridge",
  container_not_discardable: "Can’t discard it",
  container_not_movable: "Can’t move it",
  batch_already_prepped: "Already prepped",
  batch_already_bought: "Groceries already confirmed",
  batch_not_bought: "Confirm the groceries first",
  person_only: "Confirm on the Week page",
  purchase_not_found: "Purchase not found",
  purchase_already_taken_back: "Already undone",
  mutation_conflict: "Changed elsewhere, try again",
  no_containers_to_prep: "Nothing to prep",
  week_closed: "The week is over",
  day_in_past: "That day has passed",
  day_outside_open_weeks: "That day is outside the open weeks",
  no_day_type: "That day has no type",
  slot_not_found: "No such slot",
  slot_ended: "That slot has ended",
  slot_not_later: "Pick a later slot",
  before_prep_day: "That is before the prep day",
  container_already_in_slot: "Already in that slot",
  container_spoils: "It spoils before then",
  slot_holds_container: "That slot has a container",
  slot_has_intake: "That slot has food logged",
};

type Slot = { day: string; position: number };

export const slotKey = ({ day, position }: Slot) => `${day}:${position}`;

type Placement = { day: string; start: number };
type Offer = Slot & { start: number; ended: boolean };

/** The slots the engine can accept: open, not past, within spoil-by and after the container's own slot. */
export function movableSlots<Option extends Offer>(
  slots: Option[],
  { spoil_by }: Pick<Container, "spoil_by">,
  today: string,
  current?: Placement,
) {
  return slots.filter(
    ({ day, start, ended }) =>
      !ended &&
      day >= today &&
      (spoil_by === null || day <= spoil_by) &&
      (!current ||
        day > current.day ||
        (day === current.day && start > current.start)),
  );
}

export type DiscardStep = "idle" | "asking";

/** The first Discard press only asks; the second writes. Keep backs out. */
export function discardStep(step: DiscardStep, press: "discard" | "keep") {
  if (press === "keep") return { step: "idle" as const, write: false };
  return step === "idle"
    ? { step: "asking" as const, write: false }
    : { step: "idle" as const, write: true };
}

/** One short notice for a refused or failed write. */
export function prepFailureText(error: unknown) {
  return (
    (error instanceof ApiError && error.code && refusalText[error.code]) ||
    "Couldn’t update"
  );
}

export function prepActions(client: QueryClient, person: number) {
  const write = async (path: string, body: object) => {
    try {
      return await api(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
    } finally {
      await Promise.all([
        client.invalidateQueries({ queryKey: weekViewsKey(person) }),
        refreshToday(client, person),
        refreshDays(client, person),
      ]);
    }
  };
  const mutate = (path: string, body: object) =>
    write(path, { mutation_id: clientId(crypto), ...body });
  const onContainer = (
    action: string,
    { id, revision }: Container,
    target: object = {},
  ) =>
    mutate(`/api/prep/containers/${action}`, {
      container_id: id,
      revision,
      ...target,
    });
  return {
    foodBought: (week_start: string, food_id: number, undo: boolean) =>
      write(undo ? "/api/plan/food/bought/undo" : "/api/plan/food/bought", {
        week_start,
        food_id,
      }),
    markBought: (batchId: number) =>
      mutate("/api/plan/batch/bought", { batch_id: batchId }),
    undoBought: (purchaseId: number) =>
      mutate("/api/plan/batch/bought/undo", { purchase_id: purchaseId }),
    async markPrepped(batchId: number) {
      const done = await mutate("/api/plan/batch/prepped", {
        batch_id: batchId,
      });
      return markPreppedResult
        .parse(done)
        .not_consumed.filter(({ reason }) => !unnoticed.has(reason))
        .map(({ position, food_name, reason }) => ({
          position,
          text: `${food_name}, ${stockText[reason] ?? "pantry not updated"}`,
        }));
    },
    freeze: (container: Container) => onContainer("freeze", container),
    discard: (container: Container) => onContainer("discard", container),
    // Only the engine's fields go out; the page's slot choice also carries a label.
    move: (container: Container, { day, position }: Slot) =>
      onContainer("move", container, { day, position }),
  };
}
