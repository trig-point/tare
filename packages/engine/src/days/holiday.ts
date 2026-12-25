import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { personDayBounds } from "../calendar/time.ts";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { localDay } from "../logging/day.ts";
import { type Clock, insertIntake } from "../logging/intake.ts";
import { numbersFrom } from "../logging/schemas.ts";
import { noSlot } from "../plan/slots.ts";
import { deleteFirstFoodTime } from "../queries/delete-first-food-time.ts";
import { deleteIntake } from "../queries/delete-intake.ts";
import { saveHoliday } from "../queries/save-holiday.ts";
import { selectHoliday } from "../queries/select-holiday.ts";
import { selectIntakeByClient } from "../queries/select-intake-by-client.ts";
import { updateIntake } from "../queries/update-intake.ts";
import { ledgerTotals, readLedger } from "./ledger.ts";

const entryName = "Holiday";
type Entry = NonNullable<ReturnType<typeof selectIntakeByClient>>;

export function isHoliday(database: Database, personId: number, day: string) {
  const stored = selectHoliday(database, { user_id: personId, day });
  return (stored?.holiday_kcal ?? null) !== null;
}

/** False once a person has typed into the entry or moved it, so it is never deleted. */
function asWritten(entry: Entry, day: string, addedKcal: number | null) {
  return (
    entry.day === day &&
    entry.name === entryName &&
    entry.kcal === addedKcal &&
    entry.provenance === "estimated" &&
    !entry.eating_out &&
    [
      entry.protein_g,
      entry.carbs_g,
      entry.fat_g,
      entry.fiber_g,
      entry.kcal_low,
      entry.kcal_high,
      entry.source,
      entry.portion_note,
    ].every((value) => value === null)
  );
}

function readMark(database: Database, personId: number, day: string) {
  const stored = selectHoliday(database, { user_id: personId, day });
  const clientId = stored?.holiday_client_id ?? null;
  return {
    kcal: stored?.holiday_kcal ?? null,
    addedKcal: stored?.holiday_added_kcal ?? null,
    entry: clientId
      ? selectIntakeByClient(database, {
          user_id: personId,
          client_id: clientId,
        })
      : null,
  };
}

function eatenAt(person: Person, day: string, clock: Clock) {
  const now = clock.now().toISOString();
  if (localDay(now, person.timezone, person.day_start_hour) === day) return now;
  const { start } = personDayBounds(
    day,
    person.timezone,
    person.day_start_hour,
  );
  return new Date(start.getTime() + 8 * 3_600_000).toISOString();
}

export function markHoliday(
  scope: WriteScope,
  person: Person,
  day: string,
  kcal: number,
  clock: Clock,
) {
  const database = scopeDatabase(scope);
  const mark = readMark(database, person.id, day);
  // A repeated request must not resize the entry around food logged since.
  if (mark.kcal === kcal) return;
  let entry: Entry | null = mark.entry;
  let addedKcal = mark.addedKcal;
  const others = ledgerTotals(
    readLedger(database, person.id, day).entries.filter(
      (row) => row.id !== entry?.id,
    ),
  ).kcal.known_subtotal;
  const difference = kcal - others;
  if (!entry) {
    addedKcal = difference > 0 ? difference : null;
    if (difference > 0) {
      const inserted = insertIntake(
        scope,
        person,
        {
          client_id: `holiday:${randomUUID()}`,
          name: entryName,
          numbers: numbersFrom({ kcal: difference }),
          claim: {},
          eaten_at: eatenAt(person, day, clock),
        },
        clock,
        "suppress",
      ).entry;
      // Tare's own entry is not food eaten before the morning weigh-in.
      deleteFirstFoodTime(database, {
        user_id: person.id,
        day,
        created_at: inserted.created_at,
      });
      // An estimate for the whole day must not fill a planned meal's slot.
      entry = { ...inserted, ...noSlot };
      updateIntake(database, entry, { user_id: person.id, id: entry.id });
    }
  } else if (entry.day === day && difference > 0) {
    // Any update reopens a signed-off day, so an unchanged entry is not written.
    if (
      entry.kcal !== difference ||
      entry.kcal_low !== null ||
      entry.kcal_high !== null
    )
      // Only the calories change, so a name or macros typed onto the entry stay.
      updateIntake(
        database,
        {
          ...entry,
          kcal: difference,
          kcal_low: null,
          kcal_high: null,
          updated_at: clock.now().toISOString(),
        },
        { user_id: person.id, id: entry.id },
      );
    addedKcal = difference;
  } else if (asWritten(entry, day, addedKcal)) {
    deleteIntake(database, { user_id: person.id, id: entry.id });
    entry = null;
    addedKcal = null;
  }
  saveHoliday(database, {
    user_id: person.id,
    day,
    holiday_kcal: kcal,
    holiday_client_id: entry?.client_id ?? null,
    holiday_added_kcal: addedKcal,
  });
}

export function unmarkHoliday(scope: WriteScope, person: Person, day: string) {
  const database = scopeDatabase(scope);
  const mark = readMark(database, person.id, day);
  if (mark.kcal === null) return;
  let { entry, addedKcal } = mark;
  if (entry && asWritten(entry, day, addedKcal)) {
    deleteIntake(database, { user_id: person.id, id: entry.id });
    entry = null;
  }
  // A kept entry stays linked, so marking again cannot add a second one.
  saveHoliday(database, {
    user_id: person.id,
    day,
    holiday_kcal: null,
    holiday_client_id: entry?.client_id ?? null,
    holiday_added_kcal: entry ? addedKcal : null,
  });
}
