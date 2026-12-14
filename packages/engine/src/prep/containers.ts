import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { shiftDay } from "../logging/day.ts";
import { OperationError } from "../operations/registry.ts";
import { selectedTemplate } from "../plan/reader.ts";
import { currentPlanSettings, personToday } from "../plan/weeks.ts";
import { discardOpenContainer } from "../queries/prep/discard-open-container.ts";
import { freezeFridgeContainer } from "../queries/prep/freeze-fridge-container.ts";
import { linkContainer } from "../queries/prep/link-container.ts";
import { listBatchContainers } from "../queries/prep/list-batch-containers.ts";
import { markContainerEaten } from "../queries/prep/mark-container-eaten.ts";
import { selectContainer } from "../queries/prep/select-container.ts";
import { selectContainerByItem } from "../queries/prep/select-container-by-item.ts";
import { selectPrepBatchByFood } from "../queries/prep/select-prep-batch-by-food.ts";
import { unlinkContainerByItem } from "../queries/prep/unlink-container-by-item.ts";
import { selectPlannedItem } from "../queries/select-planned-item.ts";
import { skipPlannedItem } from "../queries/skip-planned-item.ts";

type Container = ReturnType<typeof listBatchContainers>[number];
type FreeContainer = { container: Container; deadItem: number | null };

/** The stored spoil-by once in the fridge; until then the planned prep day plus the keep setting. */
export function effectiveSpoilBy(
  container: Pick<Container, "state" | "spoil_by">,
  prepDay: string,
  keepDays: number,
): string {
  if (container.state === "planned_prep") return shiftDay(prepDay, keepDays);
  if (container.spoil_by === null)
    throw new Error("Container has no spoil-by day");
  return container.spoil_by;
}

/** A link is live while its item is open, attached, not past and still under its day's template. */
function linkIsLive(
  scope: WriteScope,
  person: Person,
  itemId: number,
  today: string,
  instant: Date,
): boolean {
  const database = scopeDatabase(scope);
  const item = selectPlannedItem(database, { user_id: person.id, id: itemId });
  return (
    item !== null &&
    item.state === "planned" &&
    item.template_id !== null &&
    item.day >= today &&
    selectedTemplate(database, person, item.day, instant).template?.id ===
      item.template_id
  );
}

/**
 * Links the batch's best free container to a planned item that now holds the batch's food.
 * Evaluated at read time: a dead link counts as free and its item is skipped when claimed.
 */
export function linkContainerToItem(
  scope: WriteScope,
  person: Person,
  instant: Date,
  request: { foodId: number; itemId: number; day: string },
): void {
  const database = scopeDatabase(scope);
  const batch = selectPrepBatchByFood(database, {
    user_id: person.id,
    food_id: request.foodId,
  });
  if (!batch) throw new Error("Container food has no batch");
  const today = personToday(person, instant);
  const keepDays = currentPlanSettings(database, person.id, today).keep_days;
  const free = listBatchContainers(database, {
    user_id: person.id,
    batch_id: batch.id,
  })
    .filter(
      (container) =>
        container.state === "planned_prep" || container.state === "fridge",
    )
    .flatMap((container): FreeContainer[] => {
      if (container.planned_item_id === null)
        return [{ container, deadItem: null }];
      return linkIsLive(
        scope,
        person,
        container.planned_item_id,
        today,
        instant,
      )
        ? []
        : [{ container, deadItem: container.planned_item_id }];
    })
    .sort(
      (left, right) =>
        Number(left.deadItem !== null) - Number(right.deadItem !== null) ||
        left.container.number - right.container.number,
    );
  if (free.length === 0) throw new OperationError(409, "batch_fully_placed");

  const refusals: string[] = [];
  for (const { container, deadItem } of free) {
    if (container.state === "planned_prep" && request.day < batch.prep_day) {
      refusals.push("before_prep_day");
      continue;
    }
    if (request.day > effectiveSpoilBy(container, batch.prep_day, keepDays)) {
      refusals.push("container_spoils");
      continue;
    }
    if (deadItem !== null)
      skipPlannedItem(
        database,
        { updated_at: instant.toISOString() },
        { user_id: person.id, id: deadItem },
      );
    const linked = linkContainer(
      database,
      { planned_item_id: request.itemId },
      { user_id: person.id, id: container.id },
    );
    if (linked.length !== 1) throw new Error("Container link returned no row");
    return;
  }
  throw new OperationError(409, refusals[0] as string);
}

export function itemContainer(
  scope: WriteScope,
  userId: number,
  itemId: number,
) {
  return selectContainerByItem(scopeDatabase(scope), {
    user_id: userId,
    planned_item_id: itemId,
  });
}

/**
 * Clears an item's container link without touching the item. Only for callers that change
 * the item's food or state in the same transaction; everyone else uses releaseContainer.
 */
export function unlinkItemContainer(
  scope: WriteScope,
  userId: number,
  itemId: number,
): void {
  unlinkContainerByItem(scopeDatabase(scope), {
    user_id: userId,
    planned_item_id: itemId,
  });
}

/** Skips the container's item if it is still planned, then frees the container. */
export function releaseContainer(
  scope: WriteScope,
  userId: number,
  containerId: number,
  now: string,
): void {
  const database = scopeDatabase(scope);
  const [container] = selectContainer(database, {
    user_id: userId,
    id: containerId,
  });
  if (
    !container ||
    container.planned_item_id === null ||
    (container.state !== "planned_prep" && container.state !== "fridge")
  )
    return;
  skipPlannedItem(
    database,
    { updated_at: now },
    { user_id: userId, id: container.planned_item_id },
  );
  unlinkItemContainer(scope, userId, container.planned_item_id);
}

/** The person's own container; another person's id reads as missing. */
export function ownedContainer(
  scope: WriteScope,
  userId: number,
  containerId: number,
) {
  const [container] = selectContainer(scopeDatabase(scope), {
    user_id: userId,
    id: containerId,
  });
  if (!container) throw new OperationError(404, "container_not_found");
  return container;
}

/** Skips the item a container still fills; the caller then clears the link in its own single update. */
function skipLinkedItem(
  scope: WriteScope,
  userId: number,
  container: Pick<Container, "planned_item_id">,
  now: string,
) {
  if (container.planned_item_id === null) return;
  skipPlannedItem(
    scopeDatabase(scope),
    { updated_at: now },
    { user_id: userId, id: container.planned_item_id },
  );
}

/** Fridge to freezer: releases the item and clears spoil-by. Bumps the container revision once. */
export function freezeContainer(
  scope: WriteScope,
  userId: number,
  containerId: number,
  now: string,
): void {
  const container = ownedContainer(scope, userId, containerId);
  if (container.state !== "fridge")
    throw new OperationError(409, "container_not_in_fridge");
  skipLinkedItem(scope, userId, container, now);
  const changed = freezeFridgeContainer(scopeDatabase(scope), {
    user_id: userId,
    id: containerId,
  });
  if (changed.length !== 1) throw new Error("Container freeze returned no row");
}

/** Drops an uncooked, fridge or frozen container and releases its item. Bumps the revision once. */
export function discardContainer(
  scope: WriteScope,
  userId: number,
  containerId: number,
  now: string,
): void {
  const container = ownedContainer(scope, userId, containerId);
  if (
    container.state !== "planned_prep" &&
    container.state !== "fridge" &&
    container.state !== "frozen"
  )
    throw new OperationError(409, "container_not_discardable");
  skipLinkedItem(scope, userId, container, now);
  const changed = discardOpenContainer(scopeDatabase(scope), {
    user_id: userId,
    id: containerId,
  });
  if (changed.length !== 1)
    throw new Error("Container discard returned no row");
}

/** Eating a fridge container keeps its link as history. */
export function markContainerAte(
  scope: WriteScope,
  userId: number,
  containerId: number,
): void {
  const changed = markContainerEaten(scopeDatabase(scope), {
    user_id: userId,
    id: containerId,
  });
  if (changed.length !== 1) throw new Error("Container eat returned no row");
}
