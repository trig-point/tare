import { z as zod } from "zod";
import { type ScheduleDocument, trainingWeekLabel } from "./schedule.ts";

export const proposalLine = zod.strictObject({
  movement: zod.string(),
  action: zod.enum(["add", "hold", "fill"]),
  from: zod.string().nullable(),
  to: zod.string().nullable(),
  reason: zod.string(),
  note: zod.string().nullable(),
  rir: zod.number().int().nullable(),
});
export const proposal = zod.strictObject({
  status: zod.enum(["pending", "approved", "dismissed"]),
  lines: zod.array(proposalLine),
});
export type Proposal = zod.output<typeof proposal>;
export type ProposalLine = zod.output<typeof proposalLine>;

type PlannedMovement =
  ScheduleDocument["sessions"][string]["movements"][number];
export type LoggedSet = {
  exercise: string;
  set_type: string;
  reps: number | null;
  load: number | null;
  load_unit: string | null;
  rir_low: number | null;
};

const unitSteps = { pin: 1, lb: 5, kg: 2.5 } as const;
const noteGuard = /\b(?:stop|hold|stay|max|until|only)\b/i;
// One number and one unit, then qualifiers such as "per hand" that carry no digits.
const loadPattern =
  /^(?:(pin(?:ned)?)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(kgs?|lbs?|pin)?)(?=\s|\/|$)(.*)$/di;

const nameKey = (name: string) => name.trim().toLowerCase();
const plain = (value: number) => String(Math.round(value * 100) / 100);

function parseLoad(text: string) {
  const match = loadPattern.exec(text);
  const span = match?.indices?.[2] ?? match?.indices?.[3];
  const named = match?.[1]
    ? "pin"
    : match?.[4]?.toLowerCase().replace(/s$/, "");
  const unit = (["kg", "lb", "pin"] as const).find((unit) => unit === named);
  if (!match || !span || !unit || /\d/.test(match[5] ?? "")) return null;
  return {
    unit,
    amount: Number(text.slice(span[0], span[1])),
    withAmount: (amount: number) =>
      `${text.slice(0, span[0])}${plain(amount)}${text.slice(span[1])}`,
  };
}

function isPlaceholder(text: string) {
  return (
    /^find\s+in[-\s]?session/i.test(text) ||
    (!/\d/.test(text) && /^pin(?!\p{L})/iu.test(text))
  );
}

function topOfRange(reps: string) {
  const match = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(reps);
  return match ? Number(match[2] ?? match[1]) : null;
}

const loggedLoad = (set: LoggedSet) =>
  set.load_unit === "pin"
    ? `pin ${plain(set.load ?? 0)}`
    : `${plain(set.load ?? 0)} ${set.load_unit}`;

function lineFor(
  planned: PlannedMovement,
  working: LoggedSet[],
  deload: boolean,
): ProposalLine {
  const text = planned.load?.trim() ?? null;
  const rirText = /^\s*(\d+)/.exec(planned.rir ?? "")?.[1];
  const rir = rirText === undefined ? null : Number(rirText);
  const base = {
    movement: planned.name.trim(),
    from: text,
    note: planned.note ?? null,
    rir,
  };
  const hold = (reason: string): ProposalLine => ({
    ...base,
    action: "hold",
    to: null,
    reason,
  });
  if (deload) return hold("Deload");
  if (!text) return hold("No planned load");
  if (isPlaceholder(text)) {
    const last = working.findLast((set) => set.load !== null);
    if (!last) return hold("No load logged");
    const to = loggedLoad(last);
    return { ...base, action: "fill", to, reason: `Logged ${to}` };
  }
  const load = parseLoad(text);
  if (!load) return hold(`Can't read load "${text}"`);
  const top = topOfRange(planned.reps);
  if (top === null) return hold(`Can't read reps "${planned.reps}"`);
  if (working.length < planned.sets)
    return hold(`${working.length} of ${planned.sets} sets logged`);
  if (working.some((set) => (set.reps ?? 0) < top))
    return hold(`A set fell short of ${top} reps`);
  if (
    working.some(
      (set) =>
        set.load === null ||
        set.load_unit !== load.unit ||
        set.load < load.amount,
    )
  )
    return hold(`A set was not at ${text}`);
  if (
    rir !== null &&
    working.some((set) => set.rir_low !== null && set.rir_low < rir)
  )
    return hold(`A set was below RIR ${rir}`);
  if (planned.note && noteGuard.test(planned.note))
    return hold(`Note says "${planned.note}"`);
  // The owner often lifts above plan; step from the lowest load used so the proposal never drops below plan.
  const lowest = Math.min(...working.map((set) => set.load ?? load.amount));
  return {
    ...base,
    action: "add",
    to: load.withAmount(lowest + unitSteps[load.unit]),
    reason: `${working.length} sets hit ${top} reps at ${lowest === load.amount ? text : `${plain(lowest)} ${load.unit}`}`,
  };
}

/** One line per scheduled movement that has logged working sets; other set types are not evidence. */
export function proposeLoads(
  movements: PlannedMovement[],
  sets: LoggedSet[],
  deload: boolean,
): ProposalLine[] {
  const working = Map.groupBy(
    sets.filter((set) => set.set_type === "working"),
    (set) => nameKey(set.exercise),
  );
  const seen = new Set<string>();
  return movements.flatMap((planned) => {
    const key = nameKey(planned.name);
    const logged = working.get(key);
    if (!logged || seen.has(key)) return [];
    seen.add(key);
    const count = movements.filter(
      (other) => nameKey(other.name) === key,
    ).length;
    if (count > 1)
      return [
        {
          movement: planned.name.trim(),
          action: "hold" as const,
          from: null,
          to: null,
          reason: `Listed ${count} times in the session`,
          note: null,
          rir: null,
        },
      ];
    return [lineFor(planned, logged, deload)];
  });
}

export function isDeload(
  schedule: ScheduleDocument,
  session: string,
  day: string,
) {
  return (
    trainingWeekLabel(schedule.cycle, day) === "Deload week" ||
    session.split("_").includes("deload")
  );
}

/** The schedule with each add or fill line applied; null when a movement is gone, repeated or no longer at the line's load. */
export function patchLoads(
  schedule: ScheduleDocument,
  session: string,
  lines: ProposalLine[],
): ScheduleDocument | null {
  const planned = schedule.sessions[session];
  if (!planned) return null;
  const movements = structuredClone(planned.movements);
  for (const line of lines) {
    if (line.action === "hold") continue;
    const matches = movements.filter(
      (movement) => nameKey(movement.name) === nameKey(line.movement),
    );
    const [only] = matches;
    if (
      matches.length !== 1 ||
      !only ||
      line.to === null ||
      only.load?.trim() !== line.from
    )
      return null;
    only.load = line.to;
  }
  return {
    ...schedule,
    sessions: { ...schedule.sessions, [session]: { ...planned, movements } },
  };
}
