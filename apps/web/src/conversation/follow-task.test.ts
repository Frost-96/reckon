import { setTimeout as sleep } from "node:timers/promises";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { businessRecordsQuery } from "../demo/use-demo.ts";
import type { Message, TimelineEntry, TimelineEvent } from "../task-api.ts";
import { followTask, messagesQuery, timelineQuery } from "./use-task-conversation.ts";

const taskId = "t-1";

class FakeEventSource {
  static readonly CLOSED = 2;
  static opened: FakeEventSource[] = [];
  readyState = 1;
  private readonly listeners = new Map<string, Array<(event: { data: string }) => void>>();

  constructor() {
    FakeEventSource.opened.push(this);
  }

  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) });
    }
  }
}

let queryClient: QueryClient;
let stop: () => void;
let unsubscribe: () => void;
let listedTimeline: TimelineEvent[] = [];
let listedMessages: Message[] = [];

function businessReads(): number {
  return vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/business")).length;
}

function latestStream(): FakeEventSource {
  const stream = FakeEventSource.opened.at(-1);
  if (stream === undefined) {
    throw new Error("No event stream was opened");
  }
  return stream;
}

let nextId = 0;

function pushed(entry: TimelineEntry): TimelineEvent {
  nextId += 1;
  return {
    ...entry,
    id: nextId,
    at: new Date(Date.UTC(2026, 11, 15, 10, 0, nextId)).toISOString(),
  };
}

const writeIntentEvent = pushed({
  kind: "write_intent",
  turn: 1,
  operationId: "op-1",
  tool: "submit_return",
  operation: "create_aftersales",
  from: "SENT",
  to: "UNKNOWN",
  parameters: {},
  deadline: null,
  result: null,
  error: null,
});

const recheckEvent = pushed({
  kind: "recheck",
  version: 2,
  turn: 1,
  afterSeq: 3,
  reads: [],
  changes: [],
  disposition: "continue",
  reason: null,
});

const handoffEvent = pushed({
  kind: "handoff",
  turn: 1,
  info: {
    reason: "unavailable",
    trigger: null,
    customerRequest: { messages: [], confirmed: null },
    writeIntents: [],
    lastAgentMessage: null,
    nextStep: "manual review",
  },
  summary: "handed off",
});

const toolStepEvent = pushed({
  kind: "tool_step",
  turn: 1,
  seq: 1,
  status: "ok",
  attempt: 1,
  tool: "query_order",
  arguments: "{}",
  output: {},
});

beforeEach(async () => {
  FakeEventSource.opened = [];
  listedTimeline = [];
  listedMessages = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/business")) {
        return Response.json({ customerId: "C1", aftersales: [], intents: [] });
      }
      if (url.endsWith("/timeline")) {
        return Response.json(listedTimeline);
      }
      if (url.endsWith("/messages")) {
        return Response.json(listedMessages);
      }
      return Response.json({
        id: taskId,
        customerId: "C1",
        runId: "r-1",
        state: "RUNNING",
        turn: 1,
      });
    }),
  );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unsubscribe = new QueryObserver(queryClient, businessRecordsQuery(taskId, "CLOSED")).subscribe(
    () => {},
  );
  await vi.waitFor(() => expect(businessReads()).toBe(1));
  stop = followTask(queryClient, taskId, {
    onStatus: () => {},
    onSubscribed: () => {},
    onDraft: () => {},
  });
});

afterEach(() => {
  stop();
  unsubscribe();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("the business records are read again when the event stream opens", async () => {
  latestStream().emit("open");

  await vi.waitFor(() => expect(businessReads()).toBe(2));
});

test("the business records are read again when the event stream reopens after dropping", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dropped = latestStream();
  dropped.emit("open");
  await vi.waitFor(() => expect(businessReads()).toBe(2));

  dropped.close();
  dropped.emit("error");
  vi.runOnlyPendingTimers();
  latestStream().emit("open");

  expect(FakeEventSource.opened).toHaveLength(2);
  await vi.waitFor(() => expect(businessReads()).toBe(3));
});

test.each([
  ["write intent", writeIntentEvent],
  ["recheck", recheckEvent],
  ["handoff", handoffEvent],
])("a pushed %s event reads the business records again", async (_, event) => {
  latestStream().emit("timeline", event);

  await vi.waitFor(() => expect(businessReads()).toBe(2));
});

test("a pushed tool step leaves the business records as they were read", async () => {
  latestStream().emit("timeline", toolStepEvent);
  await sleep(50);

  expect(businessReads()).toBe(1);
});

function reopenAfterDropping(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dropped = latestStream();
  dropped.close();
  dropped.emit("error");
  vi.runOnlyPendingTimers();
  latestStream().emit("open");
}

function agentSaid(seq: number): Message {
  return {
    turn: 1,
    seq,
    role: "agent",
    content: `reply ${seq}`,
    payload: null,
    createdAt: new Date(Date.UTC(2026, 11, 15, 10, 0, seq)).toISOString(),
  };
}

test("timeline events missed while the stream was down show up once it reopens, each event once", async () => {
  const [first, second, third] = [
    writeIntentEvent,
    toolStepEvent,
    pushed({ kind: "lease", turn: 1, version: 2, event: "expired", owner: "executor-a" }),
  ];
  listedTimeline = [first];
  const observer = new QueryObserver(queryClient, timelineQuery(queryClient, taskId));
  const stopObserving = observer.subscribe(() => {});
  latestStream().emit("open");
  latestStream().emit("timeline", second);
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data?.map(({ id }) => id)).toEqual([first.id, second.id]),
  );

  listedTimeline = [first, second, third];
  reopenAfterDropping();

  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data?.map(({ id }) => id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]),
  );
  stopObserving();
});

test("messages missed while the stream was down show up once it reopens, each message once", async () => {
  listedMessages = [agentSaid(1)];
  const observer = new QueryObserver(queryClient, messagesQuery(queryClient, taskId));
  const stopObserving = observer.subscribe(() => {});
  latestStream().emit("open");
  latestStream().emit("message", agentSaid(2));
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data?.map(({ seq }) => seq)).toEqual([1, 2]),
  );

  listedMessages = [agentSaid(1), agentSaid(2), agentSaid(3)];
  reopenAfterDropping();

  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data?.map(({ seq }) => seq)).toEqual([1, 2, 3]),
  );
  stopObserving();
});
