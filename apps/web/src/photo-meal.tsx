import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, ImageUp, X } from "lucide-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { ApiError, type Session } from "./api.ts";
import {
  cameraConstraints,
  cameraProblem,
  type ScanProblem,
  scanMessages,
} from "./barcode.ts";
import {
  type Candidate,
  canLog,
  drawJpeg,
  estimatePhoto,
  hidesPhoto,
  labelNutrients,
  loggedEarlier,
  logMeal,
  mealId,
  photoMessage,
  photoProbeQuery,
  photoToSend,
  type ReviewPart,
  reviewParts,
  savePhotoProbe,
  searchCandidates,
} from "./photo-api.ts";
import { Button, cn, Input } from "./shared/ui/index.ts";
import { displayNumber, refreshToday } from "./today-api.ts";

const press =
  "transition-transform duration-(--motion-press) ease-move active:scale-[0.97]";
const hint = "text-sm text-ink-2";
const enter =
  "motion-safe:animate-[screen-enter_var(--motion-tab)_var(--motion-ease-enter)]";

type Props = {
  person: Session["user"];
  online: boolean;
  active: boolean;
  startCamera?: boolean;
  onLogged: (message: string) => void;
  manualFallback?: React.ReactNode;
};

export function PhotoMeal({
  person,
  online,
  active,
  startCamera = false,
  onLogged,
  manualFallback,
}: Props) {
  const client = useQueryClient();
  const [camera, setCamera] = useState(startCamera);
  const [problem, setProblem] = useState<ScanProblem | null>(null);
  const [nameTaken, setNameTaken] = useState(false);
  const [parts, setParts] = useState<ReviewPart[]>([]);
  const video = useRef<HTMLVideoElement>(null);
  // Held only until the estimate request starts, so no photo stays in memory.
  const photo = useRef<Blob | Promise<Blob> | null>(null);
  const sent = useRef<string | null>(null);
  const cameraOn = camera && active;

  const estimate = useMutation({
    networkMode: "always",
    retry: 0,
    mutationFn: async () => {
      const image = photo.current;
      photo.current = null;
      if (!image) throw new Error("No photo");
      if (!online || !navigator.onLine) throw new Error("Offline");
      return estimatePhoto(await photoToSend(await image));
    },
    onSuccess: (proposed) => setParts(reviewParts(proposed)),
    onError: (error) => {
      if (hidesPhoto(error))
        client.setQueryData(
          photoProbeQuery(person.id).queryKey,
          savePhotoProbe(person.id, false),
        );
    },
  });
  const log = useMutation({
    networkMode: "always",
    retry: 0,
    mutationFn: () => {
      if (!online || !navigator.onLine) throw new Error("Offline");
      sent.current = mealId(sent.current);
      return logMeal(sent.current, parts);
    },
    onSuccess: ({ count, savedFood }) => {
      setNameTaken(savedFood === "name_taken");
      return finish(count === 1 ? "Logged 1 food" : `Logged ${count} foods`);
    },
    onError: (error) => {
      if (loggedEarlier(error)) return finish("Meal already logged");
    },
  });

  const finish = async (message: string) => {
    sent.current = null;
    setParts([]);
    estimate.reset();
    onLogged(message);
    await refreshToday(client, person.id);
  };

  const send = (image: Blob | Promise<Blob>) => {
    setNameTaken(false);
    photo.current = image;
    sent.current = null;
    setProblem(null);
    setCamera(false);
    setParts([]);
    log.reset();
    estimate.mutate();
  };

  useEffect(() => {
    if (!active) setCamera(false);
  }, [active]);

  useEffect(() => {
    if (!cameraOn) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    const element = video.current;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia(cameraConstraints);
        // A stream granted after the camera closed is stopped here, since cleanup already ran.
        if (stopped || !element) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        element.srcObject = stream;
        await element.play();
      } catch (error) {
        if (stopped) return;
        setProblem(cameraProblem(error));
        setCamera(false);
      }
    })();
    return () => {
      stopped = true;
      for (const track of stream?.getTracks() ?? []) track.stop();
      if (element) element.srcObject = null;
    };
  }, [cameraOn]);

  return (
    <PhotoView
      online={online}
      camera={cameraOn}
      problem={problem}
      estimating={estimate.isPending}
      estimateError={estimate.isError ? photoMessage(estimate.error) : null}
      parts={parts}
      nameTaken={nameTaken}
      logging={log.isPending}
      logFailed={log.isError && !loggedEarlier(log.error)}
      manualFallback={
        !estimate.isPending &&
        parts.length === 0 &&
        (problem || estimate.isError || estimate.isSuccess)
          ? manualFallback
          : undefined
      }
      video={video}
      openCamera={() => {
        setProblem(null);
        estimate.reset();
        setCamera(true);
      }}
      closeCamera={() => setCamera(false)}
      capture={() => {
        const element = video.current;
        if (!element?.videoWidth) return;
        // The frame is drawn before the camera stops; only its encoding is awaited.
        send(drawJpeg(element, element.videoWidth, element.videoHeight));
      }}
      pick={send}
      change={(key, next) =>
        setParts((current) =>
          current.map((part) =>
            part.key === key ? { ...part, ...next } : part,
          ),
        )
      }
      remove={(key) =>
        setParts((current) => current.filter((part) => part.key !== key))
      }
      submit={() => log.mutate()}
    />
  );
}

export function PhotoView(props: {
  online: boolean;
  camera: boolean;
  problem: ScanProblem | null;
  estimating: boolean;
  estimateError: string | null;
  parts: ReviewPart[];
  nameTaken?: boolean;
  logging: boolean;
  logFailed: boolean;
  manualFallback?: React.ReactNode;
  video?: RefObject<HTMLVideoElement | null>;
  openCamera: () => void;
  closeCamera: () => void;
  capture: () => void;
  pick: (file: File) => void;
  change: (key: string, next: Partial<ReviewPart>) => void;
  remove: (key: string) => void;
  submit: () => void;
}) {
  const busy = !props.online || props.estimating || props.logging;
  return (
    <div className="scanner grid gap-3">
      {props.nameTaken && (
        <output className={cn(hint, "m-0")}>
          Not saved: a food with this name exists
        </output>
      )}
      {!props.online && <p className={cn(hint, "m-0")}>Needs a connection</p>}
      <div className="flex flex-wrap gap-2">
        {props.camera ? (
          <>
            <Button
              type="button"
              className={press}
              disabled={busy}
              onClick={props.capture}
            >
              <Camera aria-hidden="true" />
              Capture
            </Button>
            <Button
              type="button"
              variant="secondary"
              className={press}
              onClick={props.closeCamera}
            >
              Close camera
            </Button>
          </>
        ) : (
          <Button
            type="button"
            className={press}
            disabled={busy}
            onClick={props.openCamera}
          >
            <Camera aria-hidden="true" />
            Take photo
          </Button>
        )}
        <label
          className={cn(
            "inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-3 text-sm font-medium pointer-coarse:min-h-[44px] has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50",
            press,
            busy && "pointer-events-none opacity-50",
          )}
        >
          <ImageUp aria-hidden="true" className="size-4" />
          Choose photo
          <input
            type="file"
            accept="image/*"
            className="sr-only"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) props.pick(file);
            }}
          />
        </label>
      </div>
      <video
        ref={props.video}
        hidden={!props.camera}
        muted
        playsInline
        className="aspect-video rounded-(--radius) bg-bg-sunk object-contain"
      />
      {props.problem && props.problem !== "decoder" && (
        <p role="alert">{scanMessages[props.problem]}</p>
      )}
      {props.estimateError && <p role="alert">{props.estimateError}</p>}
      {props.manualFallback}
      {props.estimating ? (
        <div aria-hidden="true" className="grid gap-3">
          {[0, 1].map((row) => (
            <div
              key={row}
              className="h-[392px] motion-safe:animate-pulse rounded-(--radius) bg-bg-sunk"
            />
          ))}
        </div>
      ) : (
        props.parts.length > 0 && (
          <form
            aria-label="Meal parts"
            className={cn("grid max-w-none gap-3", enter)}
            onSubmit={(event) => {
              event.preventDefault();
              props.submit();
            }}
          >
            <fieldset
              disabled={props.logging}
              className="m-0 min-w-0 border-0 p-0"
            >
              <ul className="m-0 grid list-none gap-3 p-0">
                {props.parts.map((part) => (
                  <PartRow
                    key={part.key}
                    part={part}
                    online={props.online}
                    change={(next) => props.change(part.key, next)}
                    remove={() => props.remove(part.key)}
                  />
                ))}
              </ul>
            </fieldset>
            <Button
              type="submit"
              size="lg"
              className={cn(press, "w-full")}
              disabled={busy || !canLog(props.parts)}
            >
              {props.logging ? "Logging..." : "Log meal"}
            </Button>
            {props.logFailed && <p role="alert">Couldn’t log meal</p>}
          </form>
        )
      )}
    </div>
  );
}

function PartRow({
  part,
  online,
  change,
  remove,
}: {
  part: ReviewPart;
  online: boolean;
  change: (next: Partial<ReviewPart>) => void;
  remove: () => void;
}) {
  const candidates = useQuery({
    queryKey: ["food_candidates", part.searchQuery.trim()] as const,
    queryFn: ({ signal }) => searchCandidates(part.searchQuery, signal),
    enabled: online && part.searchQuery.trim() !== "",
    staleTime: 10 * 60_000,
    retry: 0,
  });
  const search = () => {
    const term = part.name.trim();
    if (term && term !== part.searchedName.trim())
      change({ searchedName: term, searchQuery: term, pick: null });
  };
  const packaged = part.servings !== null;
  return (
    <li className="grid gap-3 rounded-(--radius) border border-border bg-surface p-3">
      <div className="flex flex-wrap items-end gap-2">
        <label
          htmlFor={`food-${part.key}`}
          className="grid min-w-0 flex-1 gap-1.5 text-sm font-medium"
        >
          Food
          <Input
            id={`food-${part.key}`}
            value={part.name}
            onChange={(event) => change({ name: event.target.value })}
            onBlur={search}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              search();
            }}
          />
        </label>
        {packaged && (
          <label
            htmlFor={`servings-${part.key}`}
            className="grid w-20 gap-1.5 text-sm font-medium"
          >
            Servings
            <Input
              id={`servings-${part.key}`}
              type="number"
              step="any"
              inputMode="decimal"
              required
              className="numeric text-center"
              value={part.servings ?? ""}
              onChange={(event) => change({ servings: event.target.value })}
            />
          </label>
        )}
        {!part.label && (
          <label
            htmlFor={`grams-${part.key}`}
            className="grid w-24 gap-1.5 text-sm font-medium"
          >
            {packaged ? "Grams per serving" : "Grams"}
            <Input
              id={`grams-${part.key}`}
              type="number"
              step="any"
              inputMode="decimal"
              required
              className="numeric text-center"
              value={part.grams}
              onChange={(event) => change({ grams: event.target.value })}
            />
          </label>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Remove ${part.name}`}
          className={press}
          onClick={remove}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      {part.label && (
        <LabelValues label={part.label} change={(label) => change({ label })} />
      )}
      {!part.label && (
        <p className={cn(hint, "m-0")}>
          Estimate{" "}
          <span className="numeric">
            {displayNumber(part.low)} to {displayNumber(part.high)} g
          </span>
          {packaged && " per serving"}
        </p>
      )}
      <Candidates
        name={part.key}
        pick={part.pick}
        state={
          candidates.data
            ? candidates.data
            : candidates.isError
              ? candidates.error
              : online
                ? "loading"
                : "offline"
        }
        choose={part.label ? undefined : (pick) => change({ pick })}
      />
    </li>
  );
}

function LabelValues({
  label,
  change,
}: {
  label: NonNullable<ReviewPart["label"]>;
  change: (label: NonNullable<ReviewPart["label"]>) => void;
}) {
  const id = useId();
  return (
    <fieldset className="m-0 grid grid-cols-3 gap-2 border-0 p-0">
      <legend className="mb-2 p-0 text-sm font-medium">Package label</legend>
      <p className={cn(hint, "col-span-full m-0")}>
        Per serving ({displayNumber(label.serving_size)} {label.serving_unit})
      </p>
      {labelNutrients.map(([key, title]) => (
        <label
          key={key}
          htmlFor={`${id}-${key}`}
          className="grid gap-1 text-sm"
        >
          {title}
          <Input
            id={`${id}-${key}`}
            type="text"
            inputMode="decimal"
            value={label[key]}
            onChange={(event) =>
              change({ ...label, [key]: event.target.value })
            }
          />
        </label>
      ))}
    </fieldset>
  );
}

function Candidates({
  name,
  pick,
  state,
  choose,
}: {
  name: string;
  pick: Candidate | null;
  state: Candidate[] | Error | "loading" | "offline";
  choose?: (pick: Candidate) => void;
}) {
  const CandidateRow = choose ? "label" : "div";
  if (state === "offline") return null;
  if (state === "loading")
    return (
      <div
        aria-hidden="true"
        className="h-[252px] motion-safe:animate-pulse rounded-md bg-bg-sunk"
      />
    );
  if (state instanceof Error)
    return (
      <p role="alert" className="m-0">
        {state instanceof ApiError && state.code === "lookup_unavailable"
          ? "Food search is off"
          : "Couldn’t search foods"}
      </p>
    );
  if (state.length === 0) return <p className={cn(hint, "m-0")}>No matches</p>;
  return (
    <fieldset className="m-0 grid gap-1 border-0 p-0">
      <legend className="mb-1 p-0 text-sm font-medium">
        Similar foods online
      </legend>
      {state.map((candidate) => (
        <CandidateRow
          key={candidate.fdc_id}
          className={cn(
            "flex min-h-11 items-center gap-3 rounded-md px-2 py-1.5",
            choose &&
              "cursor-pointer transition-colors duration-(--motion-press) hover:bg-bg-sunk has-[:checked]:bg-bg-sunk",
            choose && press,
          )}
        >
          {choose && (
            <input
              type="radio"
              name={`candidate-${name}`}
              className="m-0 size-4 w-4 shrink-0 accent-accent"
              checked={pick?.fdc_id === candidate.fdc_id}
              onChange={() => choose(candidate)}
            />
          )}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="block text-sm">{candidate.name}</span>
            <span className="block text-xs text-ink-2">
              {candidate.brand ?? candidate.data_type}
            </span>
          </span>
          <span className="numeric text-sm text-ink-2">
            {candidate.kcal_per_100g === null
              ? "Unknown"
              : `${displayNumber(candidate.kcal_per_100g)} kcal/100 g`}
          </span>
        </CandidateRow>
      ))}
    </fieldset>
  );
}
