export const checkReasons = [
  "protein_short",
  "kcal_over",
  "unknown_nutrition",
  "empty_slot",
] as const;
export type CheckReason = (typeof checkReasons)[number];

/** Nutrition already multiplied by servings; null means unknown. */
export interface CheckItem {
  readonly kcal: number | null;
  readonly protein_g: number | null;
}

export interface CheckSlot {
  readonly share_bp: number;
  readonly is_lunch: boolean;
  readonly planned: readonly CheckItem[];
  /** Intake already logged in the slot; only today can have any. */
  readonly logged: readonly CheckItem[];
}

export interface CheckDay {
  readonly day: string;
  readonly free: boolean;
  readonly budget_use: "none" | "groceries" | "lunch" | "toss_up";
  readonly slots: readonly CheckSlot[];
  /** Known nutrition of a lunch day's ordered restaurant item; it replaces the lunch slot's share. */
  readonly lunch_order?: CheckTotals;
}

export interface CheckLimits {
  readonly protein_floor_g: number;
  readonly kcal_ceiling: number;
}

export interface CheckTotals {
  readonly kcal: number;
  readonly protein_g: number;
}

export interface DayCheck {
  readonly day: string;
  readonly status: "not_judged" | "free" | "pass" | "fail";
  /** Known values only; a missing kcal or protein adds nothing to its own total. */
  readonly totals: CheckTotals | null;
  /** A toss-up day's totals with its lunch at the slot's share. */
  readonly alternate_totals: CheckTotals | null;
  readonly reasons: readonly CheckReason[];
  readonly lunch_estimated: boolean;
}

const basisPoints = 10_000;
const settle = (value: number) => Math.round(value * 100) / 100;

function evaluate(
  day: CheckDay,
  limits: CheckLimits,
  lunchAtShare: boolean,
): { totals: CheckTotals; reasons: Set<CheckReason>; estimated: boolean } {
  const reasons = new Set<CheckReason>();
  let kcal = 0;
  let protein = 0;
  let proteinUnknown = false;
  let estimated = false;
  for (const slot of day.slots) {
    const hasLogged = slot.logged.length > 0;
    if (!hasLogged && slot.is_lunch && lunchAtShare) {
      if (day.budget_use === "lunch" && day.lunch_order) {
        kcal += day.lunch_order.kcal;
        protein += day.lunch_order.protein_g;
        continue;
      }
      kcal += (limits.kcal_ceiling * slot.share_bp) / basisPoints;
      protein += (limits.protein_floor_g * slot.share_bp) / basisPoints;
      estimated = true;
      continue;
    }
    const items = hasLogged ? slot.logged : slot.planned;
    if (items.length === 0) reasons.add("empty_slot");
    for (const item of items) {
      if (item.kcal === null || item.protein_g === null)
        reasons.add("unknown_nutrition");
      if (item.protein_g === null) proteinUnknown = true;
      // Each nutrient counts on its own: a missing protein must not hide kcal.
      if (item.kcal !== null) kcal += item.kcal;
      if (item.protein_g !== null) protein += item.protein_g;
    }
  }
  const totals = { kcal: settle(kcal), protein_g: settle(protein) };
  // A protein total with a missing value says nothing; kcal known so far still counts.
  if (!proteinUnknown && totals.protein_g < limits.protein_floor_g)
    reasons.add("protein_short");
  if (totals.kcal > limits.kcal_ceiling) reasons.add("kcal_over");
  return { totals, reasons, estimated };
}

/**
 * Totals each day and lists why it misses the limits. Days before today are
 * not judged and free days are skipped. A lunch day counts its lunch slot at
 * the slot's share, or at its ordered item's nutrition when that is known; a
 * toss-up day must pass with its planned lunch and with the lunch at its share.
 */
export function checkWeek(
  days: readonly CheckDay[],
  limits: CheckLimits,
  today: string,
): DayCheck[] {
  return days.map((day) => {
    const skipped = (status: "not_judged" | "free"): DayCheck => ({
      day: day.day,
      status,
      totals: null,
      alternate_totals: null,
      reasons: [],
      lunch_estimated: false,
    });
    if (day.day < today) return skipped("not_judged");
    if (day.free) return skipped("free");
    const tossUp = day.budget_use === "toss_up";
    const primary = evaluate(day, limits, day.budget_use === "lunch");
    const alternate = tossUp ? evaluate(day, limits, true) : null;
    const reasons = checkReasons.filter(
      (reason) => primary.reasons.has(reason) || alternate?.reasons.has(reason),
    );
    return {
      day: day.day,
      status: reasons.length === 0 ? "pass" : "fail",
      totals: primary.totals,
      alternate_totals: alternate?.totals ?? null,
      reasons,
      lunch_estimated: primary.estimated,
    };
  });
}
