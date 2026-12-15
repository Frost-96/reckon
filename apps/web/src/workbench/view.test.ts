import { expect, test } from "vitest";
import { panelsOf, searchWithView, viewOf } from "./view.ts";

test("view=customer opens the customer view; any other value or none opens the split view", () => {
  expect(viewOf("?task=t-1&view=customer")).toBe("customer");
  expect(viewOf("?view=customer&task=t-1")).toBe("customer");
  expect(viewOf("?task=t-1")).toBe("split");
  expect(viewOf("?task=t-1&view=split")).toBe("split");
  expect(viewOf("?task=t-1&view=Customer")).toBe("split");
  expect(viewOf("?task=t-1&view=")).toBe("split");
  expect(viewOf("")).toBe("split");
});

test("switching writes the view back into the URL and keeps the task", () => {
  expect(searchWithView("?task=t-1", "customer")).toBe("?task=t-1&view=customer");
  expect(searchWithView("?task=t-1&view=customer", "split")).toBe("?task=t-1");
  expect(searchWithView("?view=customer&task=t-1", "customer")).toBe("?view=customer&task=t-1");
  expect(searchWithView("?task=t-1&view=other", "customer")).toBe("?task=t-1&view=customer");
});

test("a URL written for a view opens that view again after a refresh", () => {
  expect(viewOf(searchWithView("?task=t-1", "customer"))).toBe("customer");
  expect(viewOf(searchWithView("?task=t-1&view=customer", "split"))).toBe("split");
});

test("the split view shows the conversation, timeline, write intents and, with demo controls, the business records", () => {
  expect([...panelsOf("split", { demo: true })].sort()).toEqual(
    ["business", "conversation", "demo_controls", "timeline", "write_intents"].sort(),
  );
  expect([...panelsOf("split", { demo: false })].sort()).toEqual(
    ["conversation", "timeline", "write_intents"].sort(),
  );
});

test("the customer view hides the timeline, write intents and business records but keeps the demo controls", () => {
  expect([...panelsOf("customer", { demo: true })].sort()).toEqual(
    ["conversation", "demo_controls"].sort(),
  );
  expect([...panelsOf("customer", { demo: false })]).toEqual(["conversation"]);
});
