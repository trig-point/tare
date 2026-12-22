import type { Database } from "better-sqlite3";
import { z } from "zod";
import { calendarDayMs, personDayBounds } from "../calendar/time.ts";
import { shiftDay } from "../logging/day.ts";
import {
  type ListDosesResult,
  listDoses,
} from "../queries/medications/list-doses.ts";
import {
  type ListHoldsResult,
  listHolds,
} from "../queries/medications/list-holds.ts";
import {
  type ListMedicationsResult,
  listMedications,
} from "../queries/medications/list-medications.ts";
import {
  type ListRevisionsResult,
  listRevisions,
} from "../queries/medications/list-revisions.ts";
import { nextSlot, slotInstant, slotKey, slotOnDay } from "./schedule.ts";
import { latestRevision, type PersonDay, tareDay } from "./store.ts";

const instant = z.iso.datetime();
export const holdSchema = z.strictObject({
  id: z.number(),
  medication_id: z.number(),
  from_date: z.iso.date(),
  to_date: z.iso.date(),
});
const state = z.enum(["scheduled", "due", "late", "held", "taken", "skipped"]);
export const doseSchema = z.strictObject({
  id: z.number(),
  public_key: z.string(),
  medication_id: z.number(),
  slot_date: z.iso.date(),
  slot_time: z.string(),
  slot_at: instant,
  scheduled_at: instant,
  status: state,
  taken_at: instant.nullable(),
  skip_reason: z.enum(["user", "stopped"]).nullable(),
});
const nextSchema = z.strictObject({
  id: z.number().nullable(),
  public_key: z.string().nullable(),
  scheduled_at: instant,
  status: z.enum(["scheduled", "due", "late"]),
});
export const medicationSchema = z.strictObject({
  id: z.number(),
  name: z.string(),
  active: z.boolean(),
  late_after_minutes: z.number(),
  water_ml: z.number().nullable(),
  next_day_food_id: z.number().nullable(),
  every_days: z.number().nullable(),
  status: z
    .strictObject({
      next_dose: nextSchema.nullable(),
      late_count: z.number(),
      active_holds: z.array(holdSchema),
    })
    .nullable(),
});

function holdsOn(holds: ListHoldsResult[], day: string) {
  return holds.filter((hold) => hold.from_date <= day && day <= hold.to_date);
}

/**
 * An open interval dose waits out any hold on or after its day, then is due at its
 * slot time on the first day after, not at the day start.
 */
function holdOpenDose(
  dose: ListDosesResult,
  holds: ListHoldsResult[],
  person: PersonDay,
  now: string,
) {
  const later = tareDay(
    now > dose.scheduled_at ? now : dose.scheduled_at,
    person,
  );
  if (holdsOn(holds, later).length)
    return { held: true, at: dose.scheduled_at };
  const from = tareDay(dose.scheduled_at, person);
  const ended = holds
    .filter(
      (hold) =>
        hold.from_date <= hold.to_date &&
        hold.from_date <= later &&
        hold.to_date >= from,
    )
    .map((hold) => hold.to_date)
    .sort()
    .at(-1);
  if (!ended) return { held: false, at: dose.scheduled_at };
  const resumed = slotInstant(
    slotOnDay(shiftDay(ended, 1), dose.slot_time, person.day_start_hour),
    person.timezone,
  );
  return {
    held: false,
    at: resumed > dose.scheduled_at ? resumed : dose.scheduled_at,
  };
}

export function readDose(
  dose: ListDosesResult,
  medication: ListMedicationsResult,
  { holds, intervals }: { holds: ListHoldsResult[]; intervals: Set<number> },
  person: PersonDay,
  now: string,
) {
  const {
    revision_id: _revision,
    resolved_at: _resolution,
    water_ml: _water,
    water_day: _waterDay,
    ...publicDose
  } = dose;
  let status = state.parse(dose.status);
  let { scheduled_at } = dose;
  if (status === "scheduled") {
    const open = intervals.has(dose.revision_id)
      ? holdOpenDose(dose, holds, person, now)
      : {
          held: holdsOn(holds, tareDay(scheduled_at, person)).length > 0,
          at: scheduled_at,
        };
    scheduled_at = open.at;
    if (open.held) status = "held";
    else if (
      Date.parse(scheduled_at) + medication.late_after_minutes * 60_000 <=
      Date.parse(now)
    )
      status = "late";
    else if (scheduled_at <= now) status = "due";
  }
  return { ...publicDose, scheduled_at, status };
}

function upcomingPlan(
  revisions: ListRevisionsResult[],
  doses: ListDosesResult[],
  holds: ListHoldsResult[],
  person: PersonDay,
  after: string,
) {
  const occupied = new Set(doses.map(slotKey));
  let cursor = after;
  let exclude: Parameters<typeof slotKey>[0] | undefined;
  for (;;) {
    const slot = nextSlot(revisions, cursor, exclude);
    if (!slot) return null;
    const held = holdsOn(holds, tareDay(slot.slot_at, person));
    if (held[0]) {
      const through = held.reduce(
        (latest, hold) => (hold.to_date > latest ? hold.to_date : latest),
        held[0].to_date,
      );
      if (through >= "9999-12-16") return null;
      exclude = undefined;
      const start = personDayBounds(
        shiftDay(through, 1),
        person.timezone,
        person.day_start_hour,
      ).start;
      cursor = new Date(start.getTime() - 1).toISOString();
    } else if (occupied.has(slotKey(slot))) {
      cursor = slot.slot_at;
      exclude = slot;
    } else {
      return {
        id: null,
        public_key: null,
        scheduled_at: slot.slot_at,
        status: "scheduled" as const,
      };
    }
  }
}

export function readMedication(
  database: Database,
  medication: ListMedicationsResult,
  person: PersonDay,
  now: string,
  rows?: ReturnType<typeof medicationRows>,
) {
  const { id, name, active, late_after_minutes, water_ml, next_day_food_id } =
    medication;
  const revisions = listRevisions(database, { medication_id: id });
  const every_days = latestRevision(revisions)?.interval_days ?? null;
  const base = {
    id,
    name,
    active: Boolean(active),
    late_after_minutes,
    water_ml,
    next_day_food_id,
    every_days,
  };
  if (!active) return { ...base, status: null };
  const stored = rows ?? medicationRows(database, id);
  const { holds, doses } = stored;
  const views = doses.map((dose) =>
    readDose(dose, medication, stored, person, now),
  );
  const cutoff = new Date(Date.parse(now) - calendarDayMs).toISOString();
  const due = views.findLast(
    (dose) =>
      (dose.status === "due" || dose.status === "late") &&
      dose.scheduled_at >= cutoff,
  );
  // An interval has one open dose, shown however old it is and hidden while held.
  const upcoming =
    every_days === null
      ? (due ?? views.find((dose) => dose.status === "scheduled"))
      : views.find(
          (dose) => !["taken", "skipped", "held"].includes(dose.status),
        );
  const next = upcoming
    ? {
        id: upcoming.id,
        public_key: upcoming.public_key,
        scheduled_at: upcoming.scheduled_at,
        status: upcoming.status,
      }
    : every_days === null
      ? upcomingPlan(revisions, doses, holds, person, now)
      : null;
  return {
    ...base,
    status: {
      next_dose: next,
      late_count: views.filter((dose) => dose.status === "late").length,
      active_holds: holdsOn(holds, tareDay(now, person)),
    },
  };
}

export function medicationRows(database: Database, medicationId: number) {
  return {
    holds: listHolds(database, { medication_id: medicationId }),
    doses: listDoses(database, { medication_id: medicationId }),
    intervals: new Set(
      listRevisions(database, { medication_id: medicationId })
        .filter((revision) => revision.interval_days !== null)
        .map((revision) => revision.id),
    ),
  };
}

export function dosesOnDay(
  doses: ListDosesResult[],
  person: PersonDay,
  day: string,
) {
  return doses.filter(
    (dose) => tareDay(dose.taken_at ?? dose.scheduled_at, person) === day,
  );
}

export function readDayDoses(
  database: Database,
  person: PersonDay,
  day: string,
  now: string,
) {
  return listMedications(database).flatMap((medication) => {
    const rows = medicationRows(database, medication.id);
    return dosesOnDay(rows.doses, person, day).map((dose) =>
      readDose(dose, medication, rows, person, now),
    );
  });
}
