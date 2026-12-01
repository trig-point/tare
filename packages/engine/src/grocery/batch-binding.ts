import { createHash } from "node:crypto";

// A successor can prove which batch request last wrote a live binding.
export function batchBindingToken(mutationId: string) {
  const hex = createHash("sha256")
    .update(`${mutationId}:batch-binding`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
