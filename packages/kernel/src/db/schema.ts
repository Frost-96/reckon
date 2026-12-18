import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  snakeCase,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { ReadChange, ToolError } from "../business-package.ts";
import type { HandoffInfo } from "../handoff.ts";
import type { RecheckedRead } from "../recheck.ts";
import type { ReplayDivergence } from "../runs.ts";
import type { ToolCallInput } from "../step-log.ts";
import type { MessagePayload } from "../tasks.ts";
import type { TimelineEntry } from "../timeline.ts";
import type { InheritedRead } from "../turn-reruns.ts";

const pgTable = snakeCase.table;

const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

export const taskStates = [
  "READY",
  "RUNNING",
  "WAITING_USER",
  "WAITING_EXTERNAL",
  "HANDED_OFF",
  "CLOSED",
] as const;
export const leaseEventKinds = ["claimed", "expired", "rebuilt", "resumed", "fenced"] as const;
export const stepKinds = ["model", "tool"] as const;
export const stepStatuses = ["ok", "error"] as const;
export const messageRoles = ["customer", "agent"] as const;
export const confirmationStatuses = ["REQUESTED", "CONFIRMED", "INVALIDATED"] as const;
export const dispositionKinds = ["continue", "reconfirm", "stop", "handoff"] as const;
export const writeIntentStates = [
  "PREPARED",
  "SENT",
  "CONFIRMED",
  "UNKNOWN",
  "VERIFIED_DONE",
  "VERIFIED_ABSENT",
  "REJECTED",
  "HANDOFF",
  "CANCELLED",
] as const;

export const runs = pgTable(
  "runs",
  {
    id: uuid().primaryKey().defaultRandom(),
    scenario: text().notNull(),
    config: jsonb().notNull(),
    demo: boolean().notNull().default(false),
    voidedAt: timestamptz(),
    divergence: jsonb().$type<ReplayDivergence>(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    check("runs_divergence_iff_voided", sql`(${t.voidedAt} IS NULL) = (${t.divergence} IS NULL)`),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid().primaryKey().defaultRandom(),
    customerId: text().notNull(),
    runId: uuid().references(() => runs.id),
    state: text({ enum: taskStates }).notNull(),
    turn: integer().notNull().default(0),
    owner: text(),
    leaseUntil: timestamptz(),
    version: integer().notNull().default(0),
    needsRecovery: boolean().notNull().default(false),
    handoffReason: text(),
    externalWaitSince: timestamptz(),
    externalWaits: integer().notNull().default(0),
    nextProbeAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    check(
      "tasks_lease_iff_running",
      sql`(${t.state} = 'RUNNING') = (${t.owner} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL)`,
    ),
    check(
      "tasks_handoff_reason_iff_handed_off",
      sql`(${t.state} = 'HANDED_OFF') = (${t.handoffReason} IS NOT NULL)`,
    ),
    check(
      "tasks_next_probe_iff_waiting_external",
      sql`(${t.state} = 'WAITING_EXTERNAL') = (${t.nextProbeAt} IS NOT NULL)`,
    ),
    index("tasks_ready_queue").on(t.updatedAt, t.id).where(sql`${t.state} = 'READY'`),
  ],
);

export const executorStarts = pgTable("executor_starts", {
  owner: text().primaryKey(),
  host: text().notNull(),
  startedAt: timestamptz().notNull().defaultNow(),
});

export const faultFirings = pgTable(
  "fault_firings",
  {
    runId: uuid()
      .notNull()
      .references(() => runs.id),
    faultPoint: text().notNull(),
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    owner: text().notNull(),
    firedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.faultPoint] })],
);

export const leaseEvents = pgTable(
  "lease_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    version: integer().notNull(),
    kind: text({ enum: leaseEventKinds }).notNull(),
    owner: text().notNull(),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [unique("lease_events_once_per_lease").on(t.taskId, t.version, t.kind)],
);

export const steps = pgTable(
  "steps",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    seq: integer().notNull(),
    turn: integer().notNull(),
    kind: text({ enum: stepKinds }).notNull(),
    status: text({ enum: stepStatuses }).notNull(),
    attempt: integer().notNull(),
    inputHash: text().notNull(),
    input: jsonb().$type<ToolCallInput>(),
    output: jsonb().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.seq] })],
);

export const userVisibleMessages = pgTable(
  "user_visible_messages",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    turn: integer().notNull(),
    seq: integer().notNull(),
    role: text({ enum: messageRoles }).notNull(),
    content: text().notNull(),
    payload: jsonb().$type<MessagePayload>(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.turn, t.seq] })],
);

export const confirmations = pgTable(
  "confirmations",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    seq: integer().notNull(),
    tool: text().notNull(),
    parameters: jsonb().notNull(),
    parametersHash: text().notNull(),
    status: text({ enum: confirmationStatuses }).notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.seq] })],
);

export const turnReruns = pgTable(
  "turn_reruns",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    version: integer().notNull(),
    turn: integer().notNull(),
    confirmationSeq: integer(),
    inheritedVolatileReads: jsonb().$type<InheritedRead[]>().notNull(),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.version] }),
    foreignKey({
      name: "turn_reruns_confirmation_fkey",
      columns: [t.taskId, t.confirmationSeq],
      foreignColumns: [confirmations.taskId, confirmations.seq],
    }),
  ],
);

export const rechecks = pgTable(
  "rechecks",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    version: integer().notNull(),
    turn: integer().notNull(),
    afterSeq: integer().notNull(),
    reads: jsonb().$type<RecheckedRead[]>().notNull(),
    changes: jsonb().$type<ReadChange[]>().notNull(),
    disposition: text({ enum: dispositionKinds }).notNull(),
    reason: jsonb().$type<ToolError>(),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.version] }),
    check(
      "rechecks_reason_unless_continue",
      sql`(${t.disposition} = 'continue') = (${t.reason} IS NULL)`,
    ),
  ],
);

export const writeIntents = pgTable(
  "write_intents",
  {
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    operationId: text().notNull(),
    tool: text().notNull(),
    operation: text().notNull(),
    state: text({ enum: writeIntentStates }).notNull(),
    parameters: jsonb().notNull(),
    deadline: timestamptz(),
    result: jsonb(),
    error: jsonb().$type<ToolError>(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.operationId] }),
    index("write_intents_by_task").on(t.taskId, t.createdAt),
  ],
);

export const handoffs = pgTable("handoffs", {
  taskId: uuid()
    .primaryKey()
    .references(() => tasks.id),
  info: jsonb().$type<HandoffInfo>().notNull(),
  summary: text().notNull(),
  createdAt: timestamptz().notNull().defaultNow(),
});

export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    entry: jsonb().$type<TimelineEntry>().notNull(),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [index("timeline_events_by_task").on(t.taskId, t.at, t.id)],
);

export const modelRecordings = pgTable(
  "model_recordings",
  {
    runId: uuid()
      .notNull()
      .references(() => runs.id),
    taskId: uuid()
      .notNull()
      .references(() => tasks.id),
    requestHash: text().notNull(),
    attempt: integer().notNull(),
    request: jsonb().notNull(),
    chunks: jsonb().$type<unknown[]>().notNull().default([]),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.requestHash, t.taskId, t.attempt] })],
);

export const experiments = pgTable("experiments", {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  settings: jsonb().notNull(),
  createdAt: timestamptz().notNull().defaultNow(),
});

export const experimentRuns = pgTable(
  "experiment_runs",
  {
    experimentId: uuid()
      .notNull()
      .references(() => experiments.id),
    runId: uuid().notNull(),
    record: jsonb().notNull(),
    recordedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.experimentId, t.runId] })],
);
