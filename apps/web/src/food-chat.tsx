import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Send, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { dishCaps } from "../../../packages/engine/src/agent/food-contract.ts";
import { ContinueButton } from "./agent-chat.tsx";
import { EatingOutSwitch } from "./eating-out.tsx";
import { eatingOutOverride } from "./eating-out-fields.ts";
import type { FoodChoice, FoodMatch, foodMatchesQuery } from "./food-api.ts";
import {
  type CardRow,
  canConfirm,
  canLogMeal,
  type FoodChatState,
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
import { Button, Input } from "./shared/ui/index.ts";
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
  edit: (
    id: string,
    patch: Pick<Partial<CardRow>, "servings" | "eatingOut">,
  ) => void;
  editDish: (
    id: string,
    patch: Partial<
      Pick<CardDish, "place" | "dish" | "low" | "high" | "ate" | "of">
    >,
  ) => void;
  pick: (id: string, food: FoodChoice) => void;
  remove: (id: string) => void;
  confirm: () => void;
  logMeal: (id: string) => void;
  enterManually: (row: CardRow) => void;
};

export function FoodChatView({
  state,
  online,
  formOpen = false,
  allowDirtyConfirm = false,
  cardReadOnly = false,
  sendDisabled = false,
  search,
  loggedRows = [],
  thinking = state.turn,
  waiting = false,
  onQuestions = () => {},
  ...actions
}: {
  state: FoodChatState;
  online: boolean;
  formOpen?: boolean;
  allowDirtyConfirm?: boolean;
  cardReadOnly?: boolean;
  sendDisabled?: boolean;
  search: SavedSearch;
  loggedRows?: CardRow[];
  thinking?: boolean;
  waiting?: boolean;
  onQuestions?: () => void;
} & Actions) {
  const { entries, rows, turn, confirming } = state;
  const placeId = useId();
  const place = rows.find((row) => row.dish)?.dish?.place;
  const first = rows.find((row) => row.dish)?.id ?? "";
  const busy = !online || sendDisabled || turn || confirming || formOpen;
  return (
    <section aria-label="Food chat" className="grid gap-3 py-0">
      {entries.length === 0 && (
        <p
          className={`${hint} ${rows.length === 0 && loggedRows.length === 0 && !turn ? "chat-empty" : ""}`}
        >
          Ask about food or groceries.
        </p>
      )}
      <ul aria-label="Chat" className="m-0 grid list-none gap-2 p-0 text-sm">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className={
              entry.role === "user"
                ? "chat-message chat-message-own"
                : entry.role === "note"
                  ? "text-ink-2"
                  : "chat-message chat-message-answer"
            }
          >
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {entry.text}
            </span>
          </li>
        ))}
      </ul>
      {thinking && <p className={hint}>Thinking...</p>}
      {!thinking && waiting && <p className={hint}>Waiting to send</p>}
      {entries.at(-1)?.limit && (
        <ContinueButton busy={busy} send={actions.send} />
      )}
      {(rows.length > 0 || loggedRows.length > 0) && (
        <div className="chat-food-card grid gap-2 rounded-(--radius) border border-border bg-surface p-4">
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
                disabled={confirming || turn || cardReadOnly}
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
                  locked={confirming || turn || cardReadOnly}
                  {...actions}
                />
              ) : (
                <Row
                  key={row.id}
                  row={row}
                  locked={confirming || turn || cardReadOnly}
                  loggable={
                    !cardReadOnly &&
                    (!formOpen || allowDirtyConfirm) &&
                    canLogMeal(row, state)
                  }
                  online={online}
                  search={search}
                  onQuestions={onQuestions}
                  {...actions}
                />
              ),
            )}
          </ul>
          {sameDishTwice(rows) && <p role="alert">Same dish twice</p>}
          <p className={hint}>Logs as now</p>
          <Button
            type="button"
            size="lg"
            disabled={
              cardReadOnly ||
              (formOpen && !allowDirtyConfirm) ||
              !canConfirm(state, allowDirtyConfirm)
            }
            onClick={actions.confirm}
          >
            Confirm
          </Button>
        </div>
      )}
    </section>
  );
}

export function ChatComposer({
  draft,
  setDraft,
  send,
  busy,
  turn,
  stop,
  stopDisabled,
  attach,
  open,
}: {
  draft: string;
  setDraft: (text: string) => void;
  send: (text: string) => void;
  busy: boolean;
  turn: boolean;
  stop: () => void;
  stopDisabled: boolean;
  attach: (element: HTMLDivElement | null) => void;
  open: boolean;
}) {
  const composing = useRef(false);
  const message = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (open && !window.matchMedia("(pointer: coarse)").matches)
      message.current?.focus();
  }, [open]);
  const submit = () => {
    if (!busy && draft.trim()) send(draft);
  };
  return (
    <form
      className="chat-composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div ref={attach} />
      <textarea
        ref={message}
        aria-label="Message"
        placeholder="Message"
        rows={1}
        value={draft}
        maxLength={4000}
        onChange={(event) => setDraft(event.target.value)}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            !composing.current &&
            event.nativeEvent.keyCode !== 229 &&
            !window.matchMedia("(pointer: coarse)").matches
          ) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {turn ? (
        <button
          type="button"
          className="chat-send"
          aria-label="Stop"
          disabled={stopDisabled}
          onClick={stop}
        >
          <Square size={18} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="submit"
          className="chat-send"
          aria-label="Send"
          disabled={busy || !draft.trim()}
        >
          <Send size={18} aria-hidden="true" />
        </button>
      )}
    </form>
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
  onQuestions,
}: {
  row: CardRow;
  locked: boolean;
  loggable: boolean;
  online: boolean;
  search: SavedSearch;
  onQuestions: () => void;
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
              disabled={locked}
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
          {food.can_tag_eating_out && (
            <EatingOutSwitch
              checked={
                eatingOutOverride(food, row.eatingOut) ??
                food.eating_out_default
              }
              eligible={food.can_tag_eating_out}
              disabled={locked}
              onChange={(eatingOut) => edit(row.id, { eatingOut })}
            />
          )}
        </>
      )}
      {row.onHand && row.onHand.nutrition !== "known" && (
        <p className={`${hint} m-0`}>
          Needs label values:{" "}
          <Link to="/questions" onClick={onQuestions}>
            Questions
          </Link>
        </p>
      )}
      {row.onHand && servings !== null && servings > 1 && (
        <p className={`${hint} m-0`}>One row per meal</p>
      )}
      {row.onHand?.nutrition === "known" && (
        <Button
          type="button"
          className="justify-self-start"
          aria-label={`Log ${food?.name ?? row.words}`}
          disabled={!loggable}
          onClick={() => logMeal(row.id)}
        >
          Log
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
  const shared = !dish.ate || Number(dish.ate) !== Number(dish.of);
  const rangeLabel = shared ? "Whole dish" : "What you had";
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
          {rangeLabel}: {displayNumber(fixed)} kcal (published)
        </p>
      ) : (
        <fieldset className="m-0 grid gap-1 border-0 p-0">
          <legend className="p-0 text-sm font-medium">
            {published
              ? "No published calories. Logs as unknown."
              : dish.guess && ownRange(dish)
                ? `${rangeLabel} (guess)`
                : rangeLabel}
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
      {shared && share && (
        <p className="numeric m-0 text-sm">Your share: {share}</p>
      )}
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
