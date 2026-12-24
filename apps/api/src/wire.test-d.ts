import type { postCustomerMessage, TaskNotification, UserVisibleMessage } from "@reckon/kernel";
import { expectTypeOf, test } from "vitest";
import type { ExperimentExport, ListedExperiment } from "./experiment-wire.ts";
import type { experimentExportView, listedExperimentView } from "./experiments.ts";
import type { DraftDelta, Message, PostedMessage, Task, TimelineEvent } from "./task-wire.ts";
import type { messageView, taskView, timelineView } from "./tasks.ts";

type AsJson<T> = unknown extends T
  ? unknown
  : T extends Date
    ? string
    : T extends readonly (infer Item)[]
      ? AsJson<Item>[]
      : T extends object
        ? { -readonly [Field in keyof T]: AsJson<T[Field]> }
        : T;

type Sent<View extends (...args: never) => unknown> = AsJson<Awaited<ReturnType<View>>>;

test("a task is sent with exactly the declared fields", () => {
  expectTypeOf<Sent<typeof taskView>>().toEqualTypeOf<AsJson<Task>>();
});

test("a message is sent with exactly the declared fields, down to its payload", () => {
  expectTypeOf<Sent<typeof messageView>>().toEqualTypeOf<AsJson<Message>>();
});

test("a posted message is answered with exactly the declared fields", () => {
  expectTypeOf<Sent<typeof postCustomerMessage>>().toEqualTypeOf<AsJson<PostedMessage>>();
});

test("a timeline event is sent with exactly the declared fields, whichever kind it is", () => {
  expectTypeOf<Sent<typeof timelineView>>().toEqualTypeOf<AsJson<TimelineEvent>>();
});

test("no field of the kernel's messages and drafts but the task's id is left off the wire", () => {
  type Draft = Extract<TaskNotification, { kind: "draft" }>;
  expectTypeOf<AsJson<Omit<UserVisibleMessage, "taskId">>>().toEqualTypeOf<AsJson<Message>>();
  expectTypeOf<AsJson<Omit<Draft, "kind" | "taskId">>>().toEqualTypeOf<AsJson<DraftDelta>>();
});

test("a listed experiment is sent with exactly the declared fields", () => {
  expectTypeOf<Sent<typeof listedExperimentView>>().toEqualTypeOf<AsJson<ListedExperiment>>();
});

test("an experiment export is sent with exactly the declared fields, down to each cell and run", () => {
  expectTypeOf<Sent<typeof experimentExportView>>().toEqualTypeOf<AsJson<ExperimentExport>>();
});
