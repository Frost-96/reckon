import { canonicalHash } from "@reckon/shared";

export function deriveDocumentId(
  prefix: "AS" | "RS",
  seed: string,
  clientRef: string,
  earlierUnderRef: number,
): string {
  const digest = canonicalHash(
    earlierUnderRef === 0
      ? { kind: prefix, seed, clientRef }
      : { kind: prefix, seed, clientRef, earlierUnderRef },
  );
  return `${prefix}-${digest.slice(0, 12).toUpperCase()}`;
}
