import { environmentManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { businessRecordsQuery } from "./use-demo.ts";

const taskId = "t-1";

let queryClient: QueryClient;
let stopObserving: () => void = () => {};

function businessReads(): number {
  return vi.mocked(fetch).mock.calls.length;
}

beforeEach(() => {
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ customerId: "C1", aftersales: [], intents: [] })),
  );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  stopObserving();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  environmentManager.setIsServer(() => typeof window === "undefined");
});

test.each(["RUNNING", "WAITING_USER", "WAITING_EXTERNAL", "HANDED_OFF"] as const)(
  "while the task is %s, the business records are read again every 3 seconds",
  async (state) => {
    stopObserving = new QueryObserver(queryClient, businessRecordsQuery(taskId, state)).subscribe(
      () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(businessReads()).toBe(1);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(businessReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(businessReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(businessReads()).toBe(3);
  },
);

test("once the task is closed, the business records are no longer read on a timer", async () => {
  const observer = new QueryObserver(queryClient, businessRecordsQuery(taskId, "RUNNING"));
  stopObserving = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(3_000);
  expect(businessReads()).toBe(2);

  observer.setOptions(businessRecordsQuery(taskId, "CLOSED"));
  await vi.advanceTimersByTimeAsync(0);
  const readsWhenClosed = businessReads();
  await vi.advanceTimersByTimeAsync(30_000);

  expect(businessReads()).toBe(readsWhenClosed);
});

test("a task already closed has its business records read once, with no polling", async () => {
  stopObserving = new QueryObserver(queryClient, businessRecordsQuery(taskId, "CLOSED")).subscribe(
    () => {},
  );
  await vi.advanceTimersByTimeAsync(30_000);

  expect(businessReads()).toBe(1);
});
