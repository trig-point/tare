import { z } from "zod";
import {
  type FoodTurnResult,
  type FoodTurnRow,
  foodRowsResult,
  foodTurnResult,
} from "../../../packages/engine/src/agent/food-contract.ts";
import { foldName } from "../../../packages/nutrition/src/identity.ts";
import {
  type ChatEntry,
  type ChatLine,
  turnEntry,
  turnHistory,
  turnTimeoutMs,
} from "./agent-chat-api.ts";
import { ApiError, api, request } from "./api.ts";
import type { FoodChoice, FoodToLog } from "./food-api.ts";
import {
  type CardDish,
  cardDish,
  dishPart,
  noMatch,
  ownRange,
  postDishes,
  sentDish,
  wholeRange,
} from "./food-chat-dish.ts";
import { clientId } from "./outbox-store.ts";

const path = "/api/food/agent/turn";
const probeBody = z.object({
  status: z.string().optional(),
  error: z.object({ code: z.string() }).optional(),
});

/** An empty POST says whether a model is configured, without calling it. */
export async function probeFoodChat(signal?: AbortSignal) {
  const response = await request(path, { method: "POST", signal });
  const body = probeBody.safeParse(
    await response.json().catch(() => null),
  ).data;
  if (
    body?.status === "no_agent_configured" ||
    body?.status === "agent_key_required"
  )
    return false;
  if (body?.error?.code === "invalid_request") return true;
  throw new ApiError(response.status, body?.error?.code);
}

const probeStorageKey = (person: number) =>
  `tare:food-chat-available:${person}`;

export function foodChatProbeQuery(person: number) {
  return {
    queryKey: ["food_chat_probe", person] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const available = await probeFoodChat(signal);
      rememberFoodChatProbe(person, available);
      return available;
    },
    staleTime: 5 * 60_000,
    retry: 0,
  };
}

export function rememberFoodChatProbe(person: number, available: boolean) {
  try {
    localStorage.setItem(probeStorageKey(person), String(available));
  } catch {
    // Blocked storage loses only the remembered answer.
  }
}

export function savedFoodChatProbe(person: number): boolean | undefined {
  try {
    const saved = localStorage.getItem(probeStorageKey(person));
    return saved === "true" ? true : saved === "false" ? false : undefined;
  } catch {
    return undefined;
  }
}

export type CardRow = {
  /** Also the client id the row is queued under. */
  id: string;
  words: string;
  reference: FoodTurnRow["reference"];
  servings: string;
  food: FoodTurnRow["food"];
  onHand: FoodTurnRow["on_hand"];
  /** A shared restaurant dish, logged by its place and share instead of a food. */
  dish?: CardDish | undefined;
  eatingOut?: boolean | undefined;
  /** A picked food the server has not read yet, so it may be a meal on hand. */
  checking?: boolean | undefined;
  /** This row's meal write is in flight. */
  sending?: boolean | undefined;
  refusal?: string | undefined;
  /** The write may have been saved, so only the same id may be tried again. */
  unsure?: boolean | undefined;
};

export type FoodChatState = {
  entries: ChatLine[];
  draft: string;
  rows: CardRow[];
  turn: boolean;
  confirming: boolean;
  failed: boolean;
  /** The first entry the model still sees. */
  since: number;
  /** The dish write until it is known; a retry sends these exact bytes. */
  dishWrite?: { body: string; unsure: boolean; sending: boolean } | undefined;
};

export function cardRow(row: FoodTurnRow): CardRow {
  return {
    id: clientId(crypto),
    words: row.words,
    reference: row.reference,
    servings: row.servings === null ? "" : String(row.servings),
    food: row.food,
    onHand: row.on_hand,
    ...(row.dish && { dish: cardDish(row.dish) }),
  };
}

/** The row's servings, or null while the field is not a positive number. */
export function rowServings(row: CardRow) {
  const value = Number(row.servings);
  return row.servings.trim() && Number.isFinite(value) && value > 0
    ? value
    : null;
}

const toLog = (rows: CardRow[]) =>
  rows.filter((row) => !row.onHand && !row.dish);
const dishRows = (rows: CardRow[]) => rows.filter((row) => row.dish);

/** A turn replaces the rows and their ids, so an open or unsure write holds it. */
export const mealHeld = ({ rows, dishWrite }: FoodChatState) =>
  dishWrite !== undefined || rows.some((row) => row.sending || row.unsure);

/** Whether the row's Log button can write now. */
export function canLogMeal(row: CardRow, { rows, turn }: FoodChatState) {
  const servings = rowServings(row);
  return (
    !turn &&
    row.onHand?.nutrition === "known" &&
    servings !== null &&
    servings <= 1 &&
    !rows.some(
      (other) => other.sending && other.onHand?.meal_id === row.onHand?.meal_id,
    )
  );
}

export function sameDishTwice(rows: CardRow[]) {
  const names = dishRows(rows).flatMap((row) => {
    const name = foldName(row.dish?.dish ?? "");
    return name ? [`${foldName(row.dish?.place ?? "")}\n${name}`] : [];
  });
  return new Set(names).size < names.length;
}

/** A card with a dish needs a connection; ordinary rows are queued without one. */
export function canConfirm(
  { rows, turn, confirming, dishWrite }: FoodChatState,
  online: boolean,
) {
  const waiting = toLog(rows);
  const dishes = dishRows(rows);
  return (
    !turn &&
    !confirming &&
    !dishWrite &&
    waiting.length + dishes.length > 0 &&
    (dishes.length === 0 || online) &&
    !sameDishTwice(rows) &&
    dishes.every((row) => row.dish && dishPart(row.dish)) &&
    waiting.every(
      (row) => !row.checking && row.food !== null && rowServings(row) !== null,
    )
  );
}

const sentRow = (row: CardRow) => ({
  words: row.words,
  reference: row.reference,
  servings: rowServings(row),
  ...(row.dish && { dish: sentDish(row.dish) }),
});

async function readCardRows(rows: CardRow[]) {
  const body = await api("/api/food/agent/rows", {
    method: "POST",
    signal: AbortSignal.timeout(turnTimeoutMs),
    body: JSON.stringify({ rows: rows.map(sentRow) }),
  });
  return foodRowsResult.parse(body).rows;
}

/** The server's reading of the last row, given the rows that claim meals before it. */
async function readCardRow(rows: CardRow[]) {
  const read = (await readCardRows(rows)).at(-1);
  if (!read) throw new Error("No row");
  return read;
}

const mealBody = z.object({
  meal: z.object({ id: z.number(), revision: z.number() }),
});

/** Acts on the planned item when the row has one, so it does not stay open. */
async function writeMeal(row: CardRow) {
  if (!row.onHand) throw new Error("Not a meal on hand");
  const { meal_id, revision, planned } = row.onHand;
  const share = {
    action: "ate",
    portion: rowServings(row),
    mutation_id: row.id,
  };
  const body = await api(
    planned ? "/api/plan/items/action" : "/api/meals/eat",
    {
      method: "POST",
      signal: AbortSignal.timeout(turnTimeoutMs),
      body: JSON.stringify(
        planned
          ? { ...share, item_id: planned.id, revision: planned.revision }
          : { ...share, meal_id, revision },
      ),
    },
  );
  return mealBody.parse(body).meal;
}

const refusals: Record<string, string> = {
  stale_revision: "Meal changed, ask again",
  meal_out_of_stock: "None left",
  meal_not_due: "Not delivered yet",
  meal_nutrition_pending: "Needs label values",
  meal_nutrition_missing: "Needs label values",
  mutation_conflict: "Already logged",
  meal_part_deleted: "Already logged",
};

export async function sendFoodTurn(
  entries: readonly ChatEntry[],
  rows: readonly CardRow[],
): Promise<FoodTurnResult> {
  const response = await request(path, {
    method: "POST",
    signal: AbortSignal.timeout(turnTimeoutMs),
    body: JSON.stringify({
      messages: turnHistory(entries),
      rows: rows.map(sentRow),
    }),
  });
  const parsed = foodTurnResult.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsed.success) throw new ApiError(response.status);
  return parsed.data;
}

/** Chats with an unconfirmed dish write, by person, so leaving the screen keeps them. */
const held = new Map<number, FoodChat>();

export const foodChatFor = (person: number) =>
  held.get(person) ?? new FoodChat(person);

/** The chat and its card, in memory only. Changes apply at once, so a second tap sees the first. */
export class FoodChat {
  #state: FoodChatState = {
    entries: [],
    draft: "",
    rows: [],
    turn: false,
    confirming: false,
    failed: false,
    since: 0,
  };
  #listeners = new Set<() => void>();
  #lastId = 0;
  /** Counts cleared cards, so a reply for one of them is dropped. */
  #card = 0;
  #person: number;

  constructor(person: number) {
    this.#person = person;
  }

  state = () => this.#state;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #set(patch: Partial<FoodChatState>) {
    this.#state = { ...this.#state, ...patch };
    if (this.#state.dishWrite) held.set(this.#person, this);
    else if (held.get(this.#person) === this) held.delete(this.#person);
    for (const listener of this.#listeners) listener();
  }

  #add(entry: ChatEntry) {
    this.#set({
      entries: [...this.#state.entries, { ...entry, id: ++this.#lastId }],
    });
  }

  setDraft(draft: string) {
    this.#set({ draft });
  }

  async send(text: string, online: boolean) {
    const message = text.trim();
    const { turn, confirming, rows } = this.#state;
    if (!message || !online || turn || confirming || mealHeld(this.#state))
      return;
    this.#add({ role: "user", text: message });
    this.#set({ turn: true, draft: "" });
    const card = this.#card;
    try {
      const result = await sendFoodTurn(
        this.#state.entries.slice(this.#state.since),
        rows,
      );
      if (card !== this.#card) return;
      if (result.status !== "ok" || result.reply.trim())
        this.#add(turnEntry(result));
      if (result.status === "ok" && result.rows.length > 0)
        this.#set({ rows: result.rows.map(cardRow), failed: false });
    } catch {
      if (card === this.#card)
        this.#add({ role: "note", text: "Agent failed. Try again" });
    } finally {
      this.#set({ turn: false });
    }
  }

  edit(id: string, patch: Pick<Partial<CardRow>, "servings" | "eatingOut">) {
    // Another portion would conflict with an entry that may be saved.
    if (this.#row(id)?.unsure) return;
    this.#change(id, { ...patch, refusal: undefined });
  }

  async pick(id: string, food: FoodChoice) {
    if (this.#locked()) return;
    this.#change(id, {
      reference: food.reference,
      checking: true,
      refusal: undefined,
      food: {
        name: food.name,
        brand: food.brand,
        serving: food.serving,
        kcal: food.kcal,
        eating_out_default: food.eating_out_default ?? false,
        can_tag_eating_out: food.can_tag_eating_out ?? false,
      },
      eatingOut: undefined,
    });
    const picked = this.#row(id);
    if (!picked) return;
    try {
      const read = await readCardRow([
        ...this.#state.rows.filter((row) => row.id !== id),
        picked,
      ]);
      this.#patch(id, {
        reference: read.reference,
        food: read.food,
        onHand: read.on_hand,
        checking: false,
      });
    } catch {
      this.#patch(id, {
        reference: null,
        food: null,
        checking: false,
        refusal: "Couldn’t check food",
      });
    }
  }

  /** A new place applies to every dish: one card is one restaurant. */
  async editDish(
    id: string,
    patch: Partial<
      Pick<CardDish, "place" | "dish" | "low" | "high" | "ate" | "of">
    >,
  ) {
    if (this.#locked() || this.#state.dishWrite) return;
    const renamed = patch.place !== undefined || patch.dish !== undefined;
    const ranged = patch.low !== undefined || patch.high !== undefined;
    const changed: string[] = [];
    this.#set({
      failed: false,
      rows: this.#state.rows.map((row) => {
        const { dish } = row;
        if (!dish || (row.id !== id && patch.place === undefined)) return row;
        // Typing one end keeps the other end as shown.
        const start = ranged && !ownRange(dish) ? wholeRange(dish) : {};
        const next = {
          ...dish,
          ...start,
          ...patch,
          typed: dish.typed || ranged,
          ...(ranged && { guess: false }),
          ...(renamed && { read: null }),
        };
        // Any edit also retries a lookup that failed.
        if (next.read === null) changed.push(row.id);
        return { ...row, dish: next, refusal: undefined };
      }),
    });
    await this.#readDishes(changed);
  }

  /** Looks dishes up again; a reply for a place or name since edited is ignored. */
  async #readDishes(ids: string[]) {
    const asked = ids.flatMap((id) => {
      const row = this.#row(id);
      if (!row?.dish) return [];
      const { place, dish } = sentDish(row.dish);
      if (place && dish) return [row];
      this.#patch(id, { dish: { ...row.dish, read: noMatch } });
      return [];
    });
    if (asked.length === 0) return;
    for (const { id } of asked) this.#patch(id, { refusal: undefined });
    const same = (id: string, sent: CardDish) => {
      const dish = this.#row(id)?.dish;
      return dish?.place === sent.place && dish.dish === sent.dish
        ? dish
        : undefined;
    };
    let read: FoodTurnRow[] = [];
    try {
      read = await readCardRows(asked);
    } catch {
      // Every row asked about is marked below.
    }
    for (const [index, { id, dish: sent }] of asked.entries()) {
      const dish = sent && same(id, sent);
      if (!dish) continue;
      const found = read[index]?.dish;
      this.#patch(
        id,
        found
          ? { dish: { ...dish, read: cardDish(found).read } }
          : { refusal: "Couldn’t check dish" },
      );
    }
  }

  /** Tries the unconfirmed dish write again; returns the logged names, or null. */
  async retryDishes(refresh: () => void) {
    const write = this.#state.dishWrite;
    if (!write || write.sending) return null;
    this.#set({ dishWrite: { ...write, sending: true } });
    const names = dishRows(this.#state.rows).map((row) => row.dish?.dish ?? "");
    const result = await postDishes(write.body, this.#person, turnTimeoutMs);
    if (
      result.type === "unknown" ||
      (result.type === "refused" && write.unsure)
    ) {
      this.#set({ dishWrite: { ...write, unsure: true, sending: false } });
      return null;
    }
    if (result.type === "refused") {
      // Nothing was saved, so the next Confirm builds a new write.
      this.#set({ dishWrite: undefined, failed: true });
      return null;
    }
    const note =
      result.type === "settled"
        ? refusals[result.code]
        : result.rangeNotUsed
          ? "Published numbers kept"
          : undefined;
    this.#endDishes(note);
    refresh();
    return result.type === "saved" ? names : null;
  }

  discardDishes(refresh: () => void) {
    if (!this.#state.dishWrite || this.#state.dishWrite.sending) return;
    this.#endDishes();
    refresh();
  }

  #endDishes(note?: string) {
    const rows = this.#state.rows.filter((row) => !row.dish);
    if (rows.length === 0) this.#card++;
    if (note) this.#add({ role: "note", text: note });
    this.#set({
      rows,
      dishWrite: undefined,
      failed: false,
      since: this.#state.entries.length,
    });
  }

  /**
   * Writes one meal on hand. The row stays until the server acknowledges it.
   * Returns the logged name, or null if nothing was.
   */
  async logMeal(id: string, online: boolean) {
    const row = this.#row(id);
    if (!online || !row || row.sending || !canLogMeal(row, this.#state))
      return null;
    this.#patch(id, { sending: true, refusal: undefined });
    let meal: { id: number; revision: number };
    try {
      meal = await writeMeal(row);
    } catch (error) {
      // Only a 4xx says nothing was saved.
      const refused =
        error instanceof ApiError && error.status >= 400 && error.status < 500;
      this.#patch(id, {
        sending: false,
        unsure: !refused,
        refusal: refused
          ? (refusals[error.code ?? ""] ?? "Couldn’t log meal")
          : "Not confirmed. Tap Log again",
      });
      return null;
    }
    this.#drop(id);
    // Other rows of this meal carry the revision and planned item just used.
    this.#set({
      since: this.#state.entries.length,
      rows: this.#state.rows.map((other) =>
        other.onHand?.meal_id === meal.id
          ? {
              ...other,
              onHand: {
                ...other.onHand,
                revision: meal.revision,
                planned:
                  other.onHand.planned?.id === row.onHand?.planned?.id
                    ? null
                    : other.onHand.planned,
              },
            }
          : other,
      ),
    });
    return row.food?.name ?? row.words;
  }

  #row(id: string) {
    return this.#state.rows.find((row) => row.id === id);
  }

  #patch(id: string, patch: Partial<CardRow>) {
    this.#set({
      rows: this.#state.rows.map((row) =>
        row.id === id ? { ...row, ...patch } : row,
      ),
    });
  }

  #change(id: string, patch: Partial<CardRow>) {
    if (this.#locked() || this.#row(id)?.sending) return;
    this.#set({ failed: false });
    this.#patch(id, patch);
  }

  /** A reply replaces the rows, so a change made while waiting for it would be lost. */
  #locked() {
    return this.#state.turn || this.#state.confirming;
  }

  /** True when the row may have been saved, so Today needs reading again. */
  remove(id: string) {
    const row = this.#row(id);
    if (this.#locked() || row?.sending) return false;
    if (row?.dish && this.#state.dishWrite) return false;
    if (!row?.unsure) {
      this.#drop(id);
      return false;
    }
    this.queued(id);
    return true;
  }

  /** Drops a row logged elsewhere and the history that names it, so it is not proposed again. */
  queued(id: string) {
    this.#drop(id);
    this.#set({ since: this.#state.entries.length });
  }

  #drop(id: string) {
    const rows = this.#state.rows.filter((row) => row.id !== id);
    if (rows.length === 0 && this.#state.rows.length > 0) this.#card++;
    this.#set({ rows, failed: false });
  }

  /**
   * Queues the ordinary rows, then writes the dishes together.
   * Returns the logged names, or null if nothing was.
   */
  async confirm(
    log: (items: FoodToLog[]) => Promise<unknown>,
    online: boolean,
    refresh: () => void,
  ) {
    if (!canConfirm(this.#state, online)) return null;
    const waiting = toLog(this.#state.rows);
    const dishes = dishRows(this.#state.rows);
    this.#set({ confirming: true, failed: false });
    const names: string[] = [];
    if (waiting.length > 0) {
      try {
        await log(
          waiting.map((row) => {
            if (!row.food || !row.reference || row.reference.kind === "meal")
              throw new Error("Incomplete row");
            return {
              food: {
                ...row.food,
                reference: { kind: row.reference.kind, id: row.reference.id },
              },
              servings: row.servings,
              checked: row.eatingOut,
              key: row.id,
            };
          }),
        );
      } catch {
        this.#set({ confirming: false, failed: true });
        return null;
      }
      names.push(...waiting.map((row) => row.food?.name ?? row.words));
      // Gone before the dishes are sent, so a dish retry never queues them again.
      this.#set({
        since: this.#state.entries.length,
        rows: this.#state.rows.filter((row) => row.onHand || row.dish),
      });
    }
    this.#card++;
    if (dishes.length > 0) {
      const body = JSON.stringify({
        client_id: clientId(crypto),
        eaten_at: new Date().toISOString(),
        restaurant: dishes[0]?.dish?.place.trim(),
        parts: dishes.map((row) => row.dish && dishPart(row.dish)),
      });
      this.#set({ dishWrite: { body, unsure: false, sending: false } });
      names.push(...((await this.retryDishes(refresh)) ?? []));
    }
    this.#set({ confirming: false });
    return names.length > 0 ? names : null;
  }
}
