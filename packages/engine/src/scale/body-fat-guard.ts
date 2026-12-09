export const MAX_BODY_FAT_GAP_POINTS = 5;

/** Drops the feed's body fat when it is too far from the newest other reading. */
export function guardBodyFat(
  feedPercent: number | null,
  referencePercent: number | null,
) {
  if (feedPercent === null || referencePercent === null)
    return { bodyFatPercent: feedPercent, droppedGap: null };
  // Rounded so a gap of exactly 5 points is not pushed over by float noise.
  const gap = Math.round(Math.abs(feedPercent - referencePercent) * 100) / 100;
  if (gap <= MAX_BODY_FAT_GAP_POINTS)
    return { bodyFatPercent: feedPercent, droppedGap: null };
  return { bodyFatPercent: null, droppedGap: gap };
}
