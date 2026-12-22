import type { Hono } from "hono";
import type { AuthEnv } from "../auth/middleware.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import {
  type PhotoDeps,
  photoGuards,
  reportTypes,
  withUpload,
} from "./mount.ts";
import { scanCall } from "./scan.ts";
import { createVisionTransport } from "./vision.ts";

export const scanReportPath = "/api/photo/body-scan";

/** Reads one body scan report. Nothing is stored; saving is the person's own save_body_scan call. */
export function mountScanReport(app: Hono<AuthEnv>, deps: PhotoDeps) {
  const transport =
    deps.config.vision &&
    createVisionTransport(
      deps.config.vision,
      fetch,
      configuredEgressPredicate(deps.config),
    );

  app.on(["POST"], [scanReportPath], ...photoGuards(deps), async (context) => {
    if (!transport)
      return context.json({ error: { code: "vision_unavailable" } }, 503);
    return withUpload(context, reportTypes, async (file, mediaType) => {
      const result = await transport(
        file,
        mediaType,
        context.req.raw.signal,
        scanCall,
      );
      if (result.status !== "ok")
        return context.json(
          { error: { code: result.status } },
          result.status === "vision_incomplete" ? 422 : 503,
        );
      const { fields, out_of_range } = result;
      return context.json({ fields, out_of_range }, 200);
    });
  });
}
