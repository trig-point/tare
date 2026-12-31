import { renderSteps } from "@tare/nutrition";
import type { RecipeMethodFields } from "./week-api.ts";

export function RecipeMethod({
  source_url,
  source_name,
  source_changes,
  steps,
  originalSizeSteps = false,
  recipeChanged = false,
}: RecipeMethodFields & {
  originalSizeSteps?: boolean;
  recipeChanged?: boolean;
}) {
  if (!steps && !source_url && !source_name && !source_changes) return null;
  return (
    <div className="mb-3 [overflow-wrap:anywhere]">
      {steps && (
        <>
          <p className="m-0 mt-2">Steps</p>
          <ol className="m-0 list-decimal pl-5">
            {renderSteps(steps, 1).map((step, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: steps are ordered text and can repeat
              <li key={index}>{step}</li>
            ))}
          </ol>
          {recipeChanged && (
            <p className="body-note">
              The recipe changed after this batch was planned
            </p>
          )}
          {originalSizeSteps && !recipeChanged && (
            <p className="body-note">Step amounts are for the original size</p>
          )}
        </>
      )}
      {source_url ? (
        <a
          href={source_url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center text-accent underline underline-offset-2"
        >
          {source_name ? `Source: ${source_name}` : "Source"}
        </a>
      ) : (
        source_name && <p className="m-0 mt-2">{`Source: ${source_name}`}</p>
      )}
      {source_changes && (
        <p className="m-0 text-ink-2">{`Changed: ${source_changes}`}</p>
      )}
    </div>
  );
}
