import { z as zod } from "zod";
import {
  type Envelope,
  openSecret,
  sealSecret,
} from "../auth/secret-envelope.ts";

export type { Envelope } from "../auth/secret-envelope.ts";

const pairSchema = zod.strictObject({
  access_token: zod.string().min(1),
  refresh_token: zod.string().min(1),
});
export type TokenPair = zod.infer<typeof pairSchema>;
const aad = (owner: number) => (version: number) =>
  Buffer.from(`oura:${owner}:${version}`);

export function encryptPair(
  pair: TokenPair,
  owner: number,
  key: Buffer,
): Envelope {
  return sealSecret(JSON.stringify(pairSchema.parse(pair)), key, aad(owner));
}

export function decryptPair(
  envelope: Envelope,
  owner: number,
  key: Buffer | undefined,
): TokenPair | null {
  const text = openSecret(envelope, key, aad(owner));
  if (text === null) return null;
  try {
    return pairSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}
