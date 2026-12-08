import type { Hono } from "hono";
import type { AuthEnv } from "../auth/middleware.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { photoEstimate } from "./estimate-schema.ts";
import { type PhotoDeps, photoGuards, withPhotoImage } from "./mount.ts";
import { createVisionEstimator, type VisionEstimator } from "./vision.ts";

export const photoEstimatePath = "/api/photo/estimate";
export interface PhotoOptions {
  vision?: VisionEstimator;
}

export function mountPhotoEstimate(
  app: Hono<AuthEnv>,
  deps: PhotoDeps & PhotoOptions,
) {
  const estimate =
    deps.config.vision &&
    (deps.vision ??
      createVisionEstimator(
        deps.config.vision,
        fetch,
        configuredEgressPredicate(deps.config),
      ));

  app.on(
    ["POST"],
    [photoEstimatePath],
    ...photoGuards(deps),
    async (context) => {
      if (!estimate)
        return context.json({ error: { code: "vision_unavailable" } }, 503);
      try {
        return await withPhotoImage(context, async (image, mediaType) => {
          const result = await estimate(
            image,
            mediaType,
            context.req.raw.signal,
          );
          if (result.status !== "ok")
            return context.json({ error: { code: result.status } }, 503);
          const parsed = photoEstimate.safeParse(result.estimate);
          if (!parsed.success)
            return context.json(
              { error: { code: "vision_invalid_response" } },
              503,
            );
          return parsed.data.parts.length
            ? context.json(parsed.data, 200)
            : context.json({ error: { code: "vision_no_food" } }, 422);
        });
      } catch {
        return context.json({ error: { code: "vision_failed" } }, 503);
      }
    },
  );
}
