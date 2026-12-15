import { type Message, TaskApiError, type TimelineEvent } from "../task-api.ts";

export interface OrderLine {
  orderId: string;
  lineId: string;
  quantity: number;
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function orderLineIn(value: unknown): OrderLine | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { orderId, lineId, quantity } = value as Record<string, unknown>;
  return typeof orderId === "string" &&
    typeof lineId === "string" &&
    typeof quantity === "number" &&
    Number.isInteger(quantity) &&
    quantity > 0
    ? { orderId, lineId, quantity }
    : undefined;
}

function namedInTimeline(event: TimelineEvent): unknown {
  switch (event.kind) {
    case "tool_step":
      return parsed(event.arguments);
    case "write_intent":
      return event.parameters;
    default:
      return undefined;
  }
}

export function orderLinesOf(
  messages: readonly Message[],
  events: readonly TimelineEvent[],
): OrderLine[] {
  const named = [
    ...events.map(namedInTimeline),
    ...messages.map(({ payload }) =>
      payload?.kind === "confirmation_request" ? payload.parameters : undefined,
    ),
  ];
  const lines = new Map<string, OrderLine>();
  for (const line of named.map(orderLineIn)) {
    if (line !== undefined) {
      lines.set(`${line.orderId}/${line.lineId}`, line);
    }
  }
  return [...lines.values()];
}

export type DemoRefusal = { kind: "already_planned" } | { kind: "notice"; message: string };

const taskHasNoRun =
  "这个任务不属于任何运行，演示控制作用不到它。请用 pnpm demo:prepare <scenario.json> 准备任务，再打开它打印出的链接。";

export function demoRefusalOf(error: unknown): DemoRefusal {
  if (!(error instanceof TaskApiError)) {
    return { kind: "notice", message: `演示控制没有发出去：${String(error)}` };
  }
  if (error.status === 409 && error.code === "FAULT_ALREADY_PLANNED") {
    return { kind: "already_planned" };
  }
  if (error.status === 409 && error.code === "TASK_HAS_NO_RUN") {
    return { kind: "notice", message: taskHasNoRun };
  }
  return {
    kind: "notice",
    message: error.code === undefined ? error.message : `${error.code}：${error.message}`,
  };
}
