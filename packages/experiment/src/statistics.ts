export interface RateInterval {
  successes: number;
  trials: number;
  rate: number;
  lower: number;
  upper: number;
}

const z95 = 1.959963984540054;

export function wilsonInterval(successes: number, trials: number): RateInterval | null {
  if (trials === 0) {
    return null;
  }
  const rate = successes / trials;
  const zz = z95 * z95;
  const scale = 1 + zz / trials;
  const centre = (rate + zz / (2 * trials)) / scale;
  const halfWidth =
    (z95 * Math.sqrt((rate * (1 - rate)) / trials + zz / (4 * trials * trials))) / scale;
  return {
    successes,
    trials,
    rate,
    lower: successes === 0 ? 0 : Math.max(0, centre - halfWidth),
    upper: successes === trials ? 1 : Math.min(1, centre + halfWidth),
  };
}

export function mcnemarExact(onlyFirst: number, onlySecond: number): number {
  const discordant = onlyFirst + onlySecond;
  const fewer = Math.min(onlyFirst, onlySecond);
  let logProbability = discordant * Math.log(0.5);
  let tail = 0;
  for (let successes = 0; successes <= fewer; successes += 1) {
    tail += Math.exp(logProbability);
    logProbability += Math.log((discordant - successes) / (successes + 1));
  }
  return Math.min(1, 2 * tail);
}

export interface Spread {
  count: number;
  median: number;
  p90: number;
}

function quantile(sorted: readonly number[], q: number): number {
  const position = (sorted.length - 1) * q;
  const below = Math.floor(position);
  const low = sorted[below] ?? Number.NaN;
  const high = sorted[Math.min(below + 1, sorted.length - 1)] ?? Number.NaN;
  return low + (high - low) * (position - below);
}

export function spread(samples: readonly number[]): Spread | null {
  if (samples.length === 0) {
    return null;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: sorted.length, median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9) };
}
