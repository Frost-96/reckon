import { call, taskPath, type WriteIntentState } from "../task-api.ts";

export interface DemoControls {
  faultPoints: string[];
  faultEffects: string[];
}

export interface PlannedFault {
  point: string;
  effect?: string;
}

export interface OtherApplication {
  kind: "other_application";
  id: string;
  orderId: string;
  lineId: string;
  quantity: number;
}

export type Consistency = "consistent" | "inconsistent" | "check_manually" | "pending";

export interface JudgedIntent {
  operationId: string;
  tool: string;
  operation: string;
  state: WriteIntentState;
  consistency: Consistency;
}

export interface ReturnShipmentRecord {
  id: string;
  aftersalesId: string;
  clientRef: string;
  own: boolean;
}

export interface AftersalesRecord {
  id: string;
  orderId: string;
  lineId: string;
  quantity: number;
  status: string;
  returnFeeCents: number;
  clientRef: string | null;
  own: boolean;
  returnShipment: ReturnShipmentRecord | null;
}

export interface BusinessRecords {
  customerId: string;
  aftersales: AftersalesRecord[];
  intents: JudgedIntent[];
}

export async function fetchDemoControls(): Promise<DemoControls | null> {
  try {
    const response = await fetch("/demo");
    return response.status === 200 ? ((await response.json()) as DemoControls) : null;
  } catch {
    return null;
  }
}

function post(path: string, body: unknown): Promise<unknown> {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function demoTaskPath(taskId: string, control: string): string {
  return `/demo${taskPath(taskId, control)}`;
}

export function planFault(taskId: string, fault: PlannedFault): Promise<unknown> {
  return post(demoTaskPath(taskId, "faults"), fault);
}

export function dropWriteResponse(taskId: string, endpoint: string): Promise<unknown> {
  return post(demoTaskPath(taskId, "dropped-write-responses"), { endpoint });
}

export function changeBusiness(taskId: string, changes: OtherApplication[]): Promise<unknown> {
  return post(demoTaskPath(taskId, "business-changes"), { changes });
}

export function fetchBusinessRecords(taskId: string): Promise<BusinessRecords> {
  return call(demoTaskPath(taskId, "business"));
}
