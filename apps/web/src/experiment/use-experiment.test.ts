import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ExperimentExport } from "./experiment-api.ts";
import { experimentQuery, experimentsQuery } from "./use-experiment.ts";

const experimentId = "5f0e8d52-77f0-4a51-9d0c-6d8a3f2b1c11";
const exported: ExperimentExport = {
  experiment: {
    id: experimentId,
    name: "matrix",
    settings: {},
    createdAt: "2026-12-19T00:00:00.000Z",
  },
  cells: [],
  comparisons: [],
  failures: [],
  runs: [],
};

let queryClient: QueryClient;
let answer: (url: string) => Response;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => answer(url)),
  );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

function observe<T>(observer: QueryObserver<T, Error, T, T, string[]>) {
  const unsubscribe = observer.subscribe(() => {});
  return { observer, unsubscribe };
}

test("an experiment's results are read from the task API's experiment export", async () => {
  answer = (url) =>
    url === `/experiments/${experimentId}`
      ? Response.json(exported)
      : new Response(null, { status: 500 });

  const { observer, unsubscribe } = observe(
    new QueryObserver(queryClient, experimentQuery(experimentId)),
  );
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(exported));
  unsubscribe();
});

test("an experiment the API does not know reads as EXPERIMENT_NOT_FOUND, not as empty results", async () => {
  answer = () =>
    Response.json(
      { error: { code: "EXPERIMENT_NOT_FOUND", message: "No such experiment" } },
      { status: 404 },
    );

  const { observer, unsubscribe } = observe(
    new QueryObserver(queryClient, experimentQuery(experimentId)),
  );
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().error).toMatchObject({
      status: 404,
      code: "EXPERIMENT_NOT_FOUND",
    }),
  );
  expect(observer.getCurrentResult().data).toBeUndefined();
  unsubscribe();
});

test("the experiment list is read from the task API", async () => {
  const listed = [{ ...exported.experiment, runs: 3 }];
  answer = (url) =>
    url === "/experiments" ? Response.json(listed) : new Response(null, { status: 500 });

  const { observer, unsubscribe } = observe(new QueryObserver(queryClient, experimentsQuery()));
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(listed));
  unsubscribe();
});
