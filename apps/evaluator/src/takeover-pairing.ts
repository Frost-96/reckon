export interface TaskMoment {
  taskId: string;
  at: number;
}

export interface TakeoverPairing<F, E> {
  pairs: { firing: F; expiry: E | null }[];
  unplanned: E[];
}

export function pairTakeovers<F extends TaskMoment, E extends TaskMoment>(
  firings: readonly F[],
  expiries: readonly E[],
): TakeoverPairing<F, E> {
  const byTime = [...expiries].sort((a, b) => a.at - b.at);
  const taken = new Set<E>();
  const expiryOf = new Map<F, E>();
  for (const firing of [...firings].sort((a, b) => a.at - b.at)) {
    const next = byTime.find(
      (expiry) => !taken.has(expiry) && expiry.taskId === firing.taskId && expiry.at >= firing.at,
    );
    if (next !== undefined) {
      taken.add(next);
      expiryOf.set(firing, next);
    }
  }
  return {
    pairs: firings.map((firing) => ({ firing, expiry: expiryOf.get(firing) ?? null })),
    unplanned: expiries.filter((expiry) => !taken.has(expiry)),
  };
}
