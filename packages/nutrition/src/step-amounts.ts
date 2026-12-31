import { quantityText } from "./quantity-text.ts";

const amountPattern =
  /^(\d+(?:\.\d+)?|\d+\/\d+|\d+\s+\d+\/\d+)(?:\s+([a-zA-Z][a-zA-Z ]*))?$/;
const fractionPattern = /^(?:(\d+)\s+)?(\d+)\/(\d+)$/;

function parseAmount(marker: string) {
  const match = amountPattern.exec(marker.trim());
  if (!match) return null;
  const fraction = fractionPattern.exec(match[1] as string);
  const value = fraction
    ? Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3])
    : Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return { value, unit: match[2] ?? "" };
}

export function validStepMarkers(step: string) {
  const withoutMarkers = step.replace(
    /\{([^{}]*)\}/g,
    (marker, content: string) => (parseAmount(content) ? "" : marker),
  );
  return !/[{}]/.test(withoutMarkers);
}

export function renderSteps(
  steps: readonly string[],
  multiplier: number,
): string[] {
  return steps.map((step) =>
    step
      .replace(/\{([^{}]*)\}/g, (_marker, content: string) => {
        const parsed = parseAmount(content);
        if (!parsed) return content;
        const unit = parsed.unit.toLowerCase();
        const increment = /^(tsp|teaspoons?|tbsp|tablespoons?|cups?)$/.test(
          unit,
        )
          ? 0.25
          : /^(g|grams?)$/.test(unit)
            ? 5
            : /^(lb|lbs|pounds?|oz|ounces?)$/.test(unit)
              ? 0.1
              : unit === ""
                ? 1
                : 0.01;
        const amount = Math.max(
          increment,
          Math.round((parsed.value * multiplier) / increment) * increment,
        );
        const amountText = /^(lb|lbs|pounds?|oz|ounces?)$/.test(unit)
          ? amount.toFixed(1)
          : quantityText(amount);
        return `${amountText}${parsed.unit ? ` ${parsed.unit}` : ""}`;
      })
      .replace(/[{}]/g, ""),
  );
}
