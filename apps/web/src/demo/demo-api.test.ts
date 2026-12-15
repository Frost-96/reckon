import { afterEach, expect, test, vi } from "vitest";
import { changeBusiness, dropWriteResponse, fetchDemoControls } from "./demo-api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function answering(response: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(response));
}

test("a stack with demo controls offers the fault points and effects it lists", async () => {
  answering(async () =>
    Response.json({ faultPoints: ["after_prepared", "mid_model_stream"], faultEffects: ["crash"] }),
  );

  expect(await fetchDemoControls()).toEqual({
    faultPoints: ["after_prepared", "mid_model_stream"],
    faultEffects: ["crash"],
  });
});

test.each([
  [
    "has no demo routes",
    async () => Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 }),
  ],
  ["fails", async () => new Response("bad gateway", { status: 502 })],
  ["answers 204 instead of 200", async () => new Response(null, { status: 204 })],
  [
    "cannot be reached",
    async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    },
  ],
])("no demo controls when the task API %s", async (_, response) => {
  answering(response);

  expect(await fetchDemoControls()).toBeNull();
});

test("controls the API answers with 204 No Content resolve as done", async () => {
  answering(async () => new Response(null, { status: 204 }));

  await expect(dropWriteResponse("t-1", "create_aftersales")).resolves.toBeUndefined();
  await expect(
    changeBusiness("t-1", [
      { kind: "other_application", id: "AS-DEMO", orderId: "O1", lineId: "L1", quantity: 1 },
    ]),
  ).resolves.toBeUndefined();
});
