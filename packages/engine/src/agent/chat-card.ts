import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type { z } from "zod";
import { foldName } from "../../../nutrition/src/identity.ts";
import type { Person } from "../auth/middleware.ts";
import { afterCommit, type WriteScope, writeTransaction } from "../db.ts";
import { safeGrocyText } from "../grocy/config.ts";
import { canonicalInstant, localDay } from "../logging/day.ts";
import { insertIntake } from "../logging/intake.ts";
import { restaurantMealInput, writeMealParts } from "../logging/meal-parts.ts";
import {
  type OperationDependencies,
  OperationError,
  operationStock,
} from "../operations/registry.ts";
import { actOnPlannedItem, eatOrderMeal } from "../orders/eat.ts";
import { updateCard } from "../queries/agent-chat/update-card.ts";
import {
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
import type { SentRow } from "./food-tools.ts";
import { readRows } from "./food-turn.ts";

type CardRow = StoredFoodCard["rows"][number];
type CardEdit = z.output<typeof chatCardEdit>;
type CardConfirm = z.output<typeof chatCardConfirm>;

export function readCard(chat: Chat) {
  return chat.card === null
    ? null
    : storedFoodCard.parse(JSON.parse(chat.card));
}

export function carriedRows(chat: Chat): SentRow[] {
  const card = readCard(chat);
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

function saveCard(db: Database, chat: Chat, card: StoredFoodCard): Chat {
  const saved = {
    card: JSON.stringify(card),
    card_revision: chat.card_revision + 1,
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

export function proposeCard(db: Database, chat: Chat, rows: FoodTurnRow[]) {
  saveCard(db, chat, {
    local_day: chat.local_day,
    dish_key: randomUUID(),
    rows: rows.map((row) => ({ ...row, id: randomUUID(), logged: false })),
  });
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
    const edits = input.rows.map(({ id, eating_out, ...row }) => {
      const before = pending.get(id);
      if (!before || Boolean(row.dish) !== Boolean(before.dish))
        throw new OperationError(409, "card_changed");
      pending.delete(id);
      return { id, eating_out, row };
    });
    const read = readRows(
      deps,
      person,
      edits.map(({ row }) => row),
    );
    const updated = new Map(
      edits.map(({ id, eating_out }, index) => {
        const row = read[index];
        if (!row) throw new Error("Missing card row");
        return [id, { ...row, id, eating_out, logged: false }];
      }),
    );
    const rows = card.rows.flatMap((row) => {
      const keep = row.logged ? row : updated.get(row.id);
      return keep ? [keep] : [];
    });
    return saveCard(database, chat, { ...card, rows });
  });
}

function dishPart(dish: ReadDish) {
  const { ate, of, low, high, origin, published, saved, overwrite } = dish;
  const part = { dish: dish.dish, ate, of };
  if (
    published?.kcal != null ||
    origin === "saved" ||
    (saved && low === null && high === null)
  )
    return part;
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
  const place = dishes[0]?.dish.place;
  if (
    !place ||
    dishes.some(
      ({ id, dish }) =>
        !selected.has(id) ||
        !dish.place ||
        foldName(dish.place) !== foldName(place),
    )
  )
    throw new OperationError(400, "invalid_card_dishes");
  if (
    new Set(dishes.map(({ dish }) => foldName(dish.dish ?? ""))).size !==
    dishes.length
  )
    throw new OperationError(400, "invalid_card_dishes");
  const input = restaurantMealInput.safeParse({
    client_id: card.dish_key,
    eaten_at,
    restaurant: place,
    parts: dishes.map(({ dish }) => dishPart(dish)),
  });
  if (!input.success) throw new OperationError(400, "invalid_card_dishes");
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
    requireIdleChat(database, chat.id);
    const card = requireCard(chat);
    const ids = new Set(input.row_ids);
    const matching = card.rows.filter(({ id }) => ids.has(id));
    if (matching.length !== input.row_ids.length)
      throw new OperationError(409, "card_changed");
    // A replay carries the revision from before its rows were marked.
    if (matching.every(({ logged }) => logged)) return chat;
    requireEditable(chat, input.card_revision);
    const now = clock.now().toISOString();
    const eaten_at =
      input.eaten_at === undefined ? now : canonicalInstant(input.eaten_at);
    if (eaten_at > now) throw new OperationError(400, "invalid_time");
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
    const saved = saveCard(database, chat, { ...card, rows });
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
    return resetHistory(
      database,
      saved,
      now,
      {
        ...saved,
        local_day: dayAt(person, now),
      },
      "always",
    );
  });
}
