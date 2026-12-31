import { Plus, Trash2 } from "lucide-react";
import { type ReactNode, useId } from "react";
import { blankSet, loadUnit, type SetRow } from "./health-api.ts";
import { Button, cn, Input } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";

export function Field({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={cn("body-field", className)}>
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

export function SetFields({
  rows,
  setRows,
  disabled,
}: {
  rows: SetRow[];
  setRows: (rows: SetRow[]) => void;
  disabled: boolean;
}) {
  const change = (index: number, update: Partial<SetRow>) =>
    setRows(
      rows.map((row, position) =>
        position === index ? { ...row, ...update } : row,
      ),
    );
  return (
    <fieldset className="body-sets">
      <legend>Sets</legend>
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
        <div key={index} className="body-set">
          <Field label="Exercise" className="exercise">
            {(id) => (
              <Input
                id={id}
                required
                maxLength={80}
                value={row.exercise}
                disabled={disabled}
                onChange={(event) =>
                  change(index, { exercise: event.target.value })
                }
              />
            )}
          </Field>
          <Field label="Reps">
            {(id) => (
              <Input
                id={id}
                type="number"
                inputMode="numeric"
                min="0"
                step="1"
                className="numeric"
                value={row.reps}
                disabled={disabled}
                onChange={(event) =>
                  change(index, { reps: event.target.value })
                }
              />
            )}
          </Field>
          <Field label="Load">
            {(id) => (
              <Input
                id={id}
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                className="numeric"
                value={row.load}
                disabled={disabled}
                onChange={(event) =>
                  change(index, { load: event.target.value })
                }
              />
            )}
          </Field>
          <Field label="Unit">
            {(id) => (
              <select
                id={id}
                value={row.load_unit}
                disabled={disabled}
                onChange={(event) =>
                  change(index, {
                    load_unit: loadUnit(event.target.value),
                  })
                }
              >
                <option value="kg">kg</option>
                <option value="lb">lb</option>
                <option value="pin">pin</option>
              </select>
            )}
          </Field>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove set ${index + 1}`}
            className={cn("self-end", press)}
            disabled={disabled}
            onClick={() =>
              setRows(rows.filter((_row, position) => position !== index))
            }
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        className={press}
        disabled={disabled || rows.length >= maxSets}
        onClick={() => setRows([...rows, blankSet()])}
      >
        <Plus />
        Add set
      </Button>
    </fieldset>
  );
}

const maxSets = 40;
