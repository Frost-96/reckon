import type { WriteEndpoint } from "./config.ts";
import { Rejection } from "./errors.ts";
import type { WriteOutcome, WriteRequest } from "./write-transaction.ts";

export interface WriteRequestRecord {
  endpoint: WriteEndpoint;
  clientRef: string;
  deadline: string;
  fate: "committed" | "replayed" | (string & {});
}

export interface WriteRequestLog {
  logged(request: WriteRequest, write: () => Promise<WriteOutcome>): Promise<WriteOutcome>;
  list(): WriteRequestRecord[];
  clear(): void;
}

export const unloggedWriteRequests: WriteRequestLog = {
  logged: (_request, write) => write(),
  list: () => [],
  clear() {},
};

interface Arrival {
  record?: WriteRequestRecord;
}

export function writeRequestLog(): WriteRequestLog {
  let arrivals: Arrival[] = [];
  return {
    async logged(request, write) {
      const arrival: Arrival = {};
      arrivals.push(arrival);
      const settle = (fate: string) => {
        const { endpoint, clientRef, deadline } = request;
        arrival.record = { endpoint, clientRef, deadline: deadline.toISOString(), fate };
      };
      try {
        const outcome = await write();
        settle(outcome.replayed ? "replayed" : "committed");
        return outcome;
      } catch (error) {
        if (error instanceof Rejection) {
          settle(error.code);
        }
        throw error;
      }
    },
    list() {
      return arrivals.flatMap(({ record }) => (record === undefined ? [] : [record]));
    },
    clear() {
      arrivals = [];
    },
  };
}
