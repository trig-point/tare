export const gramStep = 5;

export function servingStep(basisAmount: number) {
  return 0.25 * Math.max(1, 1 / basisAmount);
}
