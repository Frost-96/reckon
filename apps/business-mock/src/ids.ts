import { canonicalHash } from "@reckon/shared";

export function deriveDocumentId(prefix: "AS" | "RS", seed: string, clientRef: string): string {
  const digest = canonicalHash({ kind: prefix, seed, clientRef });
  return `${prefix}-${digest.slice(0, 12).toUpperCase()}`;
}
