import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { AlignedData, Legend, Series } from "uplot";
import { type BodyUnits, formatBodyWeight, weightUnit } from "./body-units.ts";
import {
  dayTime,
  hint,
  Metric,
  Skeleton,
  sectionHead,
  shortDate,
} from "./profile.tsx";
import {
  chartData,
  historyKey,
  readHistory,
  type WeightHistory,
} from "./profile-api.ts";
import { cn } from "./shared/ui/index.ts";
import { Disclosure, press } from "./slots.tsx";

const row =
  "flex min-h-14 items-center justify-between gap-3 border-b border-border py-2.5 last:border-b-0";

export const weightRanges = [
  ["1M", 30],
  ["3M", 91],
  ["6M", 182],
  ["1Y", 365],
  ["All", null],
] as const;
export type WeightRange = (typeof weightRanges)[number][0];

/** The days within the range, counted back from the latest day so a pause in weigh-ins still shows data. */
function daysInRange(history: WeightHistory, range: WeightRange) {
  const length = weightRanges.find(([name]) => name === range)?.[1] ?? null;
  const last = history.days.at(-1);
  if (length === null || !last) return history.days;
  const start = dayTime(last.day) - (length - 1) * 86_400_000;
  return history.days.filter((entry) => dayTime(entry.day) >= start);
}

type WeighIn = WeightHistory["days"][number] & { reading_kg: number };
const hasReading = (entry: WeightHistory["days"][number]): entry is WeighIn =>
  entry.reading_kg !== null;

export function WeightChart({
  person,
  online,
  entry,
  units = "metric",
}: {
  person: number;
  online: boolean;
  entry?: ReactNode;
  units?: BodyUnits;
}) {
  const [range, setRange] = useState<WeightRange>("3M");
  const history = useQuery({
    queryKey: historyKey(person),
    queryFn: ({ signal }) => readHistory(signal),
    enabled: online,
  });
  const days = useMemo(
    () => (history.data ? daysInRange(history.data, range) : []),
    [history.data, range],
  );
  const chart = useMemo(() => chartData({ days }, units), [days, units]);
  const firstDay = days[0]?.day;
  const weighIns =
    history.data?.readings.filter(
      (reading) => firstDay && reading.day >= firstDay,
    ) ?? [];
  const latest = history.data?.days.findLast(hasReading);
  const trend = history.data?.days.at(-1)?.trend_kg;
  return (
    <section
      aria-label="Weight trend"
      className="grid grid-cols-[minmax(0,1fr)] gap-3 p-0"
    >
      <div className="flex min-h-11 items-center justify-between gap-2">
        <h2 className={sectionHead}>Weight</h2>
        <span className={hint}>{weightUnit(units)}</span>
      </div>
      {history.isError && (
        <p role="alert" className="m-0">
          Couldn’t load weights
        </p>
      )}
      {!history.data ? (
        history.isError ? null : online ? (
          <Skeleton label="Loading weights" className="h-[28.75rem]" />
        ) : (
          <p className={cn(hint, "m-0")}>Unavailable offline</p>
        )
      ) : latest === undefined || trend === undefined ? (
        <p className={cn(hint, "m-0")}>No weigh-ins yet</p>
      ) : (
        <>
          <div className="flex items-baseline gap-6">
            <Metric
              value={formatBodyWeight(latest.reading_kg, units)}
              unit={weightUnit(units)}
              label={`Weigh-in, ${shortDate(latest.day)}`}
            />
            <Metric
              value={formatBodyWeight(trend, units)}
              unit={weightUnit(units)}
              label="Trend"
              secondary
            />
          </div>
          <RangePicker range={range} choose={setRange} />
          <Plot data={chart} series={weightSeries} />
          <div className="flex gap-4.5 text-sm text-ink-2">
            <span className="inline-flex items-center gap-1.5">
              <i className="inline-block h-0.5 w-4.5 bg-accent" />
              Trend
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i className="inline-block size-1.5 rounded-full bg-ink" />
              Weigh-ins
            </span>
          </div>
        </>
      )}
      <div>
        {weighIns.length > 0 && (
          <Disclosure summary="Weigh-ins">
            <ul className="m-0 list-none p-0">
              {weighIns.toReversed().map((weighIn) => (
                <li key={weighIn.id} className={row}>
                  <div className="min-w-0">
                    <span className="numeric font-medium">
                      {formatBodyWeight(weighIn.weight_kg, units)}{" "}
                      {weightUnit(units)}
                    </span>
                    {weighIn.note && (
                      <p
                        className={cn(
                          hint,
                          "m-0 whitespace-pre-wrap wrap-anywhere",
                        )}
                      >
                        {weighIn.note}
                      </p>
                    )}
                  </div>
                  <span className={hint}>{shortDate(weighIn.day)}</span>
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
        {entry && (
          <Disclosure summary="Enter weight manually">{entry}</Disclosure>
        )}
      </div>
    </section>
  );
}

function RangePicker({
  range,
  choose,
}: {
  range: WeightRange;
  choose: (range: WeightRange) => void;
}) {
  return (
    <fieldset className="m-0 flex min-w-0 gap-1 rounded-(--radius) border-0 bg-bg-sunk p-0.75">
      <legend className="sr-only">Range</legend>
      {weightRanges.map(([name]) => (
        <button
          key={name}
          type="button"
          data-slot="range"
          aria-pressed={range === name}
          onClick={() => choose(name)}
          className={cn(
            press,
            "numeric min-h-9 flex-1 cursor-pointer rounded-(--radius-md) border border-transparent text-sm text-ink-2 hover:text-ink pointer-coarse:min-h-11",
            "aria-pressed:border-border-strong aria-pressed:bg-bg aria-pressed:text-ink",
          )}
        >
          {name}
        </button>
      ))}
    </fieldset>
  );
}

/** Reads a color token when uPlot draws, so the canvas follows light and dark. */
export const themeColor = (name: string) => () =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Calls onChange when the system color scheme or the root data-theme changes; returns a stop function. */
export function watchColorScheme(
  view: typeof globalThis,
  onChange: () => void,
) {
  const media = view.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", onChange);
  const observer = new view.MutationObserver(onChange);
  observer.observe(view.document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => {
    media.removeEventListener("change", onChange);
    observer.disconnect();
  };
}

const axis = {
  stroke: themeColor("--color-ink-2"),
  font: '11px "IBM Plex Mono", ui-monospace, monospace',
  grid: { stroke: themeColor("--color-border") },
  ticks: { stroke: themeColor("--color-border") },
};

const weightSeries: Series[] = [
  {},
  {
    label: "Reading",
    stroke: themeColor("--color-ink"),
    paths: () => null,
    points: { show: true, size: 7, fill: themeColor("--color-ink") },
  },
  {
    label: "Trend",
    stroke: themeColor("--color-accent"),
    width: 2,
    spanGaps: true,
  },
];

const noLegend: Legend = { show: false };

export function Plot({
  data,
  series,
  legend = noLegend,
}: {
  data: AlignedData;
  series: Series[];
  legend?: Legend;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let plot: import("uplot") | undefined;
    let active = true;
    let stopWatching: (() => void) | undefined;
    const resize = new ResizeObserver(() =>
      plot?.setSize({ width: element.clientWidth, height: 240 }),
    );
    resize.observe(element);
    // Loaded on demand so uPlot stays out of the first screen's bundle.
    void Promise.all([import("uplot"), import("uplot/dist/uPlot.min.css")])
      .then(([{ default: UPlot }]) => {
        if (!active) return;
        const draw = () =>
          new UPlot(
            {
              width: element.clientWidth,
              height: 240,
              legend,
              series,
              axes: [{ ...axis, grid: { show: false } }, axis],
            },
            data,
            element,
          );
        plot = draw();
        // uPlot fixes its colors when it builds, so a scheme change rebuilds the chart.
        stopWatching = watchColorScheme(globalThis, () => {
          plot?.destroy();
          plot = draw();
        });
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      resize.disconnect();
      stopWatching?.();
      plot?.destroy();
    };
  }, [data, series, legend]);
  return failed ? (
    <p role="alert">Couldn’t load chart</p>
  ) : (
    <div className="weight-chart" ref={container} />
  );
}
