import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

export const envelopeSchema = z.strictObject({
  version: z.int(),
  ciphertext: z.string(),
  iv: z.string(),
  tag: z.string(),
});
export type Envelope = z.infer<typeof envelopeSchema>;
type AuthenticatedData = (version: number) => Buffer;

const version = 1;
const tagBytes = 16;

export function sealSecret(
  text: string,
  key: Buffer,
  aad: AuthenticatedData,
): Envelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: tagBytes,
  });
  cipher.setAAD(aad(version));
  const ciphertext = Buffer.concat([
    cipher.update(text, "utf8"),
    cipher.final(),
  ]);
  return {
    version,
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function openSecret(
  envelope: Envelope,
  key: Buffer | undefined,
  aad: AuthenticatedData,
): string | null {
  if (!key || envelope.version !== version) return null;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64"),
      { authTagLength: tagBytes },
    );
    decipher.setAAD(aad(envelope.version));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
