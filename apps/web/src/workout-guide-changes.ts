import { useCallback, useState } from "react";
import type { SetChanges, SetDraft } from "./workout-guide-sets.tsx";

type State = {
  open: Readonly<Record<string, string>>;
  drafts: Readonly<Record<string, SetDraft>>;
  closed: string | null;
};

const without = <Value>(record: Readonly<Record<string, Value>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/** Which saved set each page has open, and what was typed, both by the set's own id. */
export function useSetChanges() {
  const [state, setState] = useState<State>({
    open: {},
    drafts: {},
    closed: null,
  });
  /** Saved or cancelled: the only two ways what was typed is dropped. */
  const close = useCallback((page: string, id: string) => {
    setState((current) => ({
      open:
        current.open[page] === id ? without(current.open, page) : current.open,
      drafts: without(current.drafts, id),
      closed: id,
    }));
  }, []);
  const on = (page: string, held: string | null): SetChanges => ({
    open: held ?? state.open[page] ?? null,
    drafts: state.drafts,
    closed: state.closed,
    start: (id) =>
      setState((current) => ({
        ...current,
        open: { ...current.open, [page]: id },
        closed: null,
      })),
    type: (id, draft) =>
      setState((current) => ({
        ...current,
        drafts: { ...current.drafts, [id]: draft },
      })),
    leave: () =>
      setState((current) => ({
        ...current,
        open: without(current.open, page),
        closed: null,
      })),
  });
  return { on, close };
}
