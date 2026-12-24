import { ApiError } from "./api.ts";
import { cn } from "./shared/ui/index.ts";

export const failure = (error: unknown) =>
  error instanceof ApiError && error.status === 409
    ? "Already in use"
    : error instanceof ApiError && error.status === 400
      ? "Check the details"
      : "Couldn’t save. Try again.";

export const press =
  "transition-transform duration-(--motion-press) ease-move active:scale-[0.97]";
export const hint = "m-0 text-sm text-ink-2";
export const heading =
  "m-0 text-(length:--step-2) font-semibold tracking-tight";
export const row =
  "flex min-h-16 items-center gap-3 border-b border-border py-3 [overflow-wrap:anywhere]";
export const quietDanger = cn(
  press,
  "min-h-11 px-3 text-needs-human hover:bg-bg-sunk hover:text-needs-human",
);
