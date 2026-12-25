import {
  type QueryClient,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { ApiError } from "./api.ts";
import {
  ChangedElsewhere,
  type PayerCards,
  type PayerChange,
  payerCardsKey,
  payerCardsQuery,
  payersKey,
  type SavedPayer,
  savePayer,
} from "./day-delivery-api.ts";
import { dollarsText, questionsKey, typedCents } from "./questions-api.ts";
import {
  failure,
  heading,
  hint,
  press,
  quietDanger,
  row,
} from "./settings-shared.ts";
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "./shared/ui/index.ts";

const week = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
const channels = ["lunch", "groceries"];
const places = { home: "Home", work: "Work" };
const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const clockText = (time: string) => {
  const [hour = 0, minute = ""] = time.split(":");
  const value = Number(hour);
  return `${value % 12 || 12}:${minute} ${value < 12 ? "AM" : "PM"}`;
};

export function payerSummary(payer: SavedPayer) {
  const days =
    payer.weekdays.length === week.length
      ? "Every day"
      : week
          .filter((day) => payer.weekdays.includes(day))
          .map((day) => title(day.slice(0, 3)))
          .join(", ");
  return [
    `${places[payer.delivery]} · ${title(payer.channels.join(" and "))}`,
    `${days} · ${payer.windows
      .map(({ start, end }) => `${clockText(start)} to ${clockText(end)}`)
      .join(", ")}`,
    payer.daily_cents === null
      ? "No limit"
      : `$${dollarsText(payer.daily_cents)} a day`,
  ];
}

export interface PayerDraft {
  name: string;
  delivery: SavedPayer["delivery"];
  channels: string[];
  weekdays: string[];
  windows: SavedPayer["windows"];
  limit: string;
  /** The card picked in this form; unset shows the stored choice. */
  card?: string | null;
}

export const draftOf = (payer?: SavedPayer): PayerDraft => ({
  name: payer?.name ?? "",
  delivery: payer?.delivery ?? "home",
  channels: payer?.channels ?? channels,
  weekdays: payer?.weekdays ?? week,
  windows: payer?.windows ?? [{ start: "09:00", end: "21:00" }],
  limit: payer?.daily_cents == null ? "" : dollarsText(payer.daily_cents),
});

/** Why a draft cannot be saved yet, or null. Range checks stay with the engine. */
export function draftProblem(draft: PayerDraft) {
  // Only a new way to pay can lack one: a saved name cannot be edited.
  if (!draft.name.trim()) return "Enter a name";
  if (draft.channels.length === 0) return "Pick lunch, groceries or both";
  if (draft.weekdays.length === 0) return refusals.weekdays_required;
  if (draft.windows.some(({ start, end }) => !start || !end))
    return "Fill in both times";
  const limit = draft.limit.trim();
  return limit !== "" && typedCents(limit) === null
    ? "Digits only, like 25 or 25.50"
    : null;
}

/** The payer a draft would save, or null while it has no name or a problem. */
export function draftPayer(draft: PayerDraft): SavedPayer | null {
  const name = draft.name.trim();
  if (draftProblem(draft)) return null;
  const limit = draft.limit.trim();
  const daily_cents = limit === "" ? null : typedCents(limit);
  return {
    name,
    daily_cents,
    weekdays: draft.weekdays,
    windows: draft.windows,
    delivery: draft.delivery,
    channels: draft.channels,
  };
}

const refusals: Record<string, string> = {
  invalid_payer: "Use a name of 1 to 40 characters",
  unknown_weekday: "That day isn’t valid",
  weekdays_required: "Pick at least one day",
  invalid_window: "Hours must end later and not overlap",
  invalid_amount: "Daily limit is out of range",
  duplicate_payer: "That name is taken",
  payer_in_use: "An upcoming order uses it",
  day_budget_exceeded: "A day already plans more than that",
};

export const payerFailure = (error: unknown) =>
  error instanceof ChangedElsewhere ||
  (error instanceof ApiError && error.code === "payer_card_unavailable")
    ? "Changed elsewhere, try again"
    : (error instanceof ApiError && error.code && refusals[error.code]) ||
      failure(error);

/** The list's save. */
export function payerSave(
  client: QueryClient,
  person: number,
  after: {
    saved: () => void;
    changed: (change: PayerChange, payers: SavedPayer[]) => void;
  },
) {
  const queryKey = payersKey(person);
  // A save can open or close a card question, so the badge is reread with the cards.
  const reloadCards = () =>
    Promise.all([
      client.invalidateQueries({
        queryKey: payerCardsKey(person),
        exact: true,
      }),
      client.invalidateQueries({ queryKey: questionsKey(person) }),
    ]);
  return {
    mutationKey: queryKey,
    mutationFn: savePayer,
    onSuccess: async (saved: SavedPayer[]) => {
      // A refetch still in flight would otherwise land after the save.
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, saved);
      after.saved();
      void reloadCards();
    },
    onError: async (error: unknown, change: PayerChange) => {
      void reloadCards();
      if (!(error instanceof ChangedElsewhere)) {
        // The write may have landed with its reply lost. Not awaited: offline, a refetch pauses.
        void client.invalidateQueries({ queryKey, exact: true });
        return;
      }
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, error.payers);
      after.changed(change, error.payers);
    },
  };
}

/** Which form is open: a new payer, or one as it read when the person opened it. */
type Open = { before: SavedPayer | null; draft: PayerDraft };

export function PayerList({
  person,
  payers,
  online,
}: {
  person: number;
  payers: SavedPayer[];
  online: boolean;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState<Open | null>(null);
  const [removing, setRemoving] = useState<SavedPayer | null>(null);
  const section = useRef<HTMLElement>(null);
  // Closing a form or removing a row takes the focused control with it.
  const back = useRef<string | null>(null);
  const save = useMutation(
    payerSave(client, person, {
      saved: () => setOpen(null),
      changed: (change, latest) => {
        if (change.kind === "add") return;
        const now = latest.find(({ name }) => name === change.before.name);
        // The open form restarts from the new values, or closes when the payer is gone.
        setOpen(
          change.kind === "change" && now
            ? { before: now, draft: draftOf(now) }
            : null,
        );
      },
    }),
  );
  const cards = useQuery({ ...payerCardsQuery(person), enabled: online });
  // Read from the cache, so a save started before leaving Settings still counts.
  const saving = useIsMutating({ mutationKey: payersKey(person) }) > 0;
  const busy = !online || saving;
  const restoreFocus = () => {
    if (!back.current) return;
    const targets = [
      ...(section.current?.querySelectorAll<HTMLElement>("[data-focus]") ?? []),
    ];
    const target =
      targets.find(({ dataset }) => dataset.focus === back.current) ??
      targets[0];
    target?.focus();
    back.current = null;
  };
  useEffect(() => {
    if (!open && !removing && !saving) restoreFocus();
  });
  const show = (next: Open | null) => {
    save.reset();
    setOpen(next);
  };
  const status = save.isError && (
    <p role="alert" className="m-0 text-sm">
      {payerFailure(save.error)}
    </p>
  );
  const form = open && (
    <PayerForm
      open={open}
      cards={cards.data ?? (cards.isError ? null : undefined)}
      busy={busy}
      pending={saving}
      onDraft={(draft) => {
        save.reset();
        setOpen({ ...open, draft });
      }}
      onCancel={() => show(null)}
      onSave={(change) => save.mutate(change)}
    >
      {status}
    </PayerForm>
  );
  return (
    <section ref={section} aria-label="Ways to pay" className="grid gap-2 p-0">
      <h2 className={heading} tabIndex={-1} data-focus="heading">
        Ways to pay
      </h2>
      {payers.length === 0 && <p className={hint}>None yet</p>}
      <ul className="m-0 list-none p-0">
        {payers.map((payer) =>
          open?.before?.name === payer.name ? (
            <li key={payer.name} className="border-b border-border py-3">
              {form}
            </li>
          ) : (
            <li key={payer.name} className={row}>
              <div className="grid min-w-0 flex-1 gap-0.5">
                <strong className="font-medium">{payer.name}</strong>
                {payerSummary(payer).map((line) => (
                  <span key={line} className={hint}>
                    {line}
                  </span>
                ))}
              </div>
              <div className="flex shrink-0">
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 min-w-11 px-2"
                  aria-label={`Edit ${payer.name}`}
                  data-focus={`edit:${payer.name}`}
                  disabled={busy}
                  onClick={() => {
                    back.current = `edit:${payer.name}`;
                    show({ before: payer, draft: draftOf(payer) });
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className={cn(quietDanger, "min-w-11 px-2")}
                  aria-label={`Remove ${payer.name}`}
                  data-focus={`remove:${payer.name}`}
                  disabled={busy}
                  onClick={() => {
                    back.current = `remove:${payer.name}`;
                    show(null);
                    setRemoving(payer);
                  }}
                >
                  Remove
                </Button>
              </div>
            </li>
          ),
        )}
      </ul>
      {open && !payers.some(({ name }) => name === open.before?.name) && form}
      {!open && status}
      <output className="text-sm text-ok">
        {save.isSuccess &&
          (save.variables.kind === "remove" ? "Removed" : "Saved")}
      </output>
      {!open && payers.length < 10 && (
        <Button
          type="button"
          variant="outline"
          className={cn(press, "min-h-11 justify-self-start")}
          data-focus="add"
          disabled={busy}
          onClick={() => {
            back.current = "add";
            show({ before: null, draft: draftOf() });
          }}
        >
          Add a way to pay
        </Button>
      )}
      <Dialog
        open={removing !== null}
        onOpenChange={(next) => !next && setRemoving(null)}
      >
        {removing && (
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            // No trigger element here, so the dialog cannot find its way back.
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              restoreFocus();
            }}
          >
            <DialogTitle className="[overflow-wrap:anywhere]">
              Remove {removing.name}?
            </DialogTitle>
            {payers.length === 1 && (
              <p className="m-0">Then no new orders can be planned</p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setRemoving(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  back.current = "heading";
                  setRemoving(null);
                  save.mutate({ kind: "remove", before: removing });
                }}
              >
                Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}

export function PayerForm({
  open: { before, draft },
  cards,
  busy,
  pending,
  onDraft,
  onCancel,
  onSave,
  children,
}: {
  open: Open;
  /** Unset while loading, null when the read failed. */
  cards?: PayerCards | null;
  busy: boolean;
  pending: boolean;
  onDraft: (draft: PayerDraft) => void;
  onCancel: () => void;
  onSave: (change: PayerChange) => void;
  children?: React.ReactNode;
}) {
  const payer = draftPayer(draft);
  const problem = draftProblem(draft);
  // Save is disabled while it runs, which drops focus to the page.
  const submitButton = useRef<HTMLButtonElement>(null);
  const sent = useRef(false);
  useEffect(() => {
    if (pending || !sent.current) return;
    sent.current = false;
    submitButton.current?.focus();
  }, [pending]);
  // Removing a row, or adding the last one, takes the pressed button away.
  const hours = useRef<HTMLFieldSetElement>(null);
  const hoursFocus = useRef<"add" | "last" | null>(null);
  useEffect(() => {
    if (!hoursFocus.current) return;
    hours.current
      ?.querySelector<HTMLElement>(`[data-hours="${hoursFocus.current}"]`)
      ?.focus();
    hoursFocus.current = null;
  });
  const change = (next: Partial<PayerDraft>) => onDraft({ ...draft, ...next });
  const editWindow = (index: number, next: object) =>
    change({
      windows: draft.windows.map((window, at) =>
        at === index ? { ...window, ...next } : window,
      ),
    });
  const choice = cards?.choices.find((one) => one.payer === before?.name);
  const stored = choice?.card_id ?? null;
  // A pick that has since left the list is still shown and sent, so the server refuses it.
  const picked = draft.card === undefined ? stored : draft.card;
  const gone =
    picked !== null && !cards?.cards.some((card) => card.card_id === picked);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!payer || busy) return;
    sent.current = true;
    onSave(
      before
        ? {
            kind: "change",
            before,
            payer,
            ...(picked === stored ? {} : { card: picked }),
          }
        : { kind: "add", payer },
    );
  }
  const boxes = (
    legend: string,
    all: string[],
    chosen: string[],
    set: (next: string[]) => void,
  ) => (
    <fieldset className="m-0 flex flex-wrap gap-x-4 border-0 p-0">
      <legend className="mb-1.5 p-0">{legend}</legend>
      {all.map((value) => (
        <label key={value} className="m-0 flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            className="m-0 size-5"
            checked={chosen.includes(value)}
            disabled={busy}
            onChange={(event) =>
              set(
                event.target.checked
                  ? [...chosen, value]
                  : chosen.filter((other) => other !== value),
              )
            }
          />
          {title(value)}
        </label>
      ))}
    </fieldset>
  );
  return (
    <form
      aria-label={before ? `Edit ${before.name}` : "Add a way to pay"}
      onSubmit={submit}
      className="grid max-w-none gap-4"
    >
      {before ? (
        // The engine matches payers by name, so a rename would remove one and add another.
        <strong className="font-medium [overflow-wrap:anywhere]">
          {before.name}
        </strong>
      ) : (
        <label className="grid gap-1.5">
          Name
          <input
            // biome-ignore lint/a11y/noAutofocus: the person just asked for this form
            autoFocus
            className="m-0 min-h-11"
            maxLength={40}
            value={draft.name}
            disabled={busy}
            onChange={(event) => change({ name: event.target.value })}
          />
        </label>
      )}
      <label className="grid gap-1.5">
        Delivers to
        <select
          // biome-ignore lint/a11y/noAutofocus: the person just asked for this form
          autoFocus={before !== null}
          className="m-0 min-h-11"
          value={draft.delivery}
          disabled={busy}
          onChange={(event) =>
            change({ delivery: event.target.value as SavedPayer["delivery"] })
          }
        >
          {Object.entries(places).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {before &&
        (cards === null ? (
          <p role="alert" className="m-0 text-sm">
            Couldn’t load cards
          </p>
        ) : (
          <label className="grid gap-1.5">
            Card
            <select
              className="m-0 min-h-11"
              value={picked ?? ""}
              disabled={busy || !cards}
              onChange={(event) => change({ card: event.target.value || null })}
            >
              {cards ? (
                <>
                  <option value="">Default card</option>
                  {cards.cards.map((card) => (
                    <option key={card.card_id} value={card.card_id}>
                      {card.brand} {card.last_four}
                    </option>
                  ))}
                  {gone && (
                    <option value={picked} disabled>
                      Card not on your account
                    </option>
                  )}
                </>
              ) : (
                <option value="">Loading...</option>
              )}
            </select>
          </label>
        ))}
      {boxes("Buys", channels, draft.channels, (next) =>
        change({ channels: next }),
      )}
      {boxes("Days", week, draft.weekdays, (next) =>
        change({ weekdays: next }),
      )}
      <fieldset ref={hours} className="m-0 grid gap-2 border-0 p-0">
        <legend className="mb-1.5 p-0">Hours</legend>
        {draft.windows.map((window, index) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity and every input is controlled
            key={index}
            className="flex flex-wrap items-end gap-2"
          >
            {(["start", "end"] as const).map((edge) => (
              <label key={edge} className="m-0 grid min-w-32 flex-1 gap-1.5">
                {edge === "start" ? "From" : "To"}
                <input
                  type="time"
                  data-hours={
                    edge === "start" && index === draft.windows.length - 1
                      ? "last"
                      : undefined
                  }
                  aria-label={
                    draft.windows.length > 1
                      ? `${edge === "start" ? "From" : "To"}, hours ${index + 1}`
                      : undefined
                  }
                  className="numeric m-0 min-h-11 w-full"
                  value={window[edge]}
                  disabled={busy}
                  onChange={(event) =>
                    editWindow(index, { [edge]: event.target.value })
                  }
                />
              </label>
            ))}
            {draft.windows.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                aria-label={`Remove hours ${index + 1}`}
                disabled={busy}
                onClick={() => {
                  hoursFocus.current = "add";
                  change({
                    windows: draft.windows.filter((_row, at) => at !== index),
                  });
                }}
              >
                Remove hours
              </Button>
            )}
          </div>
        ))}
        {draft.windows.length < 4 && (
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 justify-self-start"
            data-hours="add"
            disabled={busy}
            onClick={() => {
              if (draft.windows.length === 3) hoursFocus.current = "last";
              change({ windows: [...draft.windows, { start: "", end: "" }] });
            }}
          >
            Add hours
          </Button>
        )}
      </fieldset>
      <label className="grid gap-1.5">
        Daily limit ($)
        <input
          inputMode="decimal"
          className="numeric m-0 min-h-11"
          placeholder="No limit"
          value={draft.limit}
          disabled={busy}
          onChange={(event) => change({ limit: event.target.value })}
        />
      </label>
      {problem && <p className={hint}>{problem}</p>}
      {children}
      <div className="flex flex-wrap gap-3">
        <Button
          ref={submitButton}
          type="submit"
          className={cn(press, "min-h-11 px-5")}
          disabled={busy || !payer}
        >
          {pending ? "Saving..." : "Save"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
