import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type { z } from "zod";
import { foldName } from "../../../nutrition/src/identity.ts";
import type { Person } from "../auth/middleware.ts";
import { afterCommit, type WriteScope, writeTransaction } from "../db.ts";
import { safeGrocyText } from "../grocy/config.ts";
import { canonicalInstant, localDay } from "../logging/day.ts";
import { eatingOutValue } from "../logging/eating-out.ts";
import { insertIntake } from "../logging/intake.ts";
import { restaurantMealInput, writeMealParts } from "../logging/meal-parts.ts";
import {
  type OperationDependencies,
  OperationError,
  operationStock,
} from "../operations/registry.ts";
import { actOnPlannedItem, eatOrderMeal } from "../orders/eat.ts";
import { updateCard } from "../queries/agent-chat/update-card.ts";
import { selectIntakeByClient } from "../queries/select-intake-by-client.ts";
import {
  archivedRowLimit,
  type chatCardConfirm,
  type chatCardEdit,
  type StoredFoodCard,
  storedFoodCard,
} from "./chat-contract.ts";
import {
  type Chat,
  currentChat,
  requireIdleChat,
  resetHistory,
} from "./chat-store.ts";
import type { FoodTurnRow, ReadDish } from "./food-contract.ts";
import { noClaims, readRow, type SentRow } from "./food-tools.ts";

type CardRow = StoredFoodCard["rows"][number];
type CardEdit = z.output<typeof chatCardEdit>;
type CardConfirm = z.output<typeof chatCardConfirm>;

export function readCard(chat: Chat) {
  return chat.card === null
    ? null
    : storedFoodCard.parse(JSON.parse(chat.card));
}

export function cardWithIntakes(db: Database, chat: Chat) {
  const card = readCard(chat);
  return (
    card && {
      ...card,
      rows: card.rows.map((row) => ({
        ...row,
        logged:
          row.logged ||
          !!selectIntakeByClient(db, {
            user_id: chat.user_id,
            client_id: row.id,
          }),
      })),
    }
  );
}

export function carriedRows(db: Database, chat: Chat): SentRow[] {
  const card = cardWithIntakes(db, chat);
  if (card?.local_day !== chat.local_day) return [];
  return card.rows.flatMap(({ logged, words, reference, servings, dish }) => {
    if (logged) return [];
    const row = { words, reference, servings };
    if (!dish) return [row];
    const { place, dish: name, low, high, ate, of, origin } = dish;
    return [
      {
        ...row,
        dish: {
          place,
          dish: name,
          ate,
          of,
          low: origin === "saved" ? null : low,
          high: origin === "saved" ? null : high,
          guess: origin === "guess",
        },
      },
    ];
  });
}

function saveCard(
  db: Database,
  chat: Chat,
  card: StoredFoodCard,
  card_revision: number,
): Chat {
  const saved = {
    card: JSON.stringify(card),
    card_revision,
  };
  if (
    updateCard(db, saved, {
      id: chat.id,
      previous_revision: chat.card_revision,
    }).changes !== 1
  )
    throw new OperationError(409, "card_changed");
  return { ...chat, ...saved };
}

export function acknowledgeIntakes(db: Database, chat: Chat, now: string) {
  const before = readCard(chat);
  const after = cardWithIntakes(db, chat);
  if (
    !before ||
    !after ||
    !after.rows.some((row, index) => row.logged && !before.rows[index]?.logged)
  )
    return chat;
  return resetHistory(db, saveCard(db, chat, after, chat.card_revision), now);
}

const referenceKey = ({ reference }: FoodTurnRow) =>
  reference && `${reference.kind}:${reference.id}`;

function restoreEatingOut(previous: CardRow[], proposed: FoodTurnRow[]) {
  const unmatched = new Set(
    previous.filter((row) => !row.logged && row.reference),
  );
  const matches = proposed.map((row) => {
    const match = [...unmatched].find(
      (before) =>
        referenceKey(row) === referenceKey(before) &&
        foldName(row.words) === foldName(before.words),
    );
    if (match) unmatched.delete(match);
    return match;
  });
  const missingCounts = new Map<string, number>();
  for (const [index, row] of proposed.entries()) {
    const key = referenceKey(row);
    if (key !== null && !matches[index])
      missingCounts.set(key, (missingCounts.get(key) ?? 0) + 1);
  }
  return proposed.map((row, index) => {
    const key = referenceKey(row);
    const candidates = [...unmatched].filter(
      (before) => referenceKey(before) === key,
    );
    const only =
      key !== null && missingCounts.get(key) === 1 && candidates.length === 1
        ? candidates[0]
        : undefined;
    return {
      ...row,
      id: randomUUID(),
      logged: false,
      eating_out: (matches[index] ?? only)?.eating_out,
    };
  });
}

export function proposeCard(db: Database, chat: Chat, rows: FoodTurnRow[]) {
  const previous = readCard(chat);
  saveCard(
    db,
    chat,
    {
      local_day: chat.local_day,
      dish_key: randomUUID(),
      rows: restoreEatingOut(
        previous?.local_day === chat.local_day ? previous.rows : [],
        rows,
      ),
      archived_logged_ids: [
        ...(previous?.archived_logged_ids ?? []),
        ...(previous?.rows.flatMap(({ id, logged }) => (logged ? [id] : [])) ??
          []),
      ].slice(-archivedRowLimit),
    },
    chat.card_revision + 1,
  );
}

const dayAt = (person: Person, instant: string) =>
  localDay(instant, person.timezone, person.day_start_hour);

function requireCard(chat: Chat) {
  const card = readCard(chat);
  if (!card) throw new OperationError(409, "card_changed");
  return card;
}

function requireEditable(chat: Chat, revision: number) {
  if (chat.card_revision !== revision)
    throw new OperationError(409, "card_changed");
}

export function editCard(
  deps: OperationDependencies,
  person: Person,
  input: CardEdit,
) {
  const { database, clock } = deps;
  return writeTransaction(database, () => {
    const chat = currentChat(database, person.id, input.chat_id);
    const card = requireCard(chat);
    requireEditable(chat, input.card_revision);
    if (card.local_day !== dayAt(person, clock.now().toISOString()))
      throw new OperationError(409, "card_expired");
    const pending = new Map(
      card.rows.filter((row) => !row.logged).map((row) => [row.id, row]),
    );
    const remove = new Set(input.remove_row_ids);
    for (const id of input.remove_row_ids ?? []) {
      if (!pending.delete(id)) throw new OperationError(409, "card_changed");
    }
    const edits = new Map(
      input.rows.map(({ id, ...row }) => {
        const before = pending.get(id);
        if (!before || Boolean(row.dish) !== Boolean(before.dish))
          throw new OperationError(409, "card_changed");
        pending.delete(id);
        return [id, row];
      }),
    );
    const claims = noClaims();
    for (const { on_hand } of pending.values()) {
      if (!on_hand) continue;
      claims.units.set(
        on_hand.meal_id,
        (claims.units.get(on_hand.meal_id) ?? 0) + 1,
      );
      if (on_hand.planned) claims.items.add(on_hand.planned.id);
    }
    const rows = card.rows.flatMap((before) => {
      if (remove.has(before.id)) return [];
      const edit = edits.get(before.id);
      if (!edit) return [before];
      const { eating_out, ...sent } = edit;
      const row = readRow(deps, person, sent, claims);
      const sameReference = referenceKey(before) === referenceKey(row);
      const on_hand = row.on_hand ?? (sameReference ? before.on_hand : null);
      if (row.servings !== null && row.servings > 1 && on_hand)
        throw new OperationError(400, "card_meal_servings_exceeded");
      eatingOutValue(
        eating_out ?? undefined,
        false,
        !on_hand && row.food?.can_tag_eating_out === true,
      );
      return [
        {
          ...row,
          on_hand,
          id: before.id,
          logged: false,
          eating_out:
            eating_out === undefined
              ? sameReference
                ? before.eating_out
                : undefined
              : (eating_out ?? undefined),
        },
      ];
    });
    return saveCard(database, chat, { ...card, rows }, chat.card_revision + 1);
  });
}

function dishPart(dish: ReadDish) {
  const { ate, of, low, high, origin, published, saved, overwrite } = dish;
  if (!dish.dish || ate === null || of === null)
    throw new OperationError(400, "card_row_incomplete");
  const part = { dish: dish.dish, ate, of };
  if (
    published?.kcal != null ||
    origin === "saved" ||
    (saved && low === null && high === null)
  )
    return part;
  if (low === null || high === null)
    throw new OperationError(400, "card_row_incomplete");
  return {
    ...part,
    kcal_low: low,
    kcal_high: high,
    source: origin === "guess" ? "Guess from food chat" : "Typed by the person",
    ...Object.fromEntries(
      Object.entries(overwrite ?? {}).filter(([, value]) => value !== null),
    ),
  };
}

function logDishes(
  scope: WriteScope,
  person: Person,
  card: StoredFoodCard,
  selected: Set<string>,
  eaten_at: string,
  clock: OperationDependencies["clock"],
) {
  const dishes = card.rows.flatMap(({ id, dish, logged }) =>
    dish && !logged ? [{ id, dish }] : [],
  );
  if (!dishes.some(({ id }) => selected.has(id))) return;
  if (dishes.some(({ dish }) => !dish.place))
    throw new OperationError(400, "card_row_incomplete");
  const place = dishes[0]?.dish.place;
  if (
    !place ||
    dishes.some(
      ({ dish }) => !dish.place || foldName(dish.place) !== foldName(place),
    )
  )
    throw new OperationError(400, "invalid_card_dishes");
  const parts = dishes.map(({ dish }) => dishPart(dish));
  if (new Set(parts.map(({ dish }) => foldName(dish))).size !== parts.length)
    throw new OperationError(400, "invalid_card_dishes");
  if (dishes.some(({ id }) => !selected.has(id)))
    throw new OperationError(400, "card_dishes_together");
  const input = restaurantMealInput.safeParse({
    client_id: card.dish_key,
    eaten_at,
    restaurant: place,
    parts,
  });
  if (!input.success) throw new OperationError(400, "card_row_incomplete");
  writeMealParts(scope, person, input.data, clock);
}

function logRow(
  scope: WriteScope,
  deps: OperationDependencies,
  person: Person,
  row: CardRow,
  eaten_at: string,
) {
  const { id, reference, on_hand, servings, eating_out } = row;
  if (servings === null) throw new OperationError(400, "card_row_incomplete");
  if (on_hand) {
    if (on_hand.nutrition !== "known" || servings > 1)
      throw new OperationError(400, "card_row_incomplete");
    const action = {
      action: "ate" as const,
      portion: servings,
      mutation_id: id,
    };
    const { planned } = on_hand;
    const result = planned
      ? actOnPlannedItem(
          scope,
          person,
          { ...action, item_id: planned.id, revision: planned.revision },
          eaten_at,
          operationStock(deps),
        )
      : eatOrderMeal(
          scope,
          person,
          { ...action, meal_id: on_hand.meal_id, revision: on_hand.revision },
          eaten_at,
        );
    if (!result.meal || !result.entry)
      throw new Error("Missing card meal receipt");
    return result.meal;
  }
  if (!reference || reference.kind === "meal")
    throw new OperationError(400, "card_row_incomplete");
  insertIntake(
    scope,
    person,
    {
      reference: { kind: reference.kind, id: reference.id },
      servings,
      eaten_at,
      ...(eating_out === undefined ? {} : { eating_out }),
      client_id: id,
      claim: {},
    },
    deps.clock,
    operationStock(deps),
  );
  return null;
}

export function confirmCard(
  deps: OperationDependencies,
  person: Person,
  input: CardConfirm,
) {
  const { database, clock } = deps;
  return writeTransaction(database, (scope) => {
    const chat = currentChat(database, person.id, input.chat_id);
    const card = requireCard(chat);
    const ids = new Set(input.row_ids);
    if (ids.size !== input.row_ids.length)
      throw new OperationError(409, "card_changed");
    const loggedIds = new Set([
      ...card.archived_logged_ids,
      ...card.rows.flatMap(({ id, logged }) => (logged ? [id] : [])),
    ]);
    if (input.row_ids.every((id) => loggedIds.has(id))) return chat;
    const matching = card.rows.filter(({ id }) => ids.has(id));
    if (matching.length !== input.row_ids.length)
      throw new OperationError(409, "card_changed");
    requireEditable(chat, input.card_revision);
    requireIdleChat(database, chat.id);
    const now = clock.now().toISOString();
    const tap =
      input.eaten_at === undefined ? now : canonicalInstant(input.eaten_at);
    const eaten_at = tap > now ? now : tap;
    if (dayAt(person, eaten_at) !== card.local_day)
      throw new OperationError(409, "card_expired");
    const rows = [...card.rows];
    const selected = new Set(
      matching.filter(({ logged }) => !logged).map(({ id }) => id),
    );
    logDishes(scope, person, card, selected, eaten_at, clock);
    for (const [index, row] of rows.entries()) {
      if (!selected.has(row.id)) continue;
      const meal = row.dish ? null : logRow(scope, deps, person, row, eaten_at);
      rows[index] = { ...row, logged: true };
      if (meal) {
        for (const [otherIndex, other] of rows.entries()) {
          const onHand = other.on_hand;
          if (other.logged || onHand?.meal_id !== meal.id) continue;
          rows[otherIndex] = {
            ...other,
            on_hand: {
              ...onHand,
              revision: meal.revision,
              planned:
                onHand.planned?.id === row.on_hand?.planned?.id
                  ? null
                  : onHand.planned,
            },
          };
        }
      }
    }
    const saved = saveCard(
      database,
      chat,
      { ...card, rows },
      chat.card_revision,
    );
    afterCommit(
      scope,
      () => deps.homeAssistant?.refreshAll(),
      () => {
        const message = safeGrocyText(
          "home_assistant_refresh_failed",
          deps.config.grocy?.apiKey,
        );
        if (message) console.error(message);
      },
    );
    return resetHistory(database, saved, now);
  });
}
