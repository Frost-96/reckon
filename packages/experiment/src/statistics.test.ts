import { describe, expect, test } from "vitest";
import { mcnemarExact, spread, wilsonInterval } from "./statistics.ts";

describe("Wilson 95% interval, against Newcombe (1998) Table I, method 3, and statsmodels 0.15 proportion_confint(method='wilson')", () => {
  test.each([
    { successes: 81, trials: 263, lower: 0.2552885198782742, upper: 0.36620957698280004 },
    { successes: 15, trials: 148, lower: 0.06238639953073628, upper: 0.16048724172330803 },
    { successes: 0, trials: 20, lower: 0, upper: 0.1611251580528194 },
    { successes: 1, trials: 29, lower: 0.006113214292762667, upper: 0.17175521879320294 },
  ])("$successes of $trials", ({ successes, trials, lower, upper }) => {
    const interval = wilsonInterval(successes, trials);

    expect(interval?.lower).toBeCloseTo(lower, 12);
    expect(interval?.upper).toBeCloseTo(upper, 12);
    expect(interval?.rate).toBeCloseTo(successes / trials, 12);
  });

  test("every trial a success mirrors none: 20 of 20 runs from 0.8388748419471804 to exactly 1", () => {
    const interval = wilsonInterval(20, 20);

    expect(interval?.lower).toBeCloseTo(0.8388748419471804, 12);
    expect(interval?.upper).toBe(1);
  });

  test("no success at all starts at exactly 0", () => {
    expect(wilsonInterval(0, 20)?.lower).toBe(0);
  });

  test("no trials give no interval", () => {
    expect(wilsonInterval(0, 0)).toBeNull();
  });
});

describe("McNemar exact test, against statsmodels 0.15 mcnemar(table, exact=True).pvalue", () => {
  test.each([
    { onlyFirst: 2, onlySecond: 8, p: 0.109375 },
    { onlyFirst: 0, onlySecond: 5, p: 0.0625 },
    { onlyFirst: 9, onlySecond: 3, p: 0.14599609375 },
    { onlyFirst: 30, onlySecond: 45, p: 0.10534226887460482 },
    { onlyFirst: 7, onlySecond: 7, p: 1 },
  ])("$onlyFirst against $onlySecond discordant pairs", ({ onlyFirst, onlySecond, p }) => {
    expect(mcnemarExact(onlyFirst, onlySecond)).toBeCloseTo(p, 12);
  });

  test("no discordant pairs give p = 1", () => {
    expect(mcnemarExact(0, 0)).toBe(1);
  });
});

describe("median and P90, against numpy 2.5 median and percentile(q=90) with linear interpolation", () => {
  test.each([
    { samples: [3], median: 3, p90: 3 },
    { samples: [5, 1], median: 3, p90: 4.6 },
    { samples: [4, 1, 3, 2], median: 2.5, p90: 3.7 },
    { samples: [12, 7, 3, 4.4, 9], median: 7, p90: 10.8 },
    { samples: [2, 9, 4, 6, 1, 8, 7, 3, 5], median: 5, p90: 8.2 },
    { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], median: 6.5, p90: 10.9 },
  ])("$samples", ({ samples, median, p90 }) => {
    const summary = spread(samples);

    expect(summary?.count).toBe(samples.length);
    expect(summary?.median).toBeCloseTo(median, 12);
    expect(summary?.p90).toBeCloseTo(p90, 12);
  });

  test("no samples give no spread", () => {
    expect(spread([])).toBeNull();
  });
});
