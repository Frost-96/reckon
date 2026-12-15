import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";
import { refreshesBusiness } from "../demo/business.ts";
import { refreshBusinessRecords } from "../demo/use-demo.ts";
import {
  type CustomerMessage,
  type DraftDelta,
  fetchMessages,
  fetchTask,
  fetchTimeline,
  type Message,
  postCustomerMessage,
  TaskApiError,
  type TimelineEvent,
  taskEventsUrl,
} from "../task-api.ts";
import { mergeTimeline } from "../timeline/timeline.ts";
import { type DraftEvent, foldDraft, noDraft } from "./draft.ts";
import { mergeMessages } from "./messages.ts";

export type StreamStatus = "connecting" | "open" | "reconnecting";

const reconnectDelayMs = 2000;

const refusals: Record<string, string> = {
  TASK_NOT_WAITING_FOR_CUSTOMER: "任务这时不在等顾客回复，这条消息没有发出。",
  CONFIRMATION_NOT_PENDING: "这张确认卡片已经失效，没有确认成功。",
};

function taskKey(taskId: string) {
  return ["task", taskId] as const;
}

function messagesKey(taskId: string) {
  return ["messages", taskId] as const;
}

function timelineKey(taskId: string) {
  return ["timeline", taskId] as const;
}

export function messagesQuery(queryClient: QueryClient, taskId: string) {
  return queryOptions({
    queryKey: messagesKey(taskId),
    queryFn: async () => {
      const listed = await fetchMessages(taskId);
      return mergeMessages(queryClient.getQueryData<Message[]>(messagesKey(taskId)) ?? [], listed);
    },
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export function timelineQuery(queryClient: QueryClient, taskId: string) {
  return queryOptions({
    queryKey: timelineKey(taskId),
    queryFn: async () => {
      const listed = await fetchTimeline(taskId);
      return mergeTimeline(
        queryClient.getQueryData<TimelineEvent[]>(timelineKey(taskId)) ?? [],
        listed,
      );
    },
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

function isNotFound(error: unknown): boolean {
  return error instanceof TaskApiError && error.status === 404;
}

function foldDrafts(state: typeof noDraft, events: readonly DraftEvent[]) {
  return events.reduce(foldDraft, state);
}

export function followTask(
  queryClient: QueryClient,
  taskId: string,
  handlers: {
    onStatus(status: StreamStatus): void;
    onSubscribed(): void;
    onDraft(delta: DraftDelta): void;
  },
): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const refreshTask = () => queryClient.invalidateQueries({ queryKey: taskKey(taskId) });
  const refreshBusiness = () => refreshBusinessRecords(queryClient, taskId);

  function open(): void {
    const opened = new EventSource(taskEventsUrl(taskId));
    source = opened;
    opened.addEventListener("open", () => {
      handlers.onStatus("open");
      handlers.onSubscribed();
      void queryClient.invalidateQueries({ queryKey: messagesKey(taskId) });
      void queryClient.invalidateQueries({ queryKey: timelineKey(taskId) });
      void refreshTask();
      void refreshBusiness();
    });
    opened.addEventListener("draft", (event) => {
      handlers.onDraft(JSON.parse(event.data) as DraftDelta);
    });
    opened.addEventListener("message", (event) => {
      const message = JSON.parse(event.data) as Message;
      queryClient.setQueryData<Message[]>(messagesKey(taskId), (known = []) =>
        mergeMessages(known, [message]),
      );
      void refreshTask();
    });
    opened.addEventListener("timeline", (event) => {
      const pushed = JSON.parse(event.data) as TimelineEvent;
      queryClient.setQueryData<TimelineEvent[]>(timelineKey(taskId), (known = []) =>
        mergeTimeline(known, [pushed]),
      );
      void refreshTask();
      if (refreshesBusiness(pushed)) {
        void refreshBusiness();
      }
    });
    opened.addEventListener("error", () => {
      handlers.onStatus("reconnecting");
      if (opened.readyState === EventSource.CLOSED) {
        retry = setTimeout(open, reconnectDelayMs);
      }
    });
  }

  open();
  return () => {
    clearTimeout(retry);
    source?.close();
  };
}

export function useTaskConversation(taskId: string) {
  const queryClient = useQueryClient();
  const [subscribed, setSubscribed] = useState(false);
  const [stream, setStream] = useState<StreamStatus>("connecting");
  const [notice, setNotice] = useState<string | null>(null);
  const [drafts, applyDrafts] = useReducer(foldDrafts, noDraft);

  const task = useQuery({
    queryKey: taskKey(taskId),
    queryFn: () => fetchTask(taskId),
    retry: (failures, error) => !isNotFound(error) && failures < 3,
  });
  const exists = task.isSuccess;

  const messages = useQuery({ ...messagesQuery(queryClient, taskId), enabled: subscribed });
  const timeline = useQuery({ ...timelineQuery(queryClient, taskId), enabled: subscribed });

  useEffect(() => {
    if (!exists) {
      return;
    }
    return followTask(queryClient, taskId, {
      onStatus: setStream,
      onSubscribed: () => setSubscribed(true),
      onDraft: (delta) => applyDrafts([{ kind: "draft", delta }]),
    });
  }, [exists, queryClient, taskId]);

  useEffect(() => {
    applyDrafts((messages.data ?? []).map((message) => ({ kind: "message", message })));
  }, [messages.data]);

  const send = useMutation({
    mutationFn: (message: CustomerMessage) => postCustomerMessage(taskId, message),
    onMutate: () => setNotice(null),
    onSettled: () => queryClient.invalidateQueries({ queryKey: taskKey(taskId) }),
    onError: (error) => {
      const refusal =
        error instanceof TaskApiError && error.status === 409 && error.code !== undefined
          ? refusals[error.code]
          : undefined;
      setNotice(refusal ?? "发送失败，请稍后再试。");
      void queryClient.invalidateQueries({ queryKey: messagesKey(taskId) });
    },
  });

  return {
    task: task.data,
    missing: isNotFound(task.error),
    failed: task.isError && !isNotFound(task.error),
    messages: messages.data ?? [],
    timeline: timeline.data ?? [],
    draft: drafts.draft,
    stream,
    notice,
    dismissNotice: () => setNotice(null),
    sending: send.isPending,
    send: (message: CustomerMessage, onSent?: () => void) =>
      send.mutate(message, { onSuccess: () => onSent?.() }),
  };
}
