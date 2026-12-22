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
import type { ImageType, MediaType } from "./vision.ts";

export type PhotoDeps = Pick<AppOptions, "config" | "database" | "clock">;

const maxBytes = 5 * 1024 * 1024;
const signatures: Record<MediaType, Buffer> = {
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/webp": Buffer.from("RIFF"),
  "application/pdf": Buffer.from("%PDF-"),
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

const imageTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export const reportTypes = [...imageTypes, "application/pdf"] as const;

/** Reads the body, enforcing the accepted types, size limit and signature, then hands it to `handle`. */
export async function withUpload<Type extends MediaType>(
  context: Context<AuthEnv>,
  accepted: readonly Type[],
  handle: (file: Buffer, mediaType: Type) => Promise<Response>,
) {
  const header = context.req.header("Content-Type")?.trim().toLowerCase();
  const mediaType = accepted.find((type) => type === header);
  if (!mediaType)
    return context.json({ error: { code: "unsupported_media_type" } }, 415);
  const limited = await limit(context, async () => {
    const file = Buffer.from(await context.req.arrayBuffer());
    const signature = signatures[mediaType];
    context.res =
      !file.subarray(0, signature.length).equals(signature) ||
      (mediaType === "image/webp" &&
        !file.subarray(8, 12).equals(webpSignature))
        ? context.json({ error: { code: "unsupported_media_type" } }, 415)
        : await handle(file, mediaType);
  });
  return limited ?? context.res;
}

export const withPhotoImage = (
  context: Context<AuthEnv>,
  handle: (image: Buffer, mediaType: ImageType) => Promise<Response>,
) => withUpload(context, imageTypes, handle);
