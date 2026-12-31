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
        if (!parsed || multiplier === 1) return content;
        const unit = parsed.unit.toLowerCase().split(/\s+/)[0] ?? "";
        const scaled = parsed.value * multiplier;
        let increment = 0.5;
        if (unit === "") increment = 1;
        else if (/^(tsp|teaspoons?|tbsp|tablespoons?)$/.test(unit))
          increment = scaled < 0.5 ? 0.125 : 0.25;
        else if (/^(cups?)$/.test(unit)) increment = 0.25;
        else if (/^(g|grams?|ml|milliliters?|millilitres?)$/.test(unit))
          increment = scaled < 20 ? 1 : 5;
        else if (/^(lb|lbs|pounds?|oz|ounces?)$/.test(unit)) increment = 0.1;
        let amount = Math.max(
          increment,
          Math.round(scaled / increment) * increment,
        );
        if (/^(cups?)$/.test(unit)) {
          const thirds = Math.max(1 / 3, Math.round(scaled * 3) / 3);
          if (Math.abs(thirds - scaled) < Math.abs(amount - scaled))
            amount = thirds;
        }
        const amountText = /^(lb|lbs|pounds?|oz|ounces?)$/.test(unit)
          ? amount.toFixed(1)
          : quantityText(amount);
        return `${amountText}${parsed.unit ? ` ${parsed.unit}` : ""}`;
      })
      .replace(/[{}]/g, ""),
  );
}
