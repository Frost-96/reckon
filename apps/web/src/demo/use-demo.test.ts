import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { businessChangingControls, businessRecordsQuery } from "./use-demo.ts";

const taskId = "t-1";
const businessRecords = { customerId: "C1", aftersales: [], intents: [] };

let queryClient: QueryClient;
let unsubscribe: () => void;
let controlAnswer: () => Response;

function stubbedFetch() {
  return vi.fn(async (url: string, init?: RequestInit) =>
    url.endsWith("/business") && (init?.method ?? "GET") === "GET"
      ? Response.json(businessRecords)
      : controlAnswer(),
  );
}

function businessReads(): number {
  return vi
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => String(url).endsWith("/business") && init === undefined)
    .length;
}

beforeEach(async () => {
  vi.stubGlobal("fetch", stubbedFetch());
  controlAnswer = () => new Response(null, { status: 204 });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const observer = new QueryObserver(queryClient, businessRecordsQuery(taskId, "CLOSED"));
  unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(businessReads()).toBe(1));
});

afterEach(() => {
  unsubscribe();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test("a business change the API accepts reads the business records again", async () => {
  await businessChangingControls(queryClient, taskId).changeBusiness([
    { kind: "other_application", id: "AS-DEMO", orderId: "O1", lineId: "L1", quantity: 1 },
  ]);

  expect(businessReads()).toBe(2);
});

test("a dropped write response the API accepts reads the business records again", async () => {
  await businessChangingControls(queryClient, taskId).dropWriteResponse("create_aftersales");

  expect(businessReads()).toBe(2);
});

test("a refused business change leaves the business records as they were read", async () => {
  controlAnswer = () =>
    Response.json(
      { error: { code: "BUSINESS_CHANGE_REFUSED", message: "already in progress" } },
      { status: 409 },
    );

  await expect(
    businessChangingControls(queryClient, taskId).changeBusiness([
      { kind: "other_application", id: "AS-DEMO", orderId: "O1", lineId: "L1", quantity: 1 },
    ]),
  ).rejects.toMatchObject({ code: "BUSINESS_CHANGE_REFUSED" });
  expect(businessReads()).toBe(1);
});
