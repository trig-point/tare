import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { holidayDefaultKcal } from "../../../packages/engine/src/days/holiday-total.ts";
import { markHoliday, unmarkHoliday } from "./days-api.ts";
import { Button, Input } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";

export function HolidayAction({
  day,
  holiday,
  online,
  refresh,
}: {
  day: string;
  holiday: boolean;
  online: boolean;
  refresh: () => Promise<void>;
}) {
  const [total, setTotal] = useState<string>();
  const change = useMutation({
    networkMode: "always",
    mutationFn: async (kcal: number | null) => {
      if (!online || !navigator.onLine) throw new Error("Offline");
      await (kcal === null ? unmarkHoliday(day) : markHoliday(day, kcal));
    },
    onSuccess: async () => {
      setTotal(undefined);
      await refresh();
    },
  });
  const disabled = !online || change.isPending;
  return (
    <div className="pt-4">
      {holiday ? (
        <div className="flex items-center justify-between gap-3">
          <strong>Holiday</strong>
          <Button
            type="button"
            variant="ghost"
            className={press}
            aria-label="Undo holiday"
            disabled={disabled}
            onClick={() => change.mutate(null)}
          >
            Undo
          </Button>
        </div>
      ) : total === undefined ? (
        <Button
          type="button"
          variant="outline"
          className={press}
          disabled={!online}
          onClick={() => setTotal(String(holidayDefaultKcal))}
        >
          Holiday
        </Button>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            change.mutate(Number(total));
          }}
        >
          <label htmlFor="holiday-total">
            Total kcal
            <Input
              id="holiday-total"
              type="number"
              min="1"
              max="20000"
              step="any"
              required
              value={total}
              disabled={disabled}
              onChange={(event) => setTotal(event.target.value)}
            />
          </label>
          <div className="flex gap-2">
            <Button type="submit" className={press} disabled={disabled}>
              Save
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={press}
              onClick={() => setTotal(undefined)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      {change.isError && (
        <p role="alert" className="m-0 mt-2">
          {holiday ? "Couldn’t undo" : "Couldn’t save"}
        </p>
      )}
    </div>
  );
}
