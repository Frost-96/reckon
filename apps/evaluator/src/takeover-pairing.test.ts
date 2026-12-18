import { expect, test } from "vitest";
import { pairTakeovers } from "./takeover-pairing.ts";

const task = "task-1";

function firing(faultPoint: string, at: number) {
  return { faultPoint, taskId: task, at };
}

function expiry(version: number, at: number, taskId = task) {
  return { taskId, version, at };
}

test("one firing pairs with the one lease expiry after it, and nothing is unplanned", () => {
  const crash = firing("after_write_confirmed:create_aftersales", 1_000);
  const expired = expiry(1, 4_000);

  expect(pairTakeovers([crash], [expired])).toEqual({
    pairs: [{ firing: crash, expiry: expired }],
    unplannedExpiries: [],
  });
});

test("a second expiry after the one a firing paired with is an unplanned takeover", () => {
  const crash = firing("after_write_confirmed:create_aftersales", 1_000);
  const first = expiry(1, 4_000);
  const second = expiry(2, 9_000);

  expect(pairTakeovers([crash], [second, first])).toEqual({
    pairs: [{ firing: crash, expiry: first }],
    unplannedExpiries: [second],
  });
});

test("an expiry before any firing is an unplanned takeover, and the firing pairs with the next one", () => {
  const early = expiry(1, 500);
  const crash = firing("mid_model_stream", 1_000);
  const late = expiry(2, 4_000);

  expect(pairTakeovers([crash], [early, late])).toEqual({
    pairs: [{ firing: crash, expiry: late }],
    unplannedExpiries: [early],
  });
});

test("a firing with no expiry at all pairs with nothing and makes no unplanned takeover", () => {
  const crash = firing("mid_model_stream", 1_000);

  expect(pairTakeovers([crash], [])).toEqual({
    pairs: [{ firing: crash, expiry: null }],
    unplannedExpiries: [],
  });
});

test("a firing whose only expiry came before it pairs with nothing, and that expiry is unplanned", () => {
  const crash = firing("mid_model_stream", 1_000);
  const before = expiry(1, 999);

  expect(pairTakeovers([crash], [before])).toEqual({
    pairs: [{ firing: crash, expiry: null }],
    unplannedExpiries: [before],
  });
});

test("two firings each take their own earliest expiry, one to one, in the order they fired", () => {
  const first = firing("after_read_before_checkpoint", 1_000);
  const second = firing("after_write_confirmed:create_aftersales", 5_000);
  const afterFirst = expiry(1, 4_000);
  const afterSecond = expiry(2, 8_000);

  expect(pairTakeovers([second, first], [afterSecond, afterFirst])).toEqual({
    pairs: [
      { firing: second, expiry: afterSecond },
      { firing: first, expiry: afterFirst },
    ],
    unplannedExpiries: [],
  });
});

test("a firing pairs only with an expiry of its own task", () => {
  const crash = firing("mid_model_stream", 1_000);
  const otherTask = expiry(1, 2_000, "task-2");
  const own = expiry(1, 4_000);

  expect(pairTakeovers([crash], [otherTask, own])).toEqual({
    pairs: [{ firing: crash, expiry: own }],
    unplannedExpiries: [otherTask],
  });
});
