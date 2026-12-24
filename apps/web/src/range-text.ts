/** "low to high", or null unless both ends are known. */
export function rangeText(
  low: number | null,
  high: number | null,
  format: (value: number) => string,
) {
  return low === null || high === null
    ? null
    : `${format(low)} to ${format(high)}`;
}
