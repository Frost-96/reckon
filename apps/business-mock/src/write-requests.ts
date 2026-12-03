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

export function writeRequestLog(): WriteRequestLog {
  let records: WriteRequestRecord[] = [];
  const record = ({ endpoint, clientRef, deadline }: WriteRequest, fate: string) => {
    records.push({ endpoint, clientRef, deadline: deadline.toISOString(), fate });
  };
  return {
    async logged(request, write) {
      try {
        const outcome = await write();
        record(request, outcome.replayed ? "replayed" : "committed");
        return outcome;
      } catch (error) {
        if (error instanceof Rejection) {
          record(request, error.code);
        }
        throw error;
      }
    },
    list() {
      return records;
    },
    clear() {
      records = [];
    },
  };
}
