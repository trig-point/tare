import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  type AuthEnv,
  authenticatedPerson,
  currentPerson,
  requireRequestedWith,
  sessionAuth,
} from "../auth/middleware.ts";
import type { AppOptions } from "../auth/routes.ts";
import { resolveGrocyOwner } from "../grocy/config.ts";
import { personGuard } from "../operations/http.ts";
import { OperationError } from "../operations/registry.ts";
import type { ImageType } from "./vision.ts";

export type PhotoDeps = Pick<AppOptions, "config" | "database" | "clock">;

const maxBytes = 5 * 1024 * 1024;
const signatures: Record<ImageType, Buffer> = {
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/webp": Buffer.from("RIFF"),
};
const webpSignature = Buffer.from("WEBP");

/** Every raw photo route mounts through this: one credential, header, person, cache, and owner policy. */
export function photoGuards(
  deps: PhotoDeps,
  options: { ownerOnly?: boolean } = {},
): MiddlewareHandler<AuthEnv>[] {
  const { config, database, clock } = deps;
  return [
    async (context, next) => {
      context.header("Cache-Control", "no-store");
      await next();
    },
    config.identity.mode === "access"
      ? authenticatedPerson
      : sessionAuth(database, clock),
    async (context, next) => {
      const credential = context.get("credential");
      if (credential !== "session" && credential !== "access")
        return context.json({ error: { code: "forbidden" } }, 403);
      await next();
    },
    personGuard,
    requireRequestedWith,
    async (context, next) => {
      if (options.ownerOnly) {
        if (!config.grocy) throw new OperationError(503, "pantry_disabled");
        if (
          resolveGrocyOwner(database, config.grocy) !==
          currentPerson(context).id
        )
          throw new OperationError(404, "grocery_not_found");
      }
      await next();
    },
  ];
}

const limit = bodyLimit({
  maxSize: maxBytes,
  onError: (context) =>
    context.json({ error: { code: "body_too_large" } }, 413),
});

/** Reads the image body, enforcing the size limit and signature check, then hands it to `handle`. */
export async function withPhotoImage(
  context: Context<AuthEnv>,
  handle: (image: Buffer, mediaType: ImageType) => Promise<Response>,
) {
  const mediaType = context.req.header("Content-Type")?.trim().toLowerCase();
  if (
    mediaType !== "image/jpeg" &&
    mediaType !== "image/png" &&
    mediaType !== "image/webp"
  )
    return context.json({ error: { code: "unsupported_media_type" } }, 415);
  const limited = await limit(context, async () => {
    const image = Buffer.from(await context.req.arrayBuffer());
    const signature = signatures[mediaType];
    context.res =
      !image.subarray(0, signature.length).equals(signature) ||
      (mediaType === "image/webp" &&
        !image.subarray(8, 12).equals(webpSignature))
        ? context.json({ error: { code: "unsupported_media_type" } }, 415)
        : await handle(image, mediaType);
  });
  return limited ?? context.res;
}
