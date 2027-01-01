import { type ComponentProps, useId, useState } from "react";
import { BarcodeScanner } from "./barcode-scan.tsx";
import type { Action } from "./grocery-batch.tsx";
import {
  changeGroceryBatch,
  confirmGroceryUnit,
  type GroceryBatch,
  type GroceryLine,
  pickGroceryLine,
  saveGroceryNutrition,
  scanGroceryLine,
} from "./grocery-batch-api.ts";
import type { PantryProducts, StockTargets } from "./pantry-api.ts";
import { Button, Input } from "./shared/ui/index.ts";

type Products = PantryProducts["products"];
type StockTarget = StockTargets["units"][number];

export const text = (data: FormData, name: string) =>
  String(data.get(name) ?? "").trim();
const numeric = (data: FormData, name: string) => Number(text(data, name));

type FieldProps = ComponentProps<typeof Input> & {
  label: string;
  fromReceipt?: boolean;
};

export function Field({ label, fromReceipt, ...input }: FieldProps) {
  const id = useId();
  return (
    <label htmlFor={id} className="grid gap-1 text-sm">
      {label}
      {fromReceipt && <span className="text-xs text-ink-2">From receipt</span>}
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

export const textField = (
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
  pickers,
  saveDisabled = false,
  flag,
  save,
}: {
  title: string;
  submit: string;
  disabled: boolean;
  fields: FieldProps[];
  pickers?: React.ReactNode;
  saveDisabled?: boolean;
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
          if (!disabled && !saveDisabled)
            save(new FormData(event.currentTarget));
        }}
      >
        <fieldset disabled={disabled} className="grid gap-3 sm:grid-cols-2">
          {fields.map((field) => (
            <Field key={field.name} {...field} />
          ))}
          {pickers}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              name={flag.name}
              defaultChecked={flag.checked}
            />{" "}
            {flag.label}
          </label>
        </fieldset>
        <Button disabled={disabled || saveDisabled} variant="secondary">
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

const pendingProductUnavailable = (
  pendingProductId: number | undefined,
  resolvedProduct: Products[number] | undefined,
) =>
  pendingProductId !== undefined &&
  resolvedProduct?.product_id !== pendingProductId;

export function purchaseFields(
  data: FormData,
  intent: GroceryLine["draft"]["stock_intent"],
  changedProduct?: Products[number],
  pendingProductId?: number | "create",
  targets?: {
    unit: StockTarget | null | undefined;
    location: StockTarget | null | undefined;
  },
) {
  const createProduct = pendingProductId === "create";
  if (
    !createProduct &&
    pendingProductUnavailable(pendingProductId, changedProduct)
  )
    return null;
  const name = text(data, "name");
  const unit = text(data, "unit");
  const location = text(data, "location");
  const unitId = targets?.unit
    ? { id: targets.unit.id }
    : targets?.unit !== null && intent?.unit && "id" in intent.unit
      ? intent.unit
      : undefined;
  const locationTarget = targets?.location
    ? { id: targets.location.id }
    : targets?.location !== null
      ? intent?.location
      : undefined;
  const productTarget = intent?.product;
  return {
    name,
    amount: numeric(data, "amount"),
    quantity_per_serving: numeric(data, "quantity_per_serving"),
    purchased_date: text(data, "purchased_date"),
    best_before_date: data.has("never")
      ? "never"
      : text(data, "best_before_date") || null,
    stock_intent: {
      unit: changedProduct
        ? { id: changedProduct.stock_unit.id }
        : (unitId ?? {
            create: {
              name: unit,
              name_plural: text(data, "plural") || unit,
            },
          }),
      product: changedProduct
        ? { id: changedProduct.product_id }
        : !createProduct && productTarget && "id" in productTarget
          ? productTarget
          : { create: { name } },
      location:
        locationTarget && "id" in locationTarget
          ? locationTarget
          : { create: { name: location } },
      stock_unit:
        changedProduct?.stock_unit.name ??
        targets?.unit?.name ??
        (unitId ? intent?.stock_unit : unit),
      binding:
        changedProduct || createProduct ? null : (intent?.binding ?? null),
    },
  };
}

function StockTargetPicker({
  target,
  label,
  choices,
  choice,
  onChange,
}: {
  target: "unit" | "location";
  label: string;
  choices: StockTarget[];
  choice: number | "";
  onChange: (choice: number | "") => void;
}) {
  if (!choices.length && choice === "") return null;
  return (
    <label className="grid gap-1 text-sm">
      {label}
      <select
        value={choice}
        onChange={(event) =>
          onChange(event.target.value === "" ? "" : Number(event.target.value))
        }
      >
        <option value="">Create a {target}</option>
        {choice !== "" && !choices.some(({ id }) => id === choice) && (
          <option value={choice}>Saved {target}</option>
        )}
        {choices.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DraftActions({
  batch,
  line,
  products,
  targets,
  disabled,
  change,
}: {
  batch: GroceryBatch;
  line: GroceryLine;
  products: Products;
  targets: Pick<StockTargets, "units" | "locations">;
  disabled: boolean;
  change: Action;
}) {
  const { draft } = line;
  const intent = draft.stock_intent;
  const serving = draft.label ?? draft.manual_nutrients ?? draft.picked_source;
  const expiry = draft.best_before_date === "never";
  const unitTarget = intent?.unit;
  const locationTarget = intent?.location;
  const productTarget = intent?.product;
  const existingProduct =
    productTarget && "id" in productTarget ? productTarget.id : undefined;
  const [productChoice, setProductChoice] = useState<number | "create">();
  const productId =
    productChoice === "create" ? undefined : (productChoice ?? existingProduct);
  const selected = products.find(({ product_id }) => product_id === productId);
  const pendingProductId =
    productId !== existingProduct ? productId : undefined;
  const changedProduct = pendingProductId === undefined ? undefined : selected;
  const missingProduct = pendingProductUnavailable(
    pendingProductId,
    changedProduct,
  );
  const [unitChoice, setUnitChoice] = useState<number | "">();
  const [locationChoice, setLocationChoice] = useState<number | "">();
  const savedUnit =
    unitTarget && "id" in unitTarget ? unitTarget.id : undefined;
  const savedLocation =
    locationTarget && "id" in locationTarget ? locationTarget.id : undefined;
  const unitChoiceId = unitChoice ?? savedUnit ?? "";
  const locationChoiceId = locationChoice ?? savedLocation ?? "";
  const fixedUnit =
    productId !== undefined && (changedProduct || savedUnit !== undefined);
  const pickedUnit =
    fixedUnit || unitChoice === undefined
      ? undefined
      : unitChoice === ""
        ? null
        : targets.units.find(({ id }) => id === unitChoice);
  const pickedLocation =
    locationChoice === undefined
      ? undefined
      : locationChoice === ""
        ? null
        : targets.locations.find(({ id }) => id === locationChoice);
  const missingTarget =
    (!fixedUnit && typeof unitChoice === "number" && !pickedUnit) ||
    (typeof locationChoice === "number" && !pickedLocation);
  const fromReceipt = (name: string) => line.provenance[name] === "suggestion";
  const saveDetails = (data: FormData) => {
    const fields = purchaseFields(
      data,
      intent,
      changedProduct,
      productChoice === "create" ? "create" : pendingProductId,
      { unit: pickedUnit, location: pickedLocation },
    );
    if (fields)
      change(() => changeGroceryBatch("draft", batch, line, { fields }));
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
        saveDisabled={missingProduct || missingTarget}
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
          ...(fixedUnit || unitChoiceId !== ""
            ? []
            : [
                textField(
                  "unit",
                  "Stock unit",
                  unitTarget && "create" in unitTarget
                    ? unitTarget.create.name
                    : undefined,
                ),
                {
                  ...textField(
                    "plural",
                    "Plural stock unit",
                    unitTarget && "create" in unitTarget
                      ? unitTarget.create.name_plural
                      : undefined,
                  ),
                  required: false,
                },
              ]),
          ...(locationChoiceId !== ""
            ? []
            : [
                textField(
                  "location",
                  "Storage location",
                  locationTarget && "create" in locationTarget
                    ? locationTarget.create.name
                    : undefined,
                ),
              ]),
        ].map((field) => ({
          ...field,
          fromReceipt: fromReceipt(field.name ?? ""),
        }))}
        pickers={
          <>
            {(products.length > 0 ||
              existingProduct !== undefined ||
              missingProduct) && (
              <label className="grid gap-1 text-sm">
                Pantry product
                <select
                  value={productId ?? ""}
                  onChange={(event) =>
                    setProductChoice(
                      event.target.value === ""
                        ? "create"
                        : Number(event.target.value),
                    )
                  }
                >
                  <option value="">Create a product</option>
                  {!!existingProduct &&
                    !products.some(
                      ({ product_id }) => product_id === existingProduct,
                    ) && <option value={existingProduct}>Saved product</option>}
                  {missingProduct && (
                    <option value={pendingProductId}>
                      Selected product unavailable
                    </option>
                  )}
                  {products.map((product) => (
                    <option key={product.product_id} value={product.product_id}>
                      {product.name} ({product.stock_unit.name})
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!fixedUnit && (
              <StockTargetPicker
                target="unit"
                label="Stock unit target"
                choices={targets.units}
                choice={unitChoiceId}
                onChange={setUnitChoice}
              />
            )}
            <StockTargetPicker
              target="location"
              label="Storage location target"
              choices={targets.locations}
              choice={locationChoiceId}
              onChange={setLocationChoice}
            />
          </>
        }
        flag={{ name: "never", label: "No expiry", checked: expiry }}
        save={saveDetails}
      />
      {intent &&
        draft.amount &&
        !line.blockers.includes("amount_needs_confirmation") &&
        line.blockers.includes("stock_unit_needs_confirmation") && (
          <Button
            type="button"
            disabled={disabled}
            onClick={() => change(() => confirmGroceryUnit(batch, line))}
          >
            Confirm {draft.amount} {intent.stock_unit}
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
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={() => change(() => changeGroceryBatch("remove", batch, line))}
      >
        Remove item
      </Button>
    </div>
  );
}
