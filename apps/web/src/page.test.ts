import { expect, test } from "vitest";
import { experimentHref, pageOf } from "./page.ts";

test("a task in the URL opens the workbench, an experiment opens its results, neither opens the index", () => {
  expect(pageOf("?task=t-1")).toEqual({ kind: "workbench", taskId: "t-1" });
  expect(pageOf("?task=t-1&view=customer")).toEqual({ kind: "workbench", taskId: "t-1" });
  expect(pageOf("?experiment=e-1")).toEqual({ kind: "experiment", experimentId: "e-1" });
  expect(pageOf("")).toEqual({ kind: "index" });
  expect(pageOf("?task=&experiment=")).toEqual({ kind: "index" });
});

test("the experiment index links to a URL that opens that experiment's results", () => {
  expect(pageOf(experimentHref("5f0e8d52-77f0-4a51-9d0c-6d8a3f2b1c11"))).toEqual({
    kind: "experiment",
    experimentId: "5f0e8d52-77f0-4a51-9d0c-6d8a3f2b1c11",
  });
});
