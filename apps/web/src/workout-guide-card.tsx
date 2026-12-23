import { ChevronRight, ShieldAlert } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./shared/ui/index.ts";
import {
  guideTabs,
  lastSetsText,
  neckLine,
  nextInBlock,
  type PlannedMovement,
  restLength,
  restText,
} from "./workout-guide.ts";

type Shown = { movement: PlannedMovement; done: number };

/** One exercise page: picture, neck line, the set lists passed in, then the card's tabs. */
export function GuideCard({
  session,
  shown,
  children,
}: {
  session: PlannedMovement[];
  shown: Shown[];
  children: ReactNode;
}) {
  const movements = shown.map(({ movement }) => movement);
  const tabs = guideTabs(session, movements);
  const [chosen, setChosen] = useState<string>();
  const safety = useRef<HTMLButtonElement>(null);
  const neck = neckLine(session, movements);
  // A line written as "headline: detail" shows in two weights.
  const [, headline, detail] = /^([^;:]+)[;:]\s*(.+)$/.exec(neck ?? "") ?? [];
  return (
    <>
      <GuidePicture shown={shown} />
      {neck && (
        <button
          type="button"
          className="guide-neck"
          onClick={() => {
            setChosen("safety");
            if (safety.current) reveal(safety.current);
          }}
        >
          <ShieldAlert aria-hidden="true" />
          <span>
            <b>{headline ?? neck}</b>
            {detail && (
              <small>{detail.charAt(0).toUpperCase() + detail.slice(1)}</small>
            )}
          </span>
          <ChevronRight aria-hidden="true" />
        </button>
      )}
      {children}
      {tabs.length > 0 && (
        <Tabs
          className="guide-tabs"
          value={chosen ?? tabs[0]?.key}
          onValueChange={setChosen}
        >
          <TabsList aria-label="Guide">
            {tabs.map(({ key, label }) => (
              <TabsTrigger
                key={key}
                value={key}
                ref={key === "safety" ? safety : undefined}
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {/* All drawn in one place, so changing tabs never changes the page's height. */}
          <div className="guide-panels">
            {tabs.map(({ key, groups }) => (
              <TabsContent key={key} value={key} forceMount>
                {groups.map(({ name, lines }) => (
                  <div key={name}>
                    {movements.length > 1 && <h4>{name}</h4>}
                    <ul>
                      {lines.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </TabsContent>
            ))}
          </div>
        </Tabs>
      )}
    </>
  );
}

/** Scrolls only the page, never the pager: the tabs' bottom comes into view, or their top if they are taller. */
function reveal(tab: HTMLElement) {
  tab.focus({ preventScroll: true });
  const page = tab.closest(".guide-page");
  const tabs = tab.closest(".guide-tabs");
  if (!page || !tabs) return;
  const view = page.getBoundingClientRect();
  const box = tabs.getBoundingClientRect();
  const top = Math.min(box.bottom - view.bottom, box.top - view.top);
  if (top > 0)
    page.scrollBy({
      top,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
}

export function GuidePicture({ shown }: { shown: Shown[] }) {
  const several = shown.length > 1;
  const next = nextInBlock(
    shown.map(({ movement, done }) => ({ done, sets: movement.sets })),
  );
  const rounds = Math.max(...shown.map(({ movement }) => movement.sets));
  const kind = several ? "Round" : "Set";
  const count =
    next === null
      ? `All ${rounds} ${kind.toLowerCase()}s done`
      : `${kind} ${(shown[next]?.done ?? 0) + 1} of ${rounds}`;
  const last = shown.at(-1)?.movement;
  const rest = last && restText(restLength(last));
  return (
    <div className="guide-picture" data-several={several || undefined}>
      {several && (
        <p className="guide-count guide-round">
          <b>{count}</b>
          <span>
            Rest {rest} after {shown.length > 2 ? "all" : "both"}
          </span>
        </p>
      )}
      {shown.map(({ movement }, index) => {
        const lastText = lastSetsText(movement);
        const rir = movement.rir && `RIR ${movement.rir}`;
        return (
          <div
            // A repeated exercise can sit twice in one superset.
            // biome-ignore lint/suspicious/noArrayIndexKey: the block never reorders
            key={index}
            className="guide-half"
            data-next={(several && index === next) || undefined}
          >
            <Pictures movement={movement} />
            <div className="guide-over">
              {!several && (
                <p className="guide-count">
                  <b>{count}</b>
                  <span>
                    Rest {rest}
                    {rir && ` · ${rir}`}
                  </span>
                </p>
              )}
              <h3 data-long={movement.name.length > 22 || undefined}>
                {movement.name}
              </h3>
              <p className="guide-dose">
                <span className="guide-figure">
                  {movement.sets} <i>×</i> {movement.reps}
                </span>
                {movement.load && <Load text={movement.load} />}
              </p>
              {several && rir && <p className="guide-small">{rir}</p>}
              {lastText && <p className="guide-small">{lastText}</p>}
              {several && index === next && (
                <span className="sr-only">Next set</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The number large and its unit small; a load with no number stays as words. */
function Load({ text }: { text: string }) {
  const [, before, value, after] =
    /^(pin(?:ned)?\s*)?(\d+(?:\.\d+)?)(.*)$/i.exec(text.trim()) ?? [];
  if (!value) return <span className="guide-figure guide-words">{text}</span>;
  return (
    <span className="guide-figure">
      {before && <small>{before}</small>}
      {value}
      {after && <small>{after}</small>}
    </span>
  );
}

/** Two positions crossfade in place of a clip. A picture that fails is dropped, leaving the dark panel. */
function Pictures({ movement }: { movement: PlannedMovement }) {
  const [broken, setBroken] = useState<string[]>([]);
  const lines = useId();
  const urls = [...new Set(movement.card?.pictures)]
    .filter((url) => !broken.includes(url))
    .slice(0, 2);
  return (
    <div className="guide-poses">
      {/* Turns a line drawing's dark strokes white on the dark backdrop. */}
      <svg width="0" height="0" aria-hidden="true">
        <filter id={lines} colorInterpolationFilters="sRGB">
          <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  -.36 -.36 -.36 1.06 0" />
        </filter>
      </svg>
      {urls.map((url, index) => {
        const drawing = /\.png(?:$|[?#])/i.test(url);
        return (
          <img
            key={url}
            src={url}
            alt={`${movement.name} reference ${index + 1}`}
            className={drawing ? "guide-drawing" : "guide-photo"}
            style={drawing ? { filter: `url(#${lines}) sepia(.3)` } : undefined}
            loading="lazy"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setBroken((failed) => [...failed, url])}
          />
        );
      })}
    </div>
  );
}
