import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { Popover } from "radix-ui";
import {
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { photoFailure } from "./agent-chat-api.ts";
import { ApiError } from "./api.ts";
import {
  changeGroceryBatch,
  type GroceryBatch,
  type GroceryLine,
  type GroceryRecovery,
  type GroceryRecoveryDecision,
  groceryBatchKey,
  photoGroceryBatch,
  readGroceryBatch,
  recoverGroceryLine,
} from "./grocery-batch-api.ts";
import {
  DraftActions,
  Field,
  text,
  textField,
} from "./grocery-batch-draft.tsx";
import { clientId } from "./outbox-store.ts";
import {
  type PantryProducts,
  pantryKey,
  productsKey,
  readStockTargets,
  type StockTargets,
} from "./pantry-api.ts";
import { photoToSend } from "./photo-api.ts";
import { Button } from "./shared/ui/index.ts";

type Products = PantryProducts["products"];
const emptyTargets = { units: [], locations: [] };

type BatchChange = () => Promise<GroceryBatch | null>;
export type Action = (change: BatchChange, refreshPantry?: boolean) => void;

const canRunLine = ({ state, restore_hold }: GroceryLine) =>
  !restore_hold && (state === "ready" || state === "executing");

export function GroceryBatchSection({
  person,
  online,
  generation = null,
  products,
  showEmpty = false,
  showEmptyBatch,
  attachTarget,
  noticeTarget,
  resetErrorRef,
  suppressReadError = false,
  available = true,
}: {
  person: number;
  online: boolean;
  generation?: number | null;
  products: Products;
  showEmpty?: boolean;
  showEmptyBatch?: () => void;
  attachTarget?: HTMLElement | null;
  noticeTarget?: HTMLElement | null;
  resetErrorRef?: Ref<() => void>;
  suppressReadError?: boolean;
  available?: boolean;
}) {
  const client = useQueryClient();
  const [recoveryNotice, setRecoveryNotice] = useState<GroceryRecovery>();
  const queryKey = groceryBatchKey(person);
  const batchQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => readGroceryBatch(signal),
    enabled: online,
    retry: false,
  });
  const targets = useQuery({
    queryKey: ["pantry-stock-targets", person, generation],
    queryFn:
      generation === null
        ? skipToken
        : ({ signal }) => readStockTargets(generation, signal),
    enabled:
      online &&
      generation !== null &&
      batchQuery.data?.connection === "current" &&
      !batchQuery.data.withheld &&
      batchQuery.data.lines.some(({ state }) => state === "draft"),
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (change: BatchChange) => change(),
    retry: false,
    onMutate: () => {
      setRecoveryNotice(undefined);
      return client.cancelQueries({ queryKey });
    },
    onSuccess: (batch) => client.setQueryData(queryKey, batch),
    onError: () => client.invalidateQueries({ queryKey }),
  });
  useImperativeHandle(
    resetErrorRef,
    () => () => {
      if (mutation.isError) mutation.reset();
    },
    [mutation.isError, mutation.reset],
  );
  const refreshPantry = () => {
    void client.invalidateQueries({ queryKey: pantryKey(person) });
    void client.invalidateQueries({ queryKey: productsKey(person) });
    void client.invalidateQueries({
      queryKey: ["pantry-stock-targets", person],
    });
  };
  const change: Action = (update, refresh) =>
    mutation.mutate(async () => {
      try {
        return await update();
      } finally {
        if (refresh) refreshPantry();
      }
    });

  const run = (batch: GroceryBatch) =>
    mutation.mutate(async () => {
      let current: GroceryBatch | null = batch;
      try {
        for (const line of batch.lines.filter(canRunLine)) {
          if (!current || current.withheld || current.connection !== "current")
            break;
          current = await changeGroceryBatch("run", current, line);
          client.setQueryData(queryKey, current);
        }
        return current;
      } finally {
        refreshPantry();
      }
    });

  const readError =
    available &&
    batchQuery.isError &&
    !suppressReadError &&
    !(batchQuery.error instanceof ApiError && batchQuery.error.status === 403);
  const photos = (
    <GroceryPhotos
      batch={batchQuery.data ?? null}
      disabled={
        !available ||
        batchQuery.data === undefined ||
        !online ||
        (!!batchQuery.data &&
          (batchQuery.data.connection !== "current" ||
            batchQuery.data.withheld)) ||
        mutation.isPending ||
        batchQuery.isFetching
      }
      change={change}
      attachTarget={attachTarget}
      showEmptyBatch={showEmptyBatch}
      clearError={mutation.isError ? mutation.reset : undefined}
    />
  );
  return (
    <>
      {attachTarget !== undefined && photos}
      {noticeTarget &&
        readError &&
        createPortal(
          <p role="alert">Couldn’t load grocery batch</p>,
          noticeTarget,
        )}
      {!available || batchQuery.data === undefined ? (
        <>
          {attachTarget === undefined && photos}
          {noticeTarget === undefined && readError && (
            <p role="alert">Couldn’t load grocery batch</p>
          )}
          {available && showEmpty && !batchQuery.isError && (
            <p>{online ? "Loading grocery batch…" : "Unavailable offline"}</p>
          )}
        </>
      ) : (
        <GroceryBatchCard
          batch={batchQuery.data}
          products={products}
          targets={
            targets.data &&
            targets.data.generation === generation &&
            !targets.isError
              ? targets.data
              : emptyTargets
          }
          targetsFailed={targets.isError}
          disabled={!online || mutation.isPending || batchQuery.isFetching}
          busy={mutation.isPending}
          error={mutation.isError ? mutationMessage(mutation.error) : null}
          complete={mutation.isSuccess && batchQuery.data === null}
          recoveryNotice={recoveryNotice}
          onRecovery={setRecoveryNotice}
          change={change}
          run={run}
          showCard={!!batchQuery.data || showEmpty}
          scrollEmpty={showEmpty}
          attachTarget={attachTarget === undefined ? undefined : null}
          noticeTarget={noticeTarget}
          showEmptyBatch={showEmptyBatch}
        />
      )}
    </>
  );
}

const bindingStopCodes = new Set([
  "decision_conflict",
  "forbidden",
  "grocery_batch_reserved",
  "grocery_binding_changed",
  "grocery_connection_changed",
  "grocery_food_changed",
  "grocery_not_binding",
  "grocery_not_found",
  "grocery_product_mismatch",
  "grocery_reserved",
  "pantry_disabled",
]);

export function mutationMessage(error: unknown) {
  if (error instanceof PhotoError) return error.message;
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "Update timed out. Check the batch and try again.";
  const code = error instanceof ApiError ? error.code : undefined;
  if (
    error instanceof ApiError &&
    error.status === 409 &&
    code &&
    bindingStopCodes.has(code)
  )
    return "Binding stopped";
  if (code === "grocery_batch_changed") return "Batch changed";
  if (code === "grocery_proof_mismatch") return "Grocy ID did not match";
  if (code === "unverified_zero_kcal")
    return "Use a nutrition label for zero calories.";
  if (code === "grocery_text_refused" || code === "pantry_response_withheld")
    return "Grocery details withheld";
  return "Couldn’t update grocery batch";
}

class PhotoError extends Error {}

function stateLabel(line: GroceryLine) {
  if (line.restore_hold) return "On hold";
  if (line.state === "ready") return "Confirmed";
  if (line.state === "executing") return "Stalled";
  if (line.state === "finished") return "Added";
  if (line.state === "cancelled") return "Cancelled";
  if (line.eligible) return "Ready";
  return line.lifecycle === "ambiguous" ? "Choose a match" : "Needs details";
}

const blockerText = new Map(
  Object.entries({
    binding_changed: "Pantry binding changed",
    missing_food: "Choose or enter a food",
    serving_basis_mismatch: "Serving size changed",
    missing_owned_food: "Saved food is missing",
    lookup_definite_miss: "No food match",
    lookup_needs_label: "Enter nutrition from the label",
    missing_kcal: "Enter calories",
    unverified_zero_kcal: "Verify zero calories from the label",
    amount_needs_confirmation: "Confirm the purchased quantity",
    serving_quantity_needs_confirmation: "Confirm stock units per serving",
    missing_serving_basis: "Enter a serving size and unit",
    missing_stock_intent: "Enter pantry stock details",
    stock_unit_needs_confirmation: "Confirm the stock unit",
    unit_needs_browser_entry: "Confirm how servings convert to stock units",
    missing_best_before: "Enter a best-before date or select No expiry",
    future_purchase_date: "Purchase date is in the future",
    best_before_purchase: "Best-before date is before purchase",
    dates_need_confirmation: "Confirm the dates",
    open_request_overlap: "An open pantry request overlaps this item",
    created_unit_conflict: "Stock unit names conflict",
    product_conflict: "Pantry products conflict",
    stock_unit_conflict: "Stock units conflict",
    serving_quantity_conflict: "Stock units per serving conflict",
    barcode_amount_conflict: "Quantities for this barcode conflict",
    created_product_location_conflict: "Storage locations conflict",
  }),
);

export function GroceryBatchCard({
  batch,
  disabled,
  busy,
  error,
  complete,
  recoveryNotice,
  onRecovery,
  products = [],
  targets = emptyTargets,
  targetsFailed = false,
  change,
  run,
  showCard = true,
  scrollEmpty = false,
  attachTarget,
  noticeTarget,
  showEmptyBatch,
}: {
  batch: GroceryBatch | null;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  complete: boolean;
  recoveryNotice?: GroceryRecovery;
  onRecovery?: (recovery: GroceryRecovery) => void;
  products?: Products;
  targets?: Pick<StockTargets, "units" | "locations">;
  targetsFailed?: boolean;
  change: Action;
  run: (batch: GroceryBatch) => void;
  showCard?: boolean;
  scrollEmpty?: boolean;
  attachTarget?: HTMLElement | null;
  noticeTarget?: HTMLElement | null;
  showEmptyBatch?: () => void;
}) {
  const recoveryMessage = recoveryNotice?.stopped
    ? "Binding stopped"
    : recoveryNotice?.outcome === "purchased_unbound"
      ? "Stock stays in Grocy"
      : recoveryNotice?.outcome === "not_verified"
        ? "Purchase unverified"
        : null;
  const cardElement = useRef<HTMLElement>(null);
  useEffect(() => {
    if (
      noticeTarget === undefined &&
      (busy || error || complete || recoveryNotice) &&
      cardElement.current?.getClientRects().length
    )
      cardElement.current.scrollIntoView({ block: "nearest" });
  }, [busy, error, complete, recoveryNotice, noticeTarget]);
  useEffect(() => {
    if (scrollEmpty) cardElement.current?.scrollIntoView({ block: "nearest" });
  }, [scrollEmpty]);
  const lines = batch?.withheld ? [] : (batch?.lines ?? []);
  const current = batch?.connection === "current" && !batch.withheld;
  const active = lines.filter(
    ({ state }) => state === "draft" || state === "ready",
  );
  const stalled = lines.some(
    ({ state, restore_hold }) => state === "executing" || restore_hold,
  );
  const drafts = active.filter(({ state }) => state === "draft");
  const confirmable = !stalled && drafts.every(({ eligible }) => eligible);
  const runnable =
    !lines.some(({ restore_hold }) => restore_hold) &&
    lines.some(canRunLine) &&
    (!drafts.length || lines.some(({ state }) => state === "executing"));
  const editable =
    !batch || (current && !stalled && lines.length === drafts.length);
  const added = lines.filter(({ state }) => state === "finished").length;
  const total = lines.filter(({ state }) => state !== "cancelled").length;

  return (
    <section
      ref={cardElement}
      hidden={
        !showCard &&
        !complete &&
        (noticeTarget !== undefined || (!busy && !error && !recoveryNotice))
      }
      className="grocery-chat-card grid gap-4 rounded-(--radius) border border-border p-4"
    >
      <h2 className="m-0 text-(length:--step-2) font-semibold">
        Grocery batch
      </h2>
      <output className="text-sm text-ink-2">
        {complete
          ? "Batch complete"
          : runnable || added > 0
            ? `${added} of ${total} added`
            : null}
        {noticeTarget === undefined && busy && " Updating batch…"}
      </output>
      {noticeTarget &&
        createPortal(
          <>
            {busy && <p>Updating batch…</p>}
            {error && <p role="alert">{error}</p>}
            {recoveryMessage && <p>{recoveryMessage}</p>}
          </>,
          noticeTarget,
        )}
      {noticeTarget === undefined && recoveryMessage && (
        <output>{recoveryMessage}</output>
      )}
      {noticeTarget === undefined && error && (
        <p role="alert" className="m-0 text-destructive">
          {error}
        </p>
      )}
      {targetsFailed && <p role="alert">Couldn’t load units and locations</p>}
      {batch?.withheld && <p>Grocery details withheld</p>}
      {batch?.connection === "changed" && <p>Pantry connection changed</p>}
      <GroceryPhotos
        batch={batch}
        disabled={disabled || (!!batch && !current)}
        change={change}
        attachTarget={attachTarget}
        showEmptyBatch={showEmptyBatch}
      />
      {lines.length > 0 && (
        <ul className="m-0 list-none p-0">
          {lines.map((line) => (
            <li
              key={line.number}
              className="grid gap-3 border-b border-border py-3"
            >
              <div className="flex flex-wrap justify-between gap-2">
                <strong className="[overflow-wrap:anywhere]">
                  {line.draft.name ?? `Item ${line.number}`}
                </strong>
                <span className="rounded-(--radius) bg-bg-sunk px-2 py-1 text-xs text-ink-2">
                  {stateLabel(line)}
                </span>
              </div>
              {line.state === "draft" && line.blockers.length > 0 && (
                <ul className="m-0 text-sm text-ink-2">
                  {Array.from(
                    new Set(
                      line.blockers.map(
                        (code) =>
                          blockerText.get(code) ?? "Review item details",
                      ),
                    ),
                  ).map((message) => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              )}
              {batch && (line.state === "executing" || !!line.restore_hold) && (
                <RecoveryPanel
                  key={batch.id}
                  batch={batch}
                  line={line}
                  disabled={disabled}
                  change={change}
                  onResult={onRecovery}
                />
              )}
              {batch && current && !stalled && line.state === "draft" && (
                <DraftActions
                  key={line.revision}
                  batch={batch}
                  line={line}
                  products={products}
                  targets={targets}
                  disabled={disabled}
                  change={change}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {editable && lines.length < 40 && (
        <form
          key={lines.length}
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const name = text(new FormData(form), "name");
            if (name)
              change(() =>
                changeGroceryBatch("draft", batch, null, { fields: { name } }),
              );
          }}
        >
          <Field {...textField("name", "Item name")} disabled={disabled} />
          <Button disabled={disabled}>Add item</Button>
        </form>
      )}
      {batch && current && drafts.length > 0 && (
        <Button
          type="button"
          disabled={disabled || !confirmable}
          onClick={() => change(() => changeGroceryBatch("confirm", batch))}
        >
          Confirm batch
        </Button>
      )}
      {batch && current && runnable && (
        <Button type="button" disabled={disabled} onClick={() => run(batch)}>
          Add to pantry
        </Button>
      )}
    </section>
  );
}

export function currentPhotoLine(
  batch: GroceryBatch | null,
  selected: { batchId: number; line: GroceryLine } | null,
) {
  if (
    !batch ||
    !selected ||
    batch.id !== selected.batchId ||
    batch.withheld ||
    batch.connection !== "current"
  )
    return null;
  return (
    batch.lines.find(
      (line) =>
        line.number === selected.line.number &&
        line.revision === selected.line.revision &&
        line.state === "draft",
    ) ?? null
  );
}

function GroceryPhotos({
  batch,
  disabled,
  change,
  attachTarget,
  showEmptyBatch,
  clearError,
}: {
  batch: GroceryBatch | null;
  disabled: boolean;
  change: Action;
  attachTarget?: HTMLElement | null;
  showEmptyBatch?: () => void;
  clearError?: (() => void) | undefined;
}) {
  const [selection, setSelection] = useState<{
    value: string;
    batchId: number;
    revision: GroceryBatch["revision"];
  }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const receiptInput = useRef<HTMLInputElement>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  const picker = useRef<{ batchId: number; line: GroceryLine } | null>(null);
  const latestBatch = useRef(batch);
  latestBatch.current = batch;
  const id = useId();
  const lines = batch?.withheld
    ? []
    : (batch?.lines ?? []).filter((line) => line.state === "draft");
  const selected =
    batch &&
    selection?.batchId === batch.id &&
    selection.revision === batch.revision
      ? selection.value
      : "";
  const line = lines.find((item) => String(item.number) === selected) ?? null;
  const photo = (kind: "receipt" | "label") => (
    <input
      ref={kind === "receipt" ? receiptInput : labelInput}
      type="file"
      accept="image/*"
      className="sr-only"
      tabIndex={-1}
      onChange={(event) => {
        const file = event.target.files?.[0];
        const pickedLine = picker.current;
        event.target.value = "";
        if (file) {
          setMenuOpen(false);
          change(async () => {
            try {
              const image = await photoToSend(file);
              const current = latestBatch.current;
              const currentLine =
                kind === "label" ? currentPhotoLine(current, pickedLine) : null;
              if (kind === "label" && !currentLine)
                throw new PhotoError("Line changed. Choose it again");
              return await photoGroceryBatch(kind, current, currentLine, image);
            } catch (error) {
              if (error instanceof PhotoError) throw error;
              throw new PhotoError(photoFailure(error));
            }
          });
        }
      }}
    />
  );
  const inputs = (
    <>
      {photo("receipt")}
      {photo("label")}
    </>
  );
  const controls = (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => receiptInput.current?.click()}
      >
        Receipt photo
      </button>
      <label htmlFor={id}>Line</label>
      <select
        id={id}
        value={selected}
        disabled={disabled}
        onChange={(event) =>
          setSelection(
            batch
              ? {
                  value: event.target.value,
                  batchId: batch.id,
                  revision: batch.revision,
                }
              : undefined,
          )
        }
        className="min-h-11 min-w-0 rounded-md border border-input px-2"
      >
        <option value="">Choose</option>
        {lines.map((item) => (
          <option key={item.number} value={item.number}>
            {item.draft.name ?? `Item ${item.number}`}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={disabled || !line}
        onClick={() => {
          picker.current = batch && line ? { batchId: batch.id, line } : null;
          labelInput.current?.click();
        }}
      >
        Label photo
      </button>
    </>
  );
  if (attachTarget === undefined)
    return (
      <div className="flex flex-wrap items-center gap-2">
        {inputs}
        {controls}
      </div>
    );
  if (!attachTarget) return null;
  return createPortal(
    <>
      {inputs}
      <Popover.Root
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (open) clearError?.();
        }}
      >
        <Popover.Trigger asChild>
          <button type="button" className="chat-attach" aria-label="Attach">
            <Plus aria-hidden="true" />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="chat-attach-menu"
            side="top"
            align="start"
            sideOffset={8}
          >
            {controls}
            <button
              type="button"
              className="chat-attach-item"
              onClick={() => {
                setMenuOpen(false);
                showEmptyBatch?.();
              }}
            >
              Add groceries
            </button>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </>,
    attachTarget,
  );
}

type RecoveryChoice =
  | { action: "candidates" | "retry_binding" }
  | { action: "abandon" | "redraft" }
  | ({ action: "adopt"; number: number } & (
      | { object_id: number }
      | { transaction_id: string }
    ));

function RecoveryPanel({
  batch,
  line,
  disabled,
  change,
  onResult,
}: {
  batch: GroceryBatch;
  line: GroceryLine;
  disabled: boolean;
  change: Action;
  onResult?: (recovery: GroceryRecovery) => void;
}) {
  const [available, setAvailable] = useState<{
    batchRevision: GroceryBatch["revision"];
    lineRevision: GroceryLine["revision"];
    recovery: GroceryRecovery;
  }>();
  const mutationIds = useRef(new Map<string, string>());
  const current =
    available?.batchRevision === batch.revision &&
    available.lineRevision === line.revision
      ? available.recovery
      : undefined;
  const submit = (choice: RecoveryChoice) => {
    const key = JSON.stringify(choice);
    let decision: GroceryRecoveryDecision;
    if (
      choice.action !== "adopt" &&
      choice.action !== "abandon" &&
      choice.action !== "redraft"
    ) {
      decision = { action: choice.action };
    } else {
      const mutationId = mutationIds.current.get(key) ?? clientId(crypto);
      mutationIds.current.set(key, mutationId);
      decision = {
        ...choice,
        mutation_id: mutationId,
      };
    }
    change(async () => {
      const result = await recoverGroceryLine(batch, line, decision);
      mutationIds.current.delete(key);
      if (choice.action === "candidates") {
        setAvailable({
          batchRevision: batch.revision,
          lineRevision: line.revision,
          recovery: result.recovery,
        });
      } else {
        setAvailable(undefined);
      }
      onResult?.(result.recovery);
      return result.batch;
    }, choice.action !== "candidates");
  };
  return (
    <RecoveryControls recovery={current} disabled={disabled} submit={submit} />
  );
}

const recoveryButtons = [
  ["retry_binding", "Retry binding"],
  ["abandon", "Abandon"],
  ["redraft", "Redraft"],
] as const;

export function RecoveryControls({
  recovery,
  disabled,
  submit,
}: {
  recovery?: GroceryRecovery;
  disabled: boolean;
  submit: (choice: RecoveryChoice) => void;
}) {
  const { actions, candidates, step } = recovery ?? {};
  const transaction = step?.kind === "stock_add";
  const ids = transaction
    ? candidates?.transaction_ids
    : candidates?.object_ids;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        {(!actions?.length || actions.includes("candidates")) && (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => submit({ action: "candidates" })}
          >
            {actions?.length ? "Refresh candidates" : "Check recovery"}
          </Button>
        )}
        {recoveryButtons.map(
          ([action, label]) =>
            actions?.includes(action) && (
              <Button
                key={action}
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() => submit({ action })}
              >
                {label}
              </Button>
            ),
        )}
      </div>
      {candidates && (
        <p className="m-0 text-sm">
          {ids?.length ? (
            <>Candidates: {ids.join(", ")}</>
          ) : (
            "No candidates found"
          )}
          {!candidates.complete && " (partial results)"}
        </p>
      )}
      {actions?.includes("adopt") && step && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled) return;
            const value = text(
              new FormData(event.currentTarget),
              "recovery-id",
            );
            const objectId = Number(value);
            if (transaction && /^[A-Za-z0-9]{1,64}$/.test(value)) {
              submit({
                action: "adopt",
                number: step.number,
                transaction_id: value,
              });
            } else if (
              !transaction &&
              Number.isSafeInteger(objectId) &&
              objectId > 0
            ) {
              submit({
                action: "adopt",
                number: step.number,
                object_id: objectId,
              });
            }
          }}
        >
          <Field
            name="recovery-id"
            label={transaction ? "Transaction ID" : "Object ID"}
            disabled={disabled}
            type={transaction ? "text" : "number"}
            min={transaction ? undefined : 1}
            max={transaction ? undefined : Number.MAX_SAFE_INTEGER}
            step={transaction ? undefined : 1}
            maxLength={transaction ? 64 : undefined}
            pattern={transaction ? "[A-Za-z0-9]{1,64}" : undefined}
          />
          <Button disabled={disabled} variant="secondary">
            Adopt
          </Button>
        </form>
      )}
      {actions?.length === 0 && (
        <p className="m-0 text-sm">No recovery actions available</p>
      )}
    </div>
  );
}
