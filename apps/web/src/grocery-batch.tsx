import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ComponentProps, useId } from "react";
import { ApiError } from "./api.ts";
import { BarcodeScanner } from "./barcode-scan.tsx";
import {
  changeGroceryBatch,
  confirmGroceryUnit,
  type GroceryBatch,
  type GroceryLine,
  groceryBatchKey,
  pickGroceryLine,
  readGroceryBatch,
  saveGroceryNutrition,
  scanGroceryLine,
} from "./grocery-batch-api.ts";
import { pantryKey, productsKey } from "./pantry-api.ts";
import { Button, Input } from "./shared/ui/index.ts";

type BatchChange = () => Promise<GroceryBatch | null>;
type Action = (change: BatchChange) => void;

export function GroceryBatchSection({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const client = useQueryClient();
  const queryKey = groceryBatchKey(person);
  const batchQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => readGroceryBatch(signal),
    enabled: online,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (change: BatchChange) => change(),
    retry: false,
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (batch) => client.setQueryData(queryKey, batch),
    onError: () => client.invalidateQueries({ queryKey }),
  });
  if (batchQuery.isError)
    return <p role="alert">Couldn’t load grocery batch</p>;
  if (batchQuery.data === undefined)
    return <p>{online ? "Loading grocery batch…" : "Unavailable offline"}</p>;

  const run = (batch: GroceryBatch) =>
    mutation.mutate(async () => {
      let current: GroceryBatch | null = batch;
      try {
        for (const line of batch.lines.filter(
          ({ state }) => state === "ready",
        )) {
          if (!current || current.withheld || current.connection !== "current")
            break;
          current = await changeGroceryBatch("run", current, line);
          client.setQueryData(queryKey, current);
        }
        return current;
      } finally {
        void client.invalidateQueries({ queryKey: pantryKey(person) });
        void client.invalidateQueries({ queryKey: productsKey(person) });
      }
    });

  return (
    <GroceryBatchCard
      batch={batchQuery.data}
      disabled={!online || mutation.isPending || batchQuery.isFetching}
      busy={mutation.isPending}
      error={mutation.isError ? mutationMessage(mutation.error) : null}
      complete={mutation.isSuccess && batchQuery.data === null}
      change={mutation.mutate}
      run={run}
    />
  );
}

function mutationMessage(error: unknown) {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "unverified_zero_kcal")
    return "Use a nutrition label for zero calories.";
  if (code === "grocery_text_refused" || code === "pantry_response_withheld")
    return "Grocery details withheld";
  return "Couldn’t update grocery batch";
}

function stateLabel(line: GroceryLine) {
  if (line.restore_hold) return "On hold";
  if (line.state === "ready") return "Confirmed";
  if (line.state === "executing") return "Stalled";
  if (line.state === "finished") return "Added";
  if (line.state === "cancelled") return "Cancelled";
  if (line.eligible) return "Ready";
  return line.lifecycle === "ambiguous" ? "Choose a match" : "Needs details";
}

export function GroceryBatchCard({
  batch,
  disabled,
  busy,
  error,
  complete,
  change,
  run,
}: {
  batch: GroceryBatch | null;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  complete: boolean;
  change: Action;
  run: (batch: GroceryBatch) => void;
}) {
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
  const runnable = !stalled && active.length > 0 && !drafts.length;
  const editable =
    !batch || (current && !stalled && lines.length === drafts.length);
  const added = lines.filter(({ state }) => state === "finished").length;
  const total = lines.filter(({ state }) => state !== "cancelled").length;

  return (
    <section className="grid gap-4 rounded-(--radius) border border-border p-4">
      <h2 className="m-0 text-(length:--step-2) font-semibold">
        Grocery batch
      </h2>
      <output className="text-sm text-ink-2">
        {complete
          ? "Batch complete"
          : runnable || added > 0
            ? `${added} of ${total} added`
            : null}
        {busy && " Updating batch…"}
      </output>
      {error && (
        <p role="alert" className="m-0 text-destructive">
          {error}
        </p>
      )}
      {batch?.withheld && <p>Grocery details withheld</p>}
      {batch?.connection === "changed" && <p>Pantry connection changed</p>}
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
              {batch && current && !stalled && line.state === "draft" && (
                <DraftActions
                  key={line.revision}
                  batch={batch}
                  line={line}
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

const text = (data: FormData, name: string) =>
  String(data.get(name) ?? "").trim();
const numeric = (data: FormData, name: string) => Number(text(data, name));

type FieldProps = ComponentProps<typeof Input> & { label: string };

function Field({ label, ...input }: FieldProps) {
  const id = useId();
  return (
    <label htmlFor={id} className="grid gap-1 text-sm">
      {label}
      <Input
        id={id}
        required
        step={input.type === "number" ? "any" : undefined}
        {...input}
      />
    </label>
  );
}

const numberField = (
  name: string,
  label: string,
  defaultValue: number | null | undefined,
  min = "0.000001",
  required = true,
): FieldProps => ({
  name,
  label,
  defaultValue: defaultValue ?? "",
  type: "number",
  min,
  required,
});

const textField = (
  name: string,
  label: string,
  defaultValue?: string | null,
  maxLength = 100,
): FieldProps => ({ name, label, defaultValue: defaultValue ?? "", maxLength });

function DetailsForm({
  title,
  submit,
  disabled,
  fields,
  flag,
  save,
}: {
  title: string;
  submit: string;
  disabled: boolean;
  fields: FieldProps[];
  flag: { name: string; label: string; checked: boolean };
  save: (data: FormData) => void;
}) {
  return (
    <details>
      <summary className="cursor-pointer text-sm font-medium">{title}</summary>
      <form
        className="mt-2 grid max-w-none gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save(new FormData(event.currentTarget));
        }}
      >
        <fieldset disabled={disabled} className="grid gap-3 sm:grid-cols-2">
          {fields.map((field) => (
            <Field key={field.name} {...field} />
          ))}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              name={flag.name}
              defaultChecked={flag.checked}
            />{" "}
            {flag.label}
          </label>
        </fieldset>
        <Button disabled={disabled} variant="secondary">
          {submit}
        </Button>
      </form>
    </details>
  );
}

const nutrients = [
  ["protein_g", "Protein (g)"],
  ["carbs_g", "Carbs (g)"],
  ["fat_g", "Fat (g)"],
  ["fiber_g", "Fiber (g)"],
] as const;

function DraftActions({
  batch,
  line,
  disabled,
  change,
}: {
  batch: GroceryBatch;
  line: GroceryLine;
  disabled: boolean;
  change: Action;
}) {
  const { draft } = line;
  const intent = draft.stock_intent;
  const serving = draft.label ?? draft.manual_nutrients ?? draft.picked_source;
  const expiry = draft.best_before_date === "never";
  const saveDetails = (data: FormData) => {
    const name = text(data, "name");
    const unit = text(data, "unit");
    const location = text(data, "location");
    change(() =>
      changeGroceryBatch("draft", batch, line, {
        fields: {
          name,
          amount: numeric(data, "amount"),
          quantity_per_serving: numeric(data, "quantity_per_serving"),
          purchased_date: text(data, "purchased_date"),
          best_before_date: data.has("never")
            ? "never"
            : text(data, "best_before_date"),
          stock_intent: intent ?? {
            unit: {
              create: { name: unit, name_plural: text(data, "plural") || unit },
            },
            product: { create: { name } },
            location: { create: { name: location } },
            stock_unit: unit,
            binding: null,
          },
        },
      }),
    );
  };
  const saveNutrition = (data: FormData) =>
    change(() =>
      saveGroceryNutrition(
        batch,
        line,
        data.has("label") ? "label" : "nutrients",
        {
          name: text(data, "name"),
          kcal: numeric(data, "kcal"),
          serving_size: numeric(data, "serving_size"),
          serving_unit: text(data, "serving_unit"),
          ...Object.fromEntries(
            nutrients
              .filter(([name]) => text(data, name) !== "")
              .map(([name]) => [name, numeric(data, name)]),
          ),
        },
      ),
    );
  return (
    <div className="grid gap-3">
      {draft.candidates?.map((candidate) => (
        <Button
          type="button"
          disabled={disabled}
          key={
            candidate.source === "off"
              ? `off:${candidate.source_food_id}`
              : `usda:${candidate.fdc_id}`
          }
          onClick={() => change(() => pickGroceryLine(batch, line, candidate))}
        >
          {candidate.name} (
          {candidate.source === "off" ? "Open Food Facts" : "USDA"})
        </Button>
      ))}
      {serving && <p className="m-0 text-sm">Food: {serving.name}</p>}

      <DetailsForm
        title="Purchase details"
        submit="Save purchase details"
        disabled={disabled}
        fields={[
          textField("name", "Item name", draft.name),
          numberField("amount", "Purchased quantity", draft.amount),
          numberField(
            "quantity_per_serving",
            "Stock units per serving",
            draft.quantity_per_serving,
          ),
          {
            name: "purchased_date",
            label: "Purchase date",
            type: "date",
            defaultValue: line.purchased_date,
          },
          {
            name: "best_before_date",
            label: "Best before",
            type: "date",
            required: false,
            defaultValue: expiry ? "" : (draft.best_before_date ?? ""),
          },
          ...(intent
            ? []
            : [
                textField("unit", "Stock unit"),
                {
                  ...textField("plural", "Plural stock unit"),
                  required: false,
                },
                textField("location", "Storage location"),
              ]),
        ]}
        flag={{ name: "never", label: "No expiry", checked: expiry }}
        save={saveDetails}
      />
      {intent &&
        draft.amount &&
        line.blockers.includes("stock_unit_needs_confirmation") && (
          <Button
            type="button"
            disabled={disabled}
            onClick={() => change(() => confirmGroceryUnit(batch, line))}
          >
            Confirm stock unit
          </Button>
        )}
      {(draft.name || draft.barcode) && (
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            Barcode lookup
          </summary>
          <BarcodeScanner
            online={!disabled}
            onCode={(scan) =>
              change(() =>
                scanGroceryLine(batch, line, scan, draft.barcode?.amount ?? 1),
              )
            }
          />
        </details>
      )}
      <DetailsForm
        title="Enter nutrition"
        submit="Save nutrition"
        disabled={disabled}
        fields={[
          textField("name", "Food name", serving?.name ?? draft.name, 255),
          numberField("serving_size", "Serving size", serving?.serving_size),
          textField("serving_unit", "Serving unit", serving?.serving_unit),
          numberField("kcal", "Calories per serving", serving?.kcal, "0"),
          ...nutrients.map(([name, label]) =>
            numberField(name, label, serving?.[name], "0", false),
          ),
        ]}
        flag={{
          name: "label",
          label: "Copied from nutrition label",
          checked: !!draft.label,
        }}
        save={saveNutrition}
      />
    </div>
  );
}
