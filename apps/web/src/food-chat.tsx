import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState, useSyncExternalStore } from "react";
import { dishCaps } from "../../../packages/engine/src/agent/food-contract.ts";
import { ContinueButton } from "./agent-chat.tsx";
import { EatingOutSwitch } from "./eating-out.tsx";
import { eatingOutOverride } from "./eating-out-fields.ts";
import type { FoodChoice, FoodMatch, foodMatchesQuery } from "./food-api.ts";
import {
  type CardRow,
  canConfirm,
  canLogMeal,
  type FoodChat,
  type FoodChatState,
  mealHeld,
  rowServings,
  sameDishTwice,
} from "./food-chat-api.ts";
import {
  type CardDish,
  fixedKcal,
  ownRange,
  savedOnly,
  shareText,
  shownRange,
} from "./food-chat-dish.ts";
import { Button, Input, Textarea } from "./shared/ui/index.ts";
import { displayNumber } from "./today-api.ts";

const hint = "text-sm text-ink-2";

/** The Search tab's saved search, handed in by the screen that owns it. */
export type SavedSearch = {
  query: (
    term: string,
  ) => ReturnType<typeof foodMatchesQuery> & { enabled: boolean };
  choices: (found: FoodMatch[], term: string) => FoodChoice[];
};

type Actions = {
  setDraft: (draft: string) => void;
  send: (text: string) => void;
  edit: FoodChat["edit"];
  editDish: FoodChat["editDish"];
  retry: () => void;
  discard: () => void;
  pick: (id: string, food: FoodChoice) => void;
  remove: (id: string) => void;
  confirm: () => void;
  logMeal: (id: string) => void;
  enterManually: (row: CardRow) => void;
};

export function FoodChatPanel({
  chat,
  online,
  formOpen,
  search,
  log,
  logged,
  mealLogged,
  mealUnsure,
  enterManually,
}: {
  chat: FoodChat;
  online: boolean;
  /** The manual form is open for a row, so a reply could bring that row back. */
  formOpen: boolean;
  search: SavedSearch;
  log: Parameters<FoodChat["confirm"]>[0];
  logged: (names: string[]) => void;
  mealLogged: (name: string) => void;
  /** A row that may have been saved was removed. */
  mealUnsure: () => void;
  enterManually: (row: CardRow) => void;
}) {
  const state = useSyncExternalStore(chat.subscribe, chat.state, chat.state);
  return (
    <FoodChatView
      state={state}
      online={online}
      formOpen={formOpen}
      search={search}
      setDraft={(draft) => chat.setDraft(draft)}
      send={(text) => {
        if (!formOpen) void chat.send(text, online);
      }}
      edit={(id, patch) => chat.edit(id, patch)}
      pick={(id, food) => chat.pick(id, food)}
      remove={(id) => {
        if (chat.remove(id)) mealUnsure();
      }}
      editDish={(id, patch) => chat.editDish(id, patch)}
      retry={async () => {
        const names = await chat.retryDishes(mealUnsure);
        if (names) logged(names);
      }}
      discard={() => chat.discardDishes(mealUnsure)}
      confirm={async () => {
        const names = await chat.confirm(log, online, mealUnsure);
        if (names) logged(names);
      }}
      logMeal={async (id) => {
        const name = await chat.logMeal(id, online);
        if (name !== null) mealLogged(name);
      }}
      enterManually={enterManually}
    />
  );
}

export function FoodChatView({
  state,
  online,
  formOpen = false,
  search,
  loggedRows = [],
  ...actions
}: {
  state: FoodChatState;
  online: boolean;
  formOpen?: boolean;
  search: SavedSearch;
  loggedRows?: CardRow[];
} & Actions) {
  const { entries, draft, rows, turn, confirming, failed, since } = state;
  const { dishWrite } = state;
  const placeId = useId();
  const place = rows.find((row) => row.dish)?.dish?.place;
  const first = rows.find((row) => row.dish)?.id ?? "";
  const busy = !online || turn || confirming || formOpen || mealHeld(state);
  return (
    <section aria-label="Food chat" className="grid gap-3 py-0">
      <ul aria-label="Chat" className="m-0 grid list-none gap-2 p-0 text-sm">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className={
              entry.role === "user"
                ? "justify-self-end rounded-(--radius) bg-bg-sunk px-3 py-2"
                : entry.role === "note"
                  ? "text-ink-2"
                  : "px-1"
            }
          >
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {entry.text}
            </span>
          </li>
        ))}
      </ul>
      {entries.slice(since).at(-1)?.limit && (
        <ContinueButton busy={busy} send={actions.send} />
      )}
      {(rows.length > 0 || loggedRows.length > 0) && (
        <div className="grid gap-2 rounded-(--radius) border border-border bg-surface p-4">
          {place !== undefined && (
            <label
              htmlFor={placeId}
              className="grid gap-1.5 text-sm font-medium"
            >
              Place
              <Input
                id={placeId}
                value={place}
                maxLength={dishCaps.text}
                disabled={confirming || turn || dishWrite !== undefined}
                onChange={(event) =>
                  actions.editDish(first, { place: event.target.value })
                }
              />
            </label>
          )}
          <ul aria-label="Foods to log" className="m-0 grid list-none p-0">
            {loggedRows.map((row) => (
              <li key={row.id} className="border-b border-border py-3">
                {row.dish?.dish || row.food?.name || row.words} · Logged
              </li>
            ))}
            {rows.map((row) =>
              row.dish ? (
                <DishRow
                  key={row.id}
                  row={row}
                  dish={row.dish}
                  locked={confirming || turn || dishWrite !== undefined}
                  {...actions}
                />
              ) : (
                <Row
                  key={row.id}
                  row={row}
                  locked={confirming || turn || row.sending === true}
                  loggable={canLogMeal(row, state)}
                  online={online}
                  search={search}
                  {...actions}
                />
              ),
            )}
          </ul>
          {sameDishTwice(rows) && <p role="alert">Same dish twice</p>}
          <p className={hint}>Logs as now</p>
          {dishWrite?.unsure ? (
            <div className="grid gap-2">
              <p role="alert">Not confirmed</p>
              <Button
                type="button"
                size="lg"
                disabled={!online || dishWrite.sending}
                onClick={actions.retry}
              >
                {dishWrite.sending ? "Logging..." : "Try again"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={dishWrite.sending}
                onClick={actions.discard}
              >
                Discard dishes
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="lg"
              disabled={formOpen || !canConfirm(state, online)}
              onClick={actions.confirm}
            >
              Confirm
            </Button>
          )}
          {failed && <p role="alert">Couldn’t log food</p>}
        </div>
      )}
      {!online && <p className={hint}>Needs a connection</p>}
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          actions.send(draft);
        }}
      >
        <Textarea
          aria-label="What you ate"
          placeholder="What did you eat?"
          value={draft}
          maxLength={4000}
          onChange={(event) => actions.setDraft(event.target.value)}
        />
        <Button
          type="submit"
          className="justify-self-start"
          disabled={busy || !draft.trim()}
        >
          {turn ? "Sending..." : "Send"}
        </Button>
      </form>
    </section>
  );
}

function Row({
  row,
  locked,
  loggable,
  online,
  search,
  edit,
  pick,
  remove,
  logMeal,
  enterManually,
}: {
  row: CardRow;
  locked: boolean;
  loggable: boolean;
  online: boolean;
  search: SavedSearch;
} & Pick<Actions, "edit" | "pick" | "remove" | "logMeal" | "enterManually">) {
  const id = useId();
  const { food } = row;
  const servings = rowServings(row);
  return (
    <li className="grid gap-2 border-b border-border py-3 first:pt-0 last:border-b-0">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className={`${hint} m-0`}>{row.words}</p>
        {food && (
          <>
            <strong className="block font-medium">{food.name}</strong>
            <p className={`${hint} m-0 mt-1`}>
              {[food.brand, food.serving].filter(Boolean).join(" / ")}
            </p>
          </>
        )}
        {row.onHand && <p className={`${hint} m-0 mt-1`}>On hand</p>}
      </div>
      {food && (
        <>
          <div className="flex items-center gap-2">
            <label htmlFor={id} className={hint}>
              Servings
            </label>
            <Input
              id={id}
              type="number"
              min="0.01"
              max={row.onHand ? 1 : undefined}
              step="any"
              inputMode="decimal"
              className="numeric w-20 text-center"
              disabled={locked || row.unsure}
              value={row.servings}
              onChange={(event) =>
                edit(row.id, { servings: event.target.value })
              }
            />
            <span className={`${hint} numeric ml-auto`}>
              {food.kcal === null
                ? "Unknown kcal"
                : servings !== null &&
                  `${displayNumber(food.kcal * servings)} kcal`}
            </span>
          </div>
          <EatingOutSwitch
            checked={
              eatingOutOverride(food, row.eatingOut) ?? food.eating_out_default
            }
            eligible={food.can_tag_eating_out}
            disabled={locked || row.unsure}
            onChange={(eatingOut) => edit(row.id, { eatingOut })}
          />
        </>
      )}
      {row.onHand && row.onHand.nutrition !== "known" && (
        <p className={`${hint} m-0`}>
          Needs label values: <Link to="/questions">Questions</Link>
        </p>
      )}
      {row.onHand && servings !== null && servings > 1 && (
        <p className={`${hint} m-0`}>One row per meal</p>
      )}
      {row.refusal && <p role="alert">{row.refusal}</p>}
      {row.onHand?.nutrition === "known" && (
        <Button
          type="button"
          className="justify-self-start"
          aria-label={`Log ${food?.name ?? row.words}`}
          disabled={!loggable}
          onClick={() => logMeal(row.id)}
        >
          {row.sending ? "Logging..." : "Log"}
        </Button>
      )}
      {!food && !row.onHand && (
        <PickFood
          online={online}
          search={search}
          disabled={locked}
          pick={(choice) => pick(row.id, choice)}
          enterManually={() => enterManually(row)}
        />
      )}
      <Button
        type="button"
        variant="ghost"
        className="-mx-2 justify-self-start px-2"
        aria-label={`Remove ${food?.name ?? row.words}`}
        disabled={locked}
        onClick={() => remove(row.id)}
      >
        Remove
      </Button>
    </li>
  );
}

function DishRow({
  row,
  dish,
  locked,
  editDish,
  remove,
}: {
  row: CardRow;
  dish: CardDish;
  locked: boolean;
} & Pick<Actions, "editDish" | "remove">) {
  const id = useId();
  const published = dish.read?.published;
  const fixed = fixedKcal(dish);
  const range = shownRange(dish);
  const share = shareText(dish);
  const name = dish.dish || row.words;
  const amount = (
    field: "low" | "high" | "ate" | "of",
    label: string,
    value: string,
  ) => (
    <label htmlFor={`${id}-${field}`} className="grid gap-1 text-sm text-ink-2">
      {label}
      <Input
        id={`${id}-${field}`}
        type="number"
        min="0"
        step={field === "low" || field === "high" ? "1" : "any"}
        inputMode="decimal"
        className="numeric text-ink"
        aria-label={`${label} for ${name}`}
        disabled={
          locked || (savedOnly(dish) && (field === "low" || field === "high"))
        }
        value={value}
        onChange={(event) => editDish(row.id, { [field]: event.target.value })}
      />
    </label>
  );
  return (
    <li className="grid gap-2 border-b border-border py-3 first:pt-0 last:border-b-0">
      <p className={`${hint} m-0 [overflow-wrap:anywhere]`}>{row.words}</p>
      <label htmlFor={`${id}-dish`} className="grid gap-1 text-sm text-ink-2">
        Dish
        <Input
          id={`${id}-dish`}
          className="text-ink"
          maxLength={dishCaps.text}
          disabled={locked}
          value={dish.dish}
          onChange={(event) => editDish(row.id, { dish: event.target.value })}
        />
      </label>
      {fixed !== null ? (
        <p className="numeric m-0 text-sm">
          Whole dish: {displayNumber(fixed)} kcal (published)
        </p>
      ) : (
        <fieldset className="m-0 grid gap-1 border-0 p-0">
          <legend className="p-0 text-sm font-medium">
            {published
              ? "No published calories. Logs as unknown."
              : dish.guess && ownRange(dish)
                ? "Whole dish (guess)"
                : "Whole dish"}
          </legend>
          <div className="grid grid-cols-2 gap-2">
            {amount("low", "Low kcal", range.low)}
            {amount("high", "High kcal", range.high)}
          </div>
        </fieldset>
      )}
      {ownRange(dish) && dish.read?.overwrite && (
        <p className={`${hint} m-0`}>Replaces your saved range</p>
      )}
      <div className="grid grid-cols-2 gap-2">
        {amount("ate", "You had", dish.ate)}
        {amount("of", "Out of", dish.of)}
      </div>
      {share && <p className="numeric m-0 text-sm">Your share: {share}</p>}
      {row.refusal && <p role="alert">{row.refusal}</p>}
      <Button
        type="button"
        variant="ghost"
        className="-mx-2 justify-self-start px-2"
        aria-label={`Remove ${name}`}
        disabled={locked}
        onClick={() => remove(row.id)}
      >
        Remove
      </Button>
    </li>
  );
}

function PickFood({
  online,
  search,
  disabled,
  pick,
  enterManually,
}: {
  online: boolean;
  search: SavedSearch;
  disabled: boolean;
  pick: (food: FoodChoice) => void;
  enterManually: () => void;
}) {
  const [name, setName] = useState("");
  const term = name.trim();
  const found = useQuery(search.query(term));
  const foods = term ? search.choices(found.data ?? [], term) : [];
  return (
    <div className="grid gap-2">
      <Input
        type="search"
        aria-label="Search saved foods"
        placeholder="Search by name"
        maxLength={200}
        value={name}
        disabled={disabled}
        onChange={(event) => setName(event.target.value)}
      />
      {term && !online && (
        <p className={hint}>Saved search unavailable offline</p>
      )}
      {found.isError && <p role="alert">Couldn’t search foods</p>}
      {found.isSuccess && foods.length === 0 && (
        <p className={hint}>No saved foods found</p>
      )}
      {foods.map((food) => (
        <Button
          key={`${food.reference.kind}-${food.reference.id}`}
          type="button"
          variant="secondary"
          className="h-auto whitespace-normal [overflow-wrap:anywhere]"
          disabled={disabled}
          onClick={() => pick(food)}
        >
          {[food.name, food.brand, food.serving].filter(Boolean).join(" / ")}
        </Button>
      ))}
      <Button
        type="button"
        variant="link"
        className="justify-self-start px-0"
        disabled={disabled}
        onClick={enterManually}
      >
        Enter manually
      </Button>
    </div>
  );
}
