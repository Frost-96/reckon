import type { WriteIntentView } from "./business-package.ts";
import { inconclusive } from "./verification.ts";
import { tookEffect, type WriteIntent } from "./write-intents.ts";

export function writeIntentView(intent: WriteIntent): WriteIntentView {
  const { tool, operation, operationId, state, parameters, result, error } = intent;
  return {
    tool,
    operation,
    operationId,
    state,
    parameters,
    result,
    error,
    verification:
      state === "VERIFIED_DONE"
        ? "done"
        : state === "VERIFIED_ABSENT"
          ? "absent"
          : state === "HANDOFF" && error?.code === inconclusive.code
            ? "inconclusive"
            : null,
    tookEffect: tookEffect(state),
  };
}
