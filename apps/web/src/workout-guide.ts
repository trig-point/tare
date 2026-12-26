import { z } from "zod";
import { ApiError, api } from "./api.ts";
import {
  activitySetSchema,
  blankSet,
  type LoadUnit,
  loadUnit,
  loadUnits,
  type SetInput,
  type SetRow,
  setInput,
  setRow,
} from "./health-api.ts";

import { clientId as newClientId } from "./outbox-store.ts";

export const DEFAULT_REST_SECONDS = 90;

const card = z.object({
  equipment: z.string().nullable(),
  rest_seconds: z.number().int().min(0).max(3600).nullable(),
  sessions: z.number().int().nonnegative(),
  setup: z.array(z.string()),
  cues: z.array(z.string()),
  mistakes: z.array(z.string()),
  safety: z.array(z.string()),
  pictures: z.array(z.url({ protocol: /^https?$/ })),
});
const lastSets = z.object({
  day: z.iso.date(),
  sets: z.array(
    z.object({
      reps: z.number().nullable(),
      load: z.number().nullable(),
      load_unit: z.enum(loadUnits).nullable(),
    }),
  ),
});
const movement = z.object({
  name: z.string(),
  sets: z.number().int().min(1).max(20),
  reps: z.string(),
  load: z.string().optional(),
  rir: z.string().optional(),
  superset: z.string().optional(),
  card: card.nullable(),
  last: lastSets.nullable(),
});
const today = z.object({
  day: z.iso.date(),
  kind: z.enum(["lift", "cardio", "rest"]),
  name: z.string(),
  session: z.string().nullable(),
  rotation_entry: z.string().nullable(),
  training_week: z.string().nullable(),
  where: z.string().nullable(),
  alternates: z.array(
    z.object({ key: z.string(), name: z.string(), where: z.string() }),
  ),
  sessions: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      where: z.string(),
      movement_count: z.number().int().nonnegative(),
    }),
  ),
  up_next: z.string().nullable(),
  last_logged: z.object({ session: z.string(), day: z.iso.date() }).nullable(),
  movements: z.array(movement),
});
export type ScheduledWorkout = z.infer<typeof today>;
export type PlannedMovement = z.infer<typeof movement>;

export function movementBlocks(movements: PlannedMovement[]) {
  const blocks: PlannedMovement[][] = [];
  for (const movement of movements) {
    const previous = blocks.at(-1);
    if (
      previous &&
      movement.superset !== undefined &&
      previous[0]?.superset === movement.superset
    )
      previous.push(movement);
    else blocks.push([movement]);
  }
  return blocks;
}

export const FINISH_PAGE = "finish";

/** One pager page per movement block, then the Finish page. Offsets number the sets of a repeated exercise. */
export function guidePages(
  movements: PlannedMovement[],
  sets: { exercise: string; client_set_id?: string | null }[],
) {
  const logged = new Map<string, number>();
  for (const set of sets)
    if (set.client_set_id)
      logged.set(set.exercise, (logged.get(set.exercise) ?? 0) + 1);
  const offsets = new Map<string, number>();
  const pages = movementBlocks(movements).map((block) => {
    let done = 0;
    let planned = 0;
    const placed = block.map((movement) => {
      const exercise = prescribedSet(movement).exercise;
      const offset = offsets.get(exercise) ?? 0;
      offsets.set(exercise, offset + movement.sets);
      const marked = (logged.get(exercise) ?? 0) - offset;
      done += Math.min(Math.max(marked, 0), movement.sets);
      planned += movement.sets;
      const cardKey = JSON.stringify([exercise, offset]);
      return { movement, exercise, offset, cardKey };
    });
    return { key: placed[0]?.cardKey ?? "", movements: placed, done, planned };
  });
  return [...pages, { key: FINISH_PAGE, movements: [], done: 0, planned: 0 }];
}
export type GuidePage = ReturnType<typeof guidePages>[number];

export type GuideRow = GuidePage["movements"][number] & {
  key: string;
  setIndex: number;
  position: number;
  marked: SavedWorkout["sets"][number] | undefined;
  /** Its set is the next one to save for its exercise, so it may open. */
  ready: boolean;
  state: "finished" | "open" | "later";
};

/** A page's sets as rounds of rows. The open row is the saved set being changed, else a failed save's, the picked one, or the first ready one. */
export function guideRounds(
  page: GuidePage,
  sets: ReadonlyMap<string, SavedWorkout["sets"]>,
  picked: string | null = null,
  failed: string | null = null,
  changing: string | null = null,
) {
  const count = Math.max(
    0,
    ...page.movements.map(({ movement }) => movement.sets),
  );
  const rounds = Array.from({ length: count }, (_, setIndex) =>
    page.movements
      .filter(({ movement }) => setIndex < movement.sets)
      .map((placed): GuideRow => {
        const position = placed.offset + setIndex;
        const saved = sets.get(placed.exercise) ?? [];
        return {
          ...placed,
          key: JSON.stringify([placed.exercise, position]),
          setIndex,
          position,
          marked: saved[position],
          ready: position === saved.length,
          state: saved[position] ? "finished" : "later",
        };
      }),
  );
  const unsaved = rounds.flat().filter((row) => !row.marked);
  const changed =
    changing === null
      ? undefined
      : rounds.flat().find((row) => row.marked?.client_set_id === changing);
  const open =
    changed ??
    unsaved.find((row) => row.key === failed) ??
    unsaved.find((row) => row.ready && row.key === picked) ??
    unsaved.find((row) => row.ready);
  if (open) open.state = "open";
  return rounds;
}

/** The rest after a round: its last planned exercise gives the length. */
export function roundRest(round: GuideRow[]) {
  const last = round.at(-1);
  return last ? restLength(last.movement) : 0;
}

/** Seconds of rest that saving this row starts, or null: it completes its round, or is its last planned exercise. */
export function restOnSave(rounds: GuideRow[][], row: GuideRow) {
  const round = rounds[row.setIndex] ?? [];
  const completes = round.every(
    (other) => other.key === row.key || other.marked,
  );
  return completes || round.at(-1)?.key === row.key ? roundRest(round) : null;
}

type LastSet = NonNullable<PlannedMovement["last"]>["sets"][number];

/** A set from the last session as "reps @ load", leaving out what was not logged. */
export function lastSetText({ reps, load, load_unit: unit }: LastSet) {
  const amount =
    unit === "pin" ? `pin ${load}` : unit ? `${load} ${unit}` : String(load);
  return [reps === null ? "" : String(reps), load === null ? "" : `@ ${amount}`]
    .filter(Boolean)
    .join(" ");
}

/** Each exercise on a page that has a last session to show, once. */
export function lastSessions(movements: PlannedMovement[]) {
  const once = new Map(movements.map((movement) => [movement.name, movement]));
  return [...once.values()].flatMap(({ name, last }) => {
    const sets = last?.sets.map(lastSetText).filter(Boolean) ?? [];
    return last && sets.length ? [{ name, day: last.day, sets }] : [];
  });
}

export function pageTitle(page: GuidePage) {
  return (
    page.movements.map(({ movement }) => movement.name).join(" + ") || "Finish"
  );
}

export function openingPage(pages: GuidePage[], proposalPending: boolean) {
  const unfinished = pages.find((page) => page.done < page.planned);
  return proposalPending || !unfinished ? FINISH_PAGE : unfinished.key;
}

/** A card's safety lines, with those every card in the session repeats last. */
function safetyLines(session: PlannedMovement[], movement: PlannedMovement) {
  const cards = session.flatMap(({ card }) => (card ? [card] : []));
  const shared = (line: string) =>
    cards.length > 1 && cards.every(({ safety }) => safety.includes(line));
  const lines = [...new Set(movement.card?.safety)];
  return [
    ...lines.filter((line) => !shared(line)),
    ...lines.filter((line) => shared(line)),
  ];
}

export function neckLine(session: PlannedMovement[], shown: PlannedMovement[]) {
  const lines = shown.flatMap((movement) => safetyLines(session, movement));
  // Across a superset the repeated lines still come after every exercise's own.
  const repeated = (line: string) =>
    session.every(({ card }) => !card || card.safety.includes(line));
  const ordered = [
    ...lines.filter((line) => !repeated(line)),
    ...lines.filter(repeated),
  ];
  return (
    ordered.find((line) => /\b(neck|head)\b/i.test(line)) ?? ordered[0] ?? null
  );
}

const GUIDE_TABS = [
  ["setup", "Setup"],
  ["cues", "Cues"],
  ["mistakes", "Mistakes"],
  ["safety", "Safety"],
  ["equipment", "Equipment"],
] as const;

/** The tabs that have something to say, each grouped by exercise. */
export function guideTabs(
  session: PlannedMovement[],
  shown: PlannedMovement[],
) {
  return GUIDE_TABS.flatMap(([key, label]) => {
    // An exercise placed twice in a block says its lines once.
    const once = new Map(shown.map((movement) => [movement.name, movement]));
    const groups = [...once.values()].flatMap((movement) => {
      const { card } = movement;
      if (!card) return [];
      const lines =
        key === "safety"
          ? safetyLines(session, movement)
          : key === "equipment"
            ? card.equipment
              ? [card.equipment]
              : []
            : [...new Set(card[key])];
      return lines.length ? [{ name: movement.name, lines }] : [];
    });
    return groups.length ? [{ key, label, groups }] : [];
  });
}

export async function readScheduledWorkout(
  signal?: AbortSignal,
  session?: string,
) {
  const path = session
    ? `/api/workout-schedule/today/${encodeURIComponent(session)}`
    : "/api/workout-schedule/today";
  return z
    .object({ today: today.nullable() })
    .parse(await api(path, { signal })).today;
}

export async function readSelectedWorkout(
  signal: AbortSignal,
  session: string | null,
) {
  try {
    return await readScheduledWorkout(signal, session || undefined);
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === "session_not_scheduled"
    )
      return null;
    throw error;
  }
}

export function versionLabel(key: string, where: string) {
  // The engine's isDeload reads the key the same way.
  return key.split("_").includes("deload")
    ? { label: "Lighter week", details: [where] }
    : { label: where, details: [] };
}

export function guideChoices(workout: ScheduledWorkout) {
  if (!workout.session || !workout.alternates.length) return [];
  const versions = [
    {
      key: workout.session,
      name: workout.name,
      where: workout.where ?? workout.name,
    },
    ...workout.alternates,
  ].map(({ key, name, where }) => ({
    key,
    name,
    ...versionLabel(key, where),
  }));
  const text = (version: (typeof versions)[number]) =>
    JSON.stringify([version.label, ...version.details]);
  return versions.map((version) => ({
    key: version.key,
    label: version.label,
    details:
      versions.filter((other) => text(other) === text(version)).length > 1
        ? [...version.details, version.name]
        : version.details,
  }));
}

export async function openGuideChoice(workout: ScheduledWorkout, key: string) {
  if (key === workout.session) return workout;
  const chosen = await readScheduledWorkout(undefined, key);
  if (chosen?.day !== workout.day) throw new Error("Workout day changed");
  return chosen;
}

const amount = String.raw`\d+(?:\.\d+)?`;
// Captured, so a range is told apart from a single amount.
const rangeEnd = String.raw`(\s*[-–]\s*${amount})?`;
const perPerson = String.raw`(?:per\s+(?:hand|side)|each(?:\s+hand)?|\/\s*hand)`;
const plannedLoad = new RegExp(
  `^(?:(pin(?:ned)?)\\s*(${amount})${rangeEnd}(?:\\s*each)?|(${amount})${rangeEnd}\\s*(?:(kgs?|lbs?)(?:\\s*${perPerson})?|(pin))?)$`,
  "i",
);
const namedUnit = /(?<!\p{L})(?:kgs?|lbs?|pin(?:ned)?)(?!\p{L})/giu;

const singularUnit = (unit: string) =>
  unit
    .toLowerCase()
    .replace(/^pinned$/, "pin")
    .replace(/s$/, "");

function readLoad(text: string | undefined) {
  const trimmed = text?.trim() ?? "";
  const match = plannedLoad.exec(trimmed);
  const load = match?.[2] ?? match?.[4];
  const unit = match?.[1] ?? match?.[6] ?? match?.[7];
  const isRange = Boolean(match?.[3] ?? match?.[5]);
  if (load)
    return { load, unit: unit ? singularUnit(unit) : undefined, isRange };
  // An unreadable load still keeps the one unit it names.
  const named = new Set((trimmed.match(namedUnit) ?? []).map(singularUnit));
  // A weight unit outranks "pin" in the same text.
  const weights = [...named].filter((unit) => unit !== "pin");
  const units = weights.length ? weights : [...named];
  return units.length === 1
    ? { load: "", unit: units[0], isRange: false }
    : null;
}

export const isLoadRange = (text: string | undefined) =>
  readLoad(text)?.isRange === true;

// The schedule asks the owner to find the load: a bare pin or "find in-session", with no number.
function isPlaceholderLoad(text: string | undefined) {
  const trimmed = text?.trim() ?? "";
  return (
    !/\d/.test(trimmed) &&
    (/find\s+in[-\s]?session/i.test(trimmed) || /^pin(?!\p{L})/iu.test(trimmed))
  );
}

/** The newest logged load, so a placeholder or range opens where the last session ended. */
function loggedLoad(movement: PlannedMovement, unit?: LoadUnit) {
  const logged = movement.last?.sets.findLast(
    (set) => set.load !== null && (!unit || set.load_unit === unit),
  );
  return logged ? { load: String(logged.load), unit: logged.load_unit } : null;
}

export function sessionLoadUnit(
  workout: ScheduledWorkout,
  preferred: "kg" | "lb",
): "kg" | "lb" {
  const units = workout.movements.map((movement) =>
    readLoad(movement.load)?.unit?.toLowerCase(),
  );
  const count = (unit: LoadUnit) =>
    units.filter((read) => read === unit).length;
  const pounds = count("lb");
  const kilograms = count("kg");
  if (pounds + kilograms === 0) return preferred;
  return pounds > kilograms ? "lb" : "kg";
}

const MAX_RIR = 4;
export const RIR_CHOICES = [0, 1, 2, 3, MAX_RIR] as const;

export const rirLabel = (choice: number) =>
  choice === MAX_RIR ? `${choice}+` : String(choice);

/** The low end of the planned RIR ("2", "1-2", "4+"), capped at the top choice; null when unreadable. */
export function plannedRir(text: string | undefined) {
  const low = /^\s*(\d+)/.exec(text ?? "")?.[1];
  return low === undefined ? null : Math.min(Number(low), MAX_RIR);
}

export function withRir(row: SetRow, rir: number): SetRow {
  return { ...row, kept: { ...row.kept, rir_low: rir, rir_high: rir } };
}

export function prescribedSet(
  movement: PlannedMovement,
  fallbackUnit: LoadUnit = "kg",
) {
  const name = movement.name.trim();
  const rir = plannedRir(movement.rir);
  const planned = readLoad(movement.load);
  const logged = isPlaceholderLoad(movement.load) ? loggedLoad(movement) : null;
  // A unit the schedule names stays; history prefills only in that same unit.
  const plannedUnit = planned?.unit?.toLowerCase();
  const load =
    logged && (!plannedUnit || logged.unit === plannedUnit)
      ? { load: logged.load, unit: logged.unit ?? plannedUnit }
      : planned;
  // A cable logged in pin steps stays pin when the load text names no unit.
  const keepsPin = !movement.load?.match(namedUnit);
  const unit =
    load?.unit ??
    (keepsPin && loggedLoad(movement)?.unit === "pin" ? "pin" : undefined);
  const opensIn = unit ? loadUnit(unit) : fallbackUnit;
  // A range starts from history only in the unit the set opens in.
  const latest = planned?.isRange ? loggedLoad(movement, opensIn) : null;
  const opensAt = latest?.load ?? load?.load;
  const blank = blankSet();
  return {
    ...(rir === null ? blank : withRir(blank, rir)),
    exercise:
      name.length <= 80
        ? name
        : `${name
            .slice(0, 79)
            .replace(/[\uD800-\uDBFF]$/, "")
            .trimEnd()}…`,
    reps: /^\d+$/.test(movement.reps.trim()) ? movement.reps.trim() : "",
    load: opensAt ?? "",
    load_unit: opensIn,
  };
}

export function followSet(
  base: SetRow,
  previous: SavedWorkout["sets"][number] | undefined,
  setNumber: number,
) {
  if (setNumber === 1 || !previous) return base;
  const prior = setRow(previous);
  return {
    ...base,
    reps: prior.reps,
    load: prior.load,
    load_unit: previous.load_unit === null ? base.load_unit : prior.load_unit,
  };
}

const timedPlan =
  /^\d[\d.\s–-]*(?:s|sec|secs|seconds?|min|mins|minutes?)(?![a-z])/i;
const repRange = /^(\d+)\s*[-–]\s*\d+$/;

/** What the open row starts with. */
export function filledSet(
  { movement, setIndex, position }: GuideRow,
  sets: SavedWorkout["sets"],
  fallbackUnit: LoadUnit,
) {
  const previous = setIndex > 0 ? sets[position - 1] : undefined;
  const row = followSet(
    prescribedSet(movement, fallbackUnit),
    previous,
    setIndex + 1,
  );
  const plan = movement.reps.trim();
  if (/^\d+$/.test(plan)) return row;
  if (timedPlan.test(plan)) return { ...row, reps: "" };
  const reps =
    previous?.reps ??
    movement.last?.sets[position]?.reps ??
    repRange.exec(plan)?.[1];
  return { ...row, reps: reps === undefined ? "" : String(reps) };
}

/** A load field is left out only for a plan that is plain bodyweight with nothing to prefill. */
export const isBodyweight = (text: string | undefined) =>
  /^(?:body\s*weight|bw)$/i.test(text?.trim() ?? "");

/** Whether the open row leaves its load out, and the set it then saves. */
export function openLoad(
  text: string | undefined,
  filled: string,
  typed: SetRow,
) {
  const hidden = isBodyweight(text) && filled === "";
  return { hidden, saved: hidden ? { ...typed, load: "" } : typed };
}

/** The most a set's load or reps may be; the engine refuses more. */
export const MAX_SET_VALUE = 1000;

const loadSteps: Record<LoadUnit, number> = { pin: 1, lb: 5, kg: 2.5 };

export function stepped(value: string, unit: LoadUnit | "reps", by: -1 | 1) {
  const step = unit === "reps" ? 1 : loadSteps[unit];
  const next = (Number(value) || 0) + by * step;
  return String(
    Math.min(MAX_SET_VALUE, Math.max(0, Math.round(next * 100) / 100)),
  );
}

export function restSeconds(end: number, clock: () => number) {
  return Math.max(0, Math.ceil((end - clock()) / 1000));
}

export function guideClientId(workout: ScheduledWorkout) {
  return `guide:${workout.day}:${workout.session ?? workout.name}`;
}

export function restLength(movement: PlannedMovement) {
  return movement.card?.rest_seconds ?? DEFAULT_REST_SECONDS;
}

export function restText(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// A hung request on weak Wi-Fi must not hold back every later rest update.
const REST_SEND_LIMIT_MS = 10_000;
let restSent = Promise.resolve();
let restOwner: string | undefined;

/** Tells Home Assistant when the screen's rest ends; best effort, so it never rejects. */
export function publishRest(
  {
    person,
    workout,
    end,
    searchKey,
  }: {
    person: number;
    workout: string;
    end: number | null;
    searchKey?: string;
  },
  clock = Date.now,
) {
  // One at a time, so a clear cannot arrive before the start it follows.
  restSent = restSent
    .then(async () => {
      // A late reply from a closed workout must not clear another workout's rest.
      if (end === null && restOwner !== undefined && restOwner !== workout)
        return;
      // A send with no reply may still have arrived, so nobody owns the rest until one does.
      restOwner = undefined;
      await api("/api/workout-rest", {
        method: "POST",
        // A queued send may leave after another person signs in; the engine then refuses it.
        headers: { "X-Tare-Person": String(person) },
        body: JSON.stringify({
          seconds: end === null ? null : restSeconds(end, clock),
          workout: end === null ? undefined : searchKey,
        }),
        keepalive: true,
        signal: AbortSignal.timeout(REST_SEND_LIMIT_MS),
      });
      if (end !== null) restOwner = workout;
    })
    .catch(() => {});
  return restSent;
}

export function guideRestAfterSave(
  saved: boolean,
  action:
    | { kind: "done"; rest: number | null }
    | { kind: "undo" }
    | { kind: "change" },
  clock: () => number,
) {
  // Undefined leaves the rest alone, saved and published; null clears it.
  if (action.kind === "change") return undefined;
  return saved && action.kind === "done" && action.rest !== null
    ? clock() + action.rest * 1000
    : null;
}

const setsSchema = z.array(activitySetSchema);
const proposalSchema = z.object({
  status: z.enum(["pending", "approved", "dismissed"]),
  lines: z.array(
    z.object({
      movement: z.string(),
      action: z.enum(["add", "hold", "fill"]),
      from: z.string().nullable(),
      to: z.string().nullable(),
      reason: z.string(),
      note: z.string().nullable(),
      rir: z.number().nullable(),
    }),
  ),
});
export type CoachProposal = z.infer<typeof proposalSchema>;
const activitySchema = z.object({
  id: z.number(),
  client_id: z.string().nullable(),
  sets: setsSchema,
  proposal: proposalSchema.nullish(),
});
export type SavedWorkout = z.infer<typeof activitySchema>;

export async function readGuideActivity(
  workout: ScheduledWorkout,
  signal?: AbortSignal,
) {
  const day = encodeURIComponent(workout.day);
  const result = z
    .object({ workouts: z.array(activitySchema) })
    .parse(await api(`/api/activities/${day}/${day}`, { signal }));
  return (
    result.workouts.find(
      (activity) => activity.client_id === guideClientId(workout),
    ) ?? null
  );
}

const post = (path: string, body: unknown) =>
  api(path, { method: "POST", body: JSON.stringify(body) });

export function newGuideSet(
  set: SetInput,
  mint = () => newClientId(globalThis.crypto),
) {
  return { set, id: mint() };
}

/** A saved set as its row opens to change it; a set with no load takes the plan's unit. */
export function changeRow(
  movement: PlannedMovement,
  saved: SavedWorkout["sets"][number],
  fallbackUnit: LoadUnit,
): SetRow {
  const row = setRow(saved);
  return saved.load_unit === null
    ? { ...row, load_unit: prescribedSet(movement, fallbackUnit).load_unit }
    : row;
}

export function setValues(row: SetRow) {
  const { reps, load, load_unit, rir_low, rir_high } = setInput(row);
  return { reps, load, load_unit, rir_low, rir_high };
}
export type SetValues = ReturnType<typeof setValues>;

export function sameSetValues(
  saved: SavedWorkout["sets"][number],
  values: SetValues,
) {
  const fields = Object.keys(values) as (keyof SetValues)[];
  return fields.every((field) => (saved[field] ?? null) === values[field]);
}

const setWrite = z
  .object({
    sets: setsSchema,
    set: activitySetSchema.nullable(),
    removed: z.literal(true).optional(),
  })
  .refine(({ set, removed }) => (set === null) === (removed === true));

function afterSetWrite(activity: SavedWorkout, reply: unknown) {
  const { sets, set } = setWrite.parse(reply);
  // A set write voids only a pending proposal on the server.
  const { proposal, ...kept } = activity;
  return {
    activity: {
      ...kept,
      ...(proposal && proposal.status !== "pending" ? { proposal } : {}),
      sets,
    },
    saved: set !== null,
  };
}

export async function updateGuideSet(
  workout: ScheduledWorkout,
  activity: SavedWorkout,
  id: string,
  values: SetValues,
) {
  return afterSetWrite(
    activity,
    await post("/api/activity-sets/update", {
      session_id: activity.id,
      session_client_id: guideClientId(workout),
      client_set_id: id,
      ...values,
    }),
  );
}

export async function saveGuideSet(
  workout: ScheduledWorkout,
  activity: SavedWorkout | null,
  change: ReturnType<typeof newGuideSet>,
) {
  const clientId = guideClientId(workout);
  if (!activity) {
    activity = activitySchema.parse(
      await post("/api/activities", {
        timing: "date_only",
        day: workout.day,
        kind: workout.kind,
        notes: workout.name,
        client_id: clientId,
        ...(workout.session
          ? {
              session_key: workout.session,
              rotation_entry: workout.rotation_entry ?? undefined,
            }
          : {}),
        sets: [{ ...change.set, client_set_id: change.id }],
      }),
    );
    if (activity.sets.some((set) => set.client_set_id === change.id))
      return { activity, saved: true };
  }
  return afterSetWrite(
    activity,
    await post("/api/activity-sets", {
      session_id: activity.id,
      session_client_id: clientId,
      client_set_id: change.id,
      set: change.set,
    }),
  );
}

const proposalResult = z.object({ proposal: proposalSchema.nullable() });

export async function proposeGuide(activity: SavedWorkout) {
  return proposalResult.parse(
    await post("/api/activities/coach/propose", { id: activity.id }),
  ).proposal;
}

export async function decideGuide(
  activity: SavedWorkout,
  decision: "approve" | "dismiss",
) {
  return proposalResult.extend({ proposal: proposalSchema }).parse(
    await post("/api/activities/coach/decision", {
      id: activity.id,
      decision,
    }),
  ).proposal;
}

const PROPOSAL_TAGS = { add: "Up", fill: "New", hold: "Same" } as const;
const PROPOSAL_ORDER = Object.keys(PROPOSAL_TAGS);

// The engine's coach matches movement names this way.
export const sameMovement = (one: string, other: string) =>
  one.trim().toLowerCase() === other.trim().toLowerCase();

export function proposalCards(
  lines: CoachProposal["lines"],
  movements: PlannedMovement[] = [],
) {
  return lines
    .toSorted(
      (one, other) =>
        PROPOSAL_ORDER.indexOf(one.action) -
        PROPOSAL_ORDER.indexOf(other.action),
    )
    .map(({ movement, action, from, to, reason, rir }) => {
      // A movement listed twice is held with no load, so the schedule's are shown.
      const planned = movements
        .filter((each) => sameMovement(each.name, movement))
        .flatMap((each) => each.load?.trim() || []);
      const load = to ?? from ?? ([...new Set(planned)].join(" / ") || null);
      return {
        movement,
        action,
        tag: PROPOSAL_TAGS[action],
        load: load ?? "No load",
        // A filled line's old text is a placeholder such as a bare pin, not a load.
        was: from && from !== load && /\d/.test(from) ? from : null,
        reason,
        rir,
      };
    });
}

export async function undoGuideSet(
  workout: ScheduledWorkout,
  activity: SavedWorkout,
  id: string,
) {
  z.object({ removed: z.boolean() }).parse(
    await post("/api/activity-sets/remove", {
      session_id: activity.id,
      session_client_id: guideClientId(workout),
      client_set_id: id,
    }),
  );
  const current = await readGuideActivity(workout);
  if (current?.id !== activity.id) throw new ApiError(409, "stale_session");
  return current;
}

export async function discardGuide(
  workout: ScheduledWorkout,
  activity: SavedWorkout,
) {
  return z.object({ discarded: z.boolean() }).parse(
    await post("/api/activities/discard", {
      id: activity.id,
      client_id: guideClientId(workout),
    }),
  );
}

/** A failure line stands only while what failed is still undone, even if only the reply was lost. */
export function standingFailures(
  saved: SavedWorkout | null | undefined,
  discard: { isError: boolean; variables?: SavedWorkout | null },
  decideError: Error | null,
) {
  return {
    discard:
      discard.isError &&
      (!discard.variables || discard.variables.id === saved?.id),
    decide: saved?.proposal?.status === "pending" ? decideError : null,
  };
}

export function closeStaleGuide(error: unknown, close: () => void) {
  if (
    !(
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === "stale_session"
    )
  )
    return false;
  close();
  return true;
}

export function pendingGuideAction<
  Action extends
    | { kind: "done"; change: { id: string } }
    | { kind: "undo"; id: string }
    | { kind: "change"; id: string; values: SetValues },
>(
  action: Action | null,
  activity: SavedWorkout | null | undefined,
): Action | null {
  if (!action || activity === undefined) return action;
  const id = action.kind === "done" ? action.change.id : action.id;
  const set = activity?.sets.find((saved) => saved.client_set_id === id);
  // A changed set was there all along, so only its values show the change landed.
  if (action.kind === "change")
    return !set || sameSetValues(set, action.values) ? null : action;
  return (set !== undefined) === (action.kind === "done") ? null : action;
}
