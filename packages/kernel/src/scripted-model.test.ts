import { expect, test } from "vitest";
import { createScriptedModel, createTurnScriptedModel } from "./index.ts";

const request = { messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("the scripted model streams its reply in fragments that add up to the reply", async () => {
  const model = createScriptedModel([{ content: "您好，请问是哪一笔订单？" }]);
  const fragments: string[] = [];

  const response = await model.complete(request, {
    onTextDelta: (delta) => {
      fragments.push(delta);
    },
  });

  expect(response).toMatchObject({ content: "您好，请问是哪一笔订单？", toolCalls: [] });
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.join("")).toBe("您好，请问是哪一笔订单？");
});

test("the scripted model pushes the next fragment only once the previous one has been taken", async () => {
  const model = createScriptedModel([{ content: "您好，请问是哪一笔订单？" }]);
  const fragments: string[] = [];
  let take = () => {};

  const completing = model.complete(request, {
    onTextDelta: (delta) => {
      fragments.push(delta);
      return new Promise<void>((resolve) => {
        take = resolve;
      });
    },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  await settle();
  expect(fragments).toEqual(["您好，请"]);
  take();
  await settle();
  expect(fragments).toEqual(["您好，请", "问是哪一"]);
  take();
  await settle();
  take();
  expect(await completing).toMatchObject({ content: "您好，请问是哪一笔订单？", toolCalls: [] });
  expect(fragments).toEqual(["您好，请", "问是哪一", "笔订单？"]);
});

test("the scripted model fails a request its script has no response for", async () => {
  const model = createScriptedModel([{ content: "only one" }]);
  await model.complete(request);

  await expect(model.complete(request)).rejects.toThrow(/no response for request #2/);
});

test("the scripted model reports token usage, one token per four characters of the canonical request and reply", async () => {
  const model = createTurnScriptedModel([[{ content: "您好" }]]);
  const withPrompt = {
    ...request,
    messages: [{ role: "system" as const, content: "x".repeat(400) }, ...request.messages],
  };

  const plain = await model.complete(request);
  const again = await model.complete(request);
  const prompted = await model.complete(withPrompt);

  expect(plain.usage).toEqual({ inputTokens: 14, outputTokens: 8 });
  expect(again.usage).toEqual(plain.usage);
  expect(prompted.usage?.inputTokens).toBeGreaterThanOrEqual(14 + 100);
  expect(prompted.usage?.outputTokens).toBe(8);
});

test("the scripted model ends a reply with stop and a reply carrying tool calls with tool_calls", async () => {
  const model = createScriptedModel([
    { content: "您好" },
    { content: "我查一下", toolCalls: [{ name: "query_order", arguments: {} }] },
  ]);

  expect(await model.complete(request)).toMatchObject({ finishReason: "stop" });
  expect(await model.complete(request)).toMatchObject({ finishReason: "tool_calls" });
});
