import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { calendarDayMs, personDayBounds, wallTime } from "../calendar/time.ts";
import { writeTransaction } from "../db.ts";
import { localDay, shiftDay } from "../logging/day.ts";
import { OperationError } from "../operations/registry.ts";
import { listPeople } from "../queries/home-assistant/list-people.ts";
import { addWater } from "../queries/medications/add-water.ts";
import { deleteDose } from "../queries/medications/delete-dose.ts";
import { endRevision } from "../queries/medications/end-revision.ts";
import { insertDose } from "../queries/medications/insert-dose.ts";
import { insertMedication } from "../queries/medications/insert-medication.ts";
import { insertRevision } from "../queries/medications/insert-revision.ts";
import {
  type ListDosesResult,
  listDoses,
} from "../queries/medications/list-doses.ts";
import {
  type ListMedicationsResult,
  listMedications,
} from "../queries/medications/list-medications.ts";
import {
  type ListRevisionsResult,
  listRevisions,
} from "../queries/medications/list-revisions.ts";
import { removeWater } from "../queries/medications/remove-water.ts";
import { replanDose } from "../queries/medications/replan-dose.ts";
import { setHorizon } from "../queries/medications/set-horizon.ts";
import { updateDose } from "../queries/medications/update-dose.ts";
import { updateMedication } from "../queries/medications/update-medication.ts";
import {
  expand,
  hasSlot,
  horizonMs,
  nextMinute,
  nextOccurrence,
  nextSlot,
  readSchedule,
  slotInstant,
  slotKey,
  slotOnDay,
} from "./schedule.ts";

export type PersonDay = { timezone: string; day_start_hour: number };
export type DosePerson = PersonDay & { id: number };
type Schedule = ReturnType<typeof readSchedule>;
type Medication = ListMedicationsResult;
type Revision = ListRevisionsResult;

export function requireMedication(database: Database, id: number) {
  const medication = listMedications(database).find((row) => row.id === id);
  if (!medication) throw new OperationError(404, "not_found");
  return medication;
}

export const tareDay = (instant: string, person: PersonDay) =>
  localDay(instant, person.timezone, person.day_start_hour);

export function covers(revision: Revision, instant: string) {
  return (
    revision.effective_from <= instant &&
    (revision.effective_to === null || instant < revision.effective_to)
  );
}

export function generate(
  database: Database,
  medication: Medication,
  now: string,
) {
  if (!medication.active) return 0;
  const until = new Date(Date.parse(now) + horizonMs).toISOString();
  if (medication.generated_until >= until) return 0;
  let added = 0;
  for (const revision of listRevisions(database, {
    medication_id: medication.id,
  })) {
    for (const slot of expand(revision, medication.generated_until, until)) {
      added += insertDose(database, {
        ...slot,
        public_key: randomUUID(),
        medication_id: medication.id,
        revision_id: revision.id,
        scheduled_at: slot.slot_at,
      }).changes;
    }
  }
  setHorizon(database, { generated_until: until }, { id: medication.id });
  return added;
}

export function latestRevision(revisions: Revision[]) {
  return revisions.reduce<Revision | undefined>(
    (latest, revision) =>
      !latest || revision.id > latest.id ? revision : latest,
    undefined,
  );
}

/** When a dose counts as answered. A stopped skip never does. */
function answeredAt(dose: ListDosesResult) {
  if (dose.status === "taken") return dose.taken_at;
  return dose.skip_reason === "user" ? dose.resolved_at : null;
}

/** Where the current run of interval revisions began, and its last time or N change. */
function intervalStart(revisions: Revision[], current: Revision) {
  let run = current;
  let edited: string | undefined;
  for (;;) {
    const prior = revisions.find(
      (revision) =>
        revision.effective_to === run.effective_from &&
        revision.effective_from < run.effective_from,
    );
    if (!prior || prior.interval_days === null) {
      edited ??= run.effective_from;
      if (!prior) break;
      return { at: run.effective_from, edited, reactivated: false };
    }
    if (prior.times !== run.times || prior.interval_days !== run.interval_days)
      edited ??= run.effective_from;
    run = prior;
  }
  // A gap behind the run means the medication was inactive before it.
  const reactivated = revisions.some(
    (revision) => revision.effective_from < run.effective_from,
  );
  return { at: run.effective_from, edited, reactivated };
}

function intervalSlot(
  person: PersonDay,
  current: Revision,
  revisions: Revision[],
  doses: ListDosesResult[],
) {
  const { times, interval_days } = readSchedule(current);
  const [time] = times;
  if (!time || interval_days === null)
    throw new Error("Invalid medication interval");
  const zone = current.timezone;
  const day = (instant: string) =>
    tareDay(instant, { ...person, timezone: zone });
  const start = intervalStart(revisions, current);
  const [anchor] = doses
    .flatMap((dose) => {
      const at = answeredAt(dose);
      return at ? [{ dose, at }] : [];
    })
    .sort((left, right) => right.at.localeCompare(left.at));

  // With no dose to count from, an edit must not put the slot in the past.
  let slot = nextOccurrence(time, start.edited, zone);
  if (anchor) {
    let from = day(anchor.at);
    if (anchor.dose.status === "skipped" && day(anchor.dose.slot_at) > from)
      from = day(anchor.dose.slot_at);
    let due = shiftDay(from, interval_days);
    if (!start.reactivated && due < day(start.at)) due = day(start.at);
    const planned = slotOnDay(due, time, person.day_start_hour);
    if (!start.reactivated || slotInstant(planned, zone) >= start.at)
      slot = planned;
  }
  const resolved = new Set(
    doses.filter((dose) => dose.status !== "scheduled").map(slotKey),
  );
  while (resolved.has(slotKey(slot))) slot = nextMinute(slot);
  return { ...slot, slot_at: slotInstant(slot, zone) };
}

/** Keeps the one open dose of an active interval medication where the last dose puts it. */
export function planInterval(
  database: Database,
  person: PersonDay,
  medication: Medication,
  now: string,
) {
  if (!medication.active) return false;
  const revisions = listRevisions(database, { medication_id: medication.id });
  const current = revisions.find((revision) => covers(revision, now));
  if (!current || current.interval_days === null) return false;
  const doses = listDoses(database, { medication_id: medication.id });
  const slot = intervalSlot(person, current, revisions, doses);
  const open = doses.find((dose) => dose.status === "scheduled");
  if (!open) {
    const { changes } = insertDose(database, {
      ...slot,
      public_key: randomUUID(),
      medication_id: medication.id,
      revision_id: current.id,
      scheduled_at: slot.slot_at,
    });
    if (changes !== 1) throw new Error("Missing new interval dose");
    return true;
  }
  const unchanged =
    slotKey(open) === slotKey(slot) && open.slot_at === slot.slot_at;
  applySlot(
    database,
    { ...open, slot_date: slot.slot_date, slot_time: slot.slot_time },
    { revision: current, instant: slot.slot_at },
    unchanged ? open.scheduled_at : slot.slot_at,
  );
  return false;
}

export function generateAll(database: Database, now: Date) {
  return writeTransaction(database, () => {
    // Medications belong to the install, so the job uses the first person's day start.
    const [person] = listPeople(database);
    return listMedications(database).reduce((added, medication) => {
      const generated = generate(database, medication, now.toISOString());
      const missing =
        person &&
        !listDoses(database, { medication_id: medication.id }).some(
          (dose) => dose.status === "scheduled",
        );
      const planned =
        missing &&
        planInterval(database, person, medication, now.toISOString());
      return added + generated + Number(Boolean(planned));
    }, 0);
  });
}

function append(
  database: Database,
  medication_id: number,
  effective_from: string,
  timezone: string,
  schedule: Schedule,
  effective_to: string | null = null,
) {
  const revision = insertRevision(database, {
    medication_id,
    effective_from,
    effective_to,
    timezone,
    days: JSON.stringify(schedule.days),
    times: JSON.stringify(schedule.times),
    interval_days: schedule.interval_days,
  });
  if (!revision) throw new Error("Missing medication revision");
  return revision;
}

function cancelPending(database: Database, revisions: Revision[], now: string) {
  for (const revision of revisions) {
    if (
      revision.effective_from > now &&
      revision.effective_to !== revision.effective_from
    )
      endRevision(
        database,
        { effective_to: revision.effective_from },
        revision,
      );
  }
}

function plannedSlot(
  plans: Revision[],
  dose: ListDosesResult,
  eligible: (instant: string) => boolean = () => true,
) {
  for (const revision of plans) {
    if (!hasSlot(revision, dose)) continue;
    const instant = slotInstant(dose, revision.timezone);
    if (covers(revision, instant) && eligible(instant))
      return { revision, instant };
  }
}

function retainsSlotAtCutover(
  revision: Revision,
  dose: ListDosesResult,
  start: string,
) {
  return (
    revision.effective_from === start &&
    hasSlot(revision, dose) &&
    slotInstant(dose, revision.timezone) <= start
  );
}

function applySlot(
  database: Database,
  dose: ListDosesResult,
  slot: { revision: Revision; instant: string },
  scheduled_at: string,
) {
  const timing = {
    revision_id: slot.revision.id,
    slot_date: dose.slot_date,
    slot_time: dose.slot_time,
    slot_at: slot.instant,
    scheduled_at,
  };
  if (replanDose(database, timing, dose).changes !== 1)
    throw new Error("Missing scheduled dose during replanning");
  return { ...dose, ...timing };
}

export function undoDose(
  database: Database,
  person: DosePerson,
  medication: Medication,
  dose: ListDosesResult,
  now: string,
) {
  if (!medication.active) throw new OperationError(409, "medication_inactive");
  if (dose.status !== "taken" && dose.skip_reason !== "user")
    throw new OperationError(409, "invalid_dose_state");
  if (!dose.resolved_at) throw new Error("Missing dose resolution time");
  const elapsed = Date.parse(now) - Date.parse(dose.resolved_at);
  if (elapsed < 0 || elapsed > calendarDayMs)
    throw new OperationError(409, "undo_expired");
  const current = listRevisions(database, {
    medication_id: medication.id,
  }).find((revision) => covers(revision, now));
  const interval =
    current && current.interval_days !== null ? current : undefined;
  if (interval) {
    const doses = listDoses(database, { medication_id: medication.id });
    const answered = answeredAt(dose) ?? "";
    if (doses.some((other) => (answeredAt(other) ?? "") > answered))
      throw new OperationError(409, "invalid_dose_state");
    for (const other of doses)
      if (other.status === "scheduled") deleteDose(database, other);
  }
  moveWater(
    database,
    person.id,
    [[dose.water_day, dose.water_ml === null ? null : -dose.water_ml]],
    now,
  );
  const reopened = changeDose(
    database,
    dose,
    "scheduled",
    null,
    null,
    dose.slot_at,
  );
  if (!interval) return reopened;
  return applySlot(
    database,
    reopened,
    { revision: interval, instant: reopened.slot_at },
    reopened.slot_at,
  );
}

/** Drops future open doses and marks past ones stopped. */
function closeOpenDoses(
  database: Database,
  medication_id: number,
  now: string,
  keep?: number,
) {
  for (const dose of listDoses(database, { medication_id })) {
    if (dose.status !== "scheduled" || dose.id === keep) continue;
    if (dose.slot_at > now) deleteDose(database, dose);
    else
      changeDose(
        database,
        dose,
        "skipped",
        null,
        "stopped",
        dose.scheduled_at,
        now,
      );
  }
}

function replan(
  database: Database,
  medication: Medication,
  start: string,
  plans: Revision[],
  timezoneEdit: boolean,
) {
  for (const dose of listDoses(database, { medication_id: medication.id })) {
    if (
      dose.status !== "scheduled" ||
      dose.slot_at < start ||
      (timezoneEdit && dose.slot_at === start)
    )
      continue;
    const match = plannedSlot(
      plans,
      dose,
      (instant) => !timezoneEdit || instant > start,
    );
    if (match) {
      const snoozed =
        match.instant === dose.slot_at && dose.scheduled_at > dose.slot_at;
      const next = snoozed && nextSlot(plans, match.instant, dose);
      const keepSnooze = snoozed && (!next || dose.scheduled_at < next.slot_at);
      applySlot(
        database,
        dose,
        match,
        keepSnooze ? dose.scheduled_at : match.instant,
      );
    } else if (
      !timezoneEdit ||
      !plans.some((revision) => retainsSlotAtCutover(revision, dose, start))
    ) {
      deleteDose(database, dose);
    }
  }
}

export function editDaySettings(
  database: Database,
  person: PersonDay,
  previous: PersonDay,
  now: string,
) {
  for (const medication of listMedications(database)) {
    if (!medication.active) continue;
    generate(database, medication, now);
    const revisions = listRevisions(database, { medication_id: medication.id });
    const current = revisions.find((revision) => covers(revision, now));
    if (!current) throw new Error("Missing current medication revision");
    const pending = revisions.find(
      (revision) =>
        revision.effective_to === null && revision.effective_from > now,
    );
    if (!pending && current.timezone === person.timezone) continue;
    cancelPending(database, revisions, now);
    endRevision(database, { effective_to: now }, current);
    if (current.interval_days !== null) {
      const revision = append(
        database,
        medication.id,
        now,
        person.timezone,
        readSchedule(current),
      );
      for (const dose of listDoses(database, {
        medication_id: medication.id,
      })) {
        if (dose.status !== "scheduled") continue;
        const instant = slotInstant(dose, person.timezone);
        applySlot(database, dose, { revision, instant }, instant);
      }
      continue;
    }
    const pendingStart =
      pending &&
      personDayBounds(
        tareDay(pending.effective_from, previous),
        person.timezone,
        person.day_start_hour,
      ).start.toISOString();
    const rebased = pendingStart && pendingStart > now ? pendingStart : null;
    const plans = [
      append(
        database,
        medication.id,
        now,
        person.timezone,
        readSchedule(pending && !rebased ? pending : current),
        rebased,
      ),
    ];
    if (pending && rebased)
      plans.push(
        append(
          database,
          medication.id,
          rebased,
          person.timezone,
          readSchedule(pending),
        ),
      );
    replan(database, medication, now, plans, true);
    generate(database, { ...medication, generated_until: now }, now);
  }
}

export type SaveInput = Partial<Pick<Schedule, "days" | "times">> & {
  every_days?: number;
  id?: number;
  name?: string;
  active?: boolean;
  late_after_minutes?: number;
  water_ml?: number | null;
  next_day_food_id?: number | null;
};

export function saveMedication(
  database: Database,
  person: PersonDay,
  now: string,
  input: SaveInput,
) {
  const stored =
    input.id === undefined ? undefined : requireMedication(database, input.id);
  const name = input.name ?? stored?.name;
  const active = Number(input.active ?? Boolean(stored?.active ?? 1));
  const late_after_minutes =
    input.late_after_minutes ?? stored?.late_after_minutes ?? 60;
  const water_ml =
    input.water_ml === undefined ? (stored?.water_ml ?? null) : input.water_ml;
  const next_day_food_id =
    input.next_day_food_id === undefined
      ? (stored?.next_day_food_id ?? null)
      : input.next_day_food_id;
  const revisions = stored
    ? listRevisions(database, { medication_id: stored.id })
    : [];
  const latest = latestRevision(revisions);
  const previous = latest && readSchedule(latest);
  const interval_days = input.days
    ? null
    : (input.every_days ?? previous?.interval_days ?? null);
  const days = interval_days === null ? (input.days ?? previous?.days) : [];
  const times = input.times ?? previous?.times;
  if (!name || !days || !times || (input.days && input.every_days))
    throw new OperationError(400, "invalid_request");
  const schedule = {
    days: [...new Set(days)].sort(),
    times: [...new Set(times)].sort(),
    interval_days,
  };
  if (
    interval_days === null ? !schedule.days.length : schedule.times.length > 1
  )
    throw new OperationError(400, "invalid_request");
  const data = {
    name,
    active,
    late_after_minutes,
    water_ml,
    next_day_food_id,
  };
  if (!stored) {
    const medication = insertMedication(database, {
      ...data,
      generated_until: now,
    });
    if (!medication) throw new Error("Missing new medication");
    append(
      database,
      medication.id,
      now,
      person.timezone,
      schedule,
      active ? null : now,
    );
    generate(database, medication, now);
    planInterval(database, person, medication, now);
    return medication.id;
  }

  let generated_until = stored.generated_until;
  generate(database, stored, now);
  if (stored.active)
    generated_until = requireMedication(database, stored.id).generated_until;
  const changed = JSON.stringify(schedule) !== JSON.stringify(previous);
  if (!active && (stored.active || changed)) {
    cancelPending(database, revisions, now);
    const current = revisions.find((revision) => covers(revision, now));
    if (current) endRevision(database, { effective_to: now }, current);
    append(database, stored.id, now, person.timezone, schedule, now);
    if (stored.active) closeOpenDoses(database, stored.id, now);
  } else if (active && !stored.active) {
    append(database, stored.id, now, person.timezone, schedule);
    generated_until = now;
  } else if (
    active &&
    changed &&
    (interval_days !== null || previous?.interval_days != null)
  ) {
    // Interval edits apply now, so no interval revision is ever pending.
    cancelPending(database, revisions, now);
    const current = revisions.find((revision) => covers(revision, now));
    if (!current) throw new Error("Missing current medication revision");
    endRevision(database, { effective_to: now }, current);
    const next = append(database, stored.id, now, person.timezone, schedule);
    if (interval_days === null) {
      closeOpenDoses(database, stored.id, now);
      generated_until = now;
    } else if (current.interval_days === null) {
      const doses = listDoses(database, { medication_id: stored.id });
      const slot = intervalSlot(
        person,
        next,
        listRevisions(database, { medication_id: stored.id }),
        doses,
      );
      const adopted = doses.find(
        (dose) =>
          dose.status === "scheduled" && slotKey(dose) === slotKey(slot),
      );
      closeOpenDoses(database, stored.id, now, adopted?.id);
    }
  } else if (active && changed) {
    const day = tareDay(now, person);
    let next = personDayBounds(
      day,
      person.timezone,
      person.day_start_hour,
    ).end.toISOString();
    if (next <= now) {
      const wallNow = wallTime(new Date(now), person.timezone).getTime();
      const wallBoundary = Date.parse(
        `${shiftDay(day, 1)}T${String(person.day_start_hour).padStart(2, "0")}:00:00.000Z`,
      );
      next = new Date(Date.parse(now) + wallBoundary - wallNow).toISOString();
    }
    cancelPending(database, revisions, now);
    const current = revisions.find((revision) => covers(revision, now));
    if (!current) throw new Error("Missing current medication revision");
    endRevision(database, { effective_to: next }, current);
    const plan = append(database, stored.id, next, person.timezone, schedule);
    replan(database, stored, next, [plan], false);
    generated_until = next;
  }
  const medication = { id: stored.id, ...data, generated_until };
  updateMedication(database, medication, medication);
  generate(database, medication, now);
  if (changed || !stored.active)
    planInterval(database, person, medication, now);
  return medication.id;
}

export function changeDose(
  database: Database,
  dose: ListDosesResult,
  status: "scheduled" | "taken" | "skipped",
  taken_at: string | null = null,
  skip_reason: "user" | "stopped" | null = null,
  scheduled_at = dose.scheduled_at,
  resolved_at: string | null = null,
  water_ml: number | null = null,
  water_day: string | null = null,
) {
  const [updated] = updateDose(
    database,
    {
      status,
      taken_at,
      skip_reason,
      scheduled_at,
      resolved_at,
      water_ml,
      water_day,
    },
    dose,
  );
  if (!updated) throw new Error("Missing updated dose");
  return updated;
}

/** Nets each day's change first, so a same-day replace cannot be inflated by the floor at zero. */
function moveWater(
  database: Database,
  userId: number,
  changes: [day: string | null, amount: number | null][],
  now: string,
) {
  const net = new Map<string, number>();
  for (const [day, amount] of changes)
    if (day !== null && amount !== null)
      net.set(day, (net.get(day) ?? 0) + amount);
  for (const [day, amount] of net) {
    const owner = { user_id: userId, day };
    if (amount > 0) addWater(database, { ...owner, amount, updated_at: now });
    else if (amount < 0)
      removeWater(database, { amount: -amount, updated_at: now }, owner);
  }
}

/** The only path that marks a dose taken; its water lands on the Tare day of takenAt in the same transaction. */
export function recordTakenDose(
  database: Database,
  person: DosePerson,
  medication: Medication,
  dose: ListDosesResult,
  takenAt: string,
  now: string,
) {
  const water_day =
    medication.water_ml === null ? null : tareDay(takenAt, person);
  moveWater(
    database,
    person.id,
    [
      [dose.water_day, dose.water_ml === null ? null : -dose.water_ml],
      [water_day, medication.water_ml],
    ],
    now,
  );
  const taken = changeDose(
    database,
    dose,
    "taken",
    takenAt,
    null,
    dose.scheduled_at,
    dose.status === "taken" ? dose.resolved_at : now,
    medication.water_ml,
    water_day,
  );
  planInterval(database, person, medication, now);
  return taken;
}
