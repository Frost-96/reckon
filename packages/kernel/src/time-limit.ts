export interface TimeLimit {
  limitMs: number;
  leaseSignal: AbortSignal | "ignored";
}

const stoppedWaiting = Symbol("stopped waiting");

export async function withinTimeLimit<Answer, TimedOut>(
  { limitMs, leaseSignal }: TimeLimit,
  call: (signal: AbortSignal) => Promise<Answer>,
  onTimeout: (timeout: unknown) => TimedOut,
): Promise<Answer | TimedOut> {
  const lease = leaseSignal === "ignored" ? undefined : leaseSignal;
  lease?.throwIfAborted();
  const calling = new AbortController();
  const stopped = Promise.withResolvers<typeof stoppedWaiting>();
  const stopWaiting = (reason: unknown) => {
    stopped.resolve(stoppedWaiting);
    calling.abort(reason);
  };
  const timeout = new DOMException(`No answer within ${limitMs} ms`, "TimeoutError");
  const timer = setTimeout(() => stopWaiting(timeout), limitMs);
  const onLeaseLost = () => stopWaiting(lease?.reason);
  lease?.addEventListener("abort", onLeaseLost);
  try {
    const first = await Promise.race([stopped.promise, call(calling.signal)]);
    if (first !== stoppedWaiting) {
      return first;
    }
  } finally {
    clearTimeout(timer);
    lease?.removeEventListener("abort", onLeaseLost);
  }
  if (calling.signal.reason === timeout) {
    return onTimeout(timeout);
  }
  throw calling.signal.reason;
}
