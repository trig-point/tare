export const MAX_BODY_FAT_GAP_POINTS = 5;

/** Drops the feed's body fat when it is too far from the newest other reading. */
export function guardBodyFat(
  feedPercent: number | null,
  referencePercent: number | null,
) {
  if (feedPercent === null || referencePercent === null)
    return { bodyFatPercent: feedPercent, dropped: false };
  // Rounded so a gap of exactly 5 points is not pushed over by float noise.
  const gap = Math.round(Math.abs(feedPercent - referencePercent) * 100) / 100;
  const dropped = gap > MAX_BODY_FAT_GAP_POINTS;
  return { bodyFatPercent: dropped ? null : feedPercent, dropped };
}
