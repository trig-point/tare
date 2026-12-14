import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { type Container, weekViewsKey } from "./week-api.ts";

const markPreppedResult = z.object({
  not_consumed: z.array(
    z.object({ food_name: z.string(), reason: z.string() }),
  ),
});

const refusalText: Record<string, string> = {
  stale_revision: "Changed elsewhere, try again",
  container_not_found: "Container not found",
  batch_not_found: "Batch not found",
  container_not_in_fridge: "Not in the fridge",
  container_not_discardable: "Can’t discard it",
  container_not_movable: "Can’t move it",
  batch_already_prepped: "Already prepped",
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

/** One short notice for a refused or failed write. */
export function prepFailureText(error: unknown) {
  return (
    (error instanceof ApiError && error.code && refusalText[error.code]) ||
    "Couldn’t update"
  );
}

/** Every write carries a fresh mutation id and rereads the week afterward, refused or not. */
export function prepActions(client: QueryClient, person: number) {
  const write = async (path: string, body: object) => {
    try {
      return await api(path, {
        method: "POST",
        body: JSON.stringify({ mutation_id: crypto.randomUUID(), ...body }),
      });
    } finally {
      await client.invalidateQueries({ queryKey: weekViewsKey(person) });
    }
  };
  const onContainer = (
    action: string,
    { id, revision }: Container,
    target: object = {},
  ) =>
    write(`/api/prep/containers/${action}`, {
      container_id: id,
      revision,
      ...target,
    });
  return {
    async markPrepped(batchId: number) {
      const done = await write("/api/plan/batch/prepped", {
        batch_id: batchId,
      });
      return markPreppedResult.parse(done).not_consumed;
    },
    freeze: (container: Container) => onContainer("freeze", container),
    discard: (container: Container) => onContainer("discard", container),
    move: (container: Container, target: { day: string; position: number }) =>
      onContainer("move", container, target),
  };
}
