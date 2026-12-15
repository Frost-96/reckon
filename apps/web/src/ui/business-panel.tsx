import type { ReactNode } from "react";
import { consistencyOfTask, staleRequestsFenced } from "../demo/business.ts";
import type { AftersalesRecord, Consistency, JudgedIntent } from "../demo/demo-api.ts";
import { useBusinessRecords } from "../demo/use-demo.ts";
import type { TimelineEvent } from "../task-api.ts";
import { Chip, type Tone } from "./chip.tsx";

const verdictLooks: Record<Consistency, { label: string; tone: Tone }> = {
  consistent: { label: "写入意图与业务库一致", tone: "ok" },
  inconsistent: { label: "写入意图与业务库不一致", tone: "bad" },
  check_manually: { label: "写入意图需人工核对业务库", tone: "warn" },
  pending: { label: "写入意图结论待定", tone: "info" },
};

const namedLooks: Partial<Record<Consistency, { label: string; className: string }>> = {
  inconsistent: { label: "不一致", className: "text-bad" },
  check_manually: { label: "人工核对", className: "text-warn" },
};

function yuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

function Cell({ children, mono = false }: { children: ReactNode; mono?: boolean }) {
  return (
    <td className={`whitespace-nowrap px-1.5 py-1 ${mono ? "font-mono text-2xs" : ""}`}>
      {children}
    </td>
  );
}

function ClientRef({ clientRef }: { clientRef: string | null }) {
  if (clientRef === null) {
    return <span className="text-mute">—</span>;
  }
  return (
    <span title={clientRef}>
      {clientRef.length > 12 ? `${clientRef.slice(0, 12)}…` : clientRef}
    </span>
  );
}

function Head({ columns }: { columns: readonly string[] }) {
  return (
    <thead>
      <tr className="text-left text-2xs text-mute">
        {columns.map((column) => (
          <th key={column} className="whitespace-nowrap px-1.5 py-1 font-normal">
            {column}
          </th>
        ))}
      </tr>
    </thead>
  );
}

function Own({ own }: { own: boolean }) {
  return own ? <Chip tone="info">本任务</Chip> : <span className="text-mute">否</span>;
}

function rowClass(own: boolean): string {
  return `border-t border-line ${own ? "bg-soft-info/60" : ""}`;
}

function AftersalesTable({ aftersales }: { aftersales: readonly AftersalesRecord[] }) {
  return (
    <table className="w-full border-collapse text-xs">
      <Head columns={["售后单号", "订单行", "数量", "状态", "退货运费", "clientRef", "本任务"]} />
      <tbody>
        {aftersales.map((record) => (
          <tr key={record.id} className={rowClass(record.own)}>
            <Cell mono>{record.id}</Cell>
            <Cell mono>{`${record.orderId}/${record.lineId}`}</Cell>
            <Cell>{record.quantity}</Cell>
            <Cell>{record.status}</Cell>
            <Cell>{yuan(record.returnFeeCents)}</Cell>
            <Cell mono>
              <ClientRef clientRef={record.clientRef} />
            </Cell>
            <Cell>
              <Own own={record.own} />
            </Cell>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReturnShipmentTable({ aftersales }: { aftersales: readonly AftersalesRecord[] }) {
  const shipments = aftersales.flatMap(({ returnShipment }) =>
    returnShipment === null ? [] : [returnShipment],
  );
  if (shipments.length === 0) {
    return <p className="m-0 text-xs text-mute">没有寄回单</p>;
  }
  return (
    <table className="w-full border-collapse text-xs">
      <Head columns={["寄回单号", "关联售后单", "clientRef", "本任务"]} />
      <tbody>
        {shipments.map((shipment) => (
          <tr key={shipment.id} className={rowClass(shipment.own)}>
            <Cell mono>{shipment.id}</Cell>
            <Cell mono>{shipment.aftersalesId}</Cell>
            <Cell mono>
              <ClientRef clientRef={shipment.clientRef} />
            </Cell>
            <Cell>
              <Own own={shipment.own} />
            </Cell>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ConsistencyBadge({ intents }: { intents: readonly JudgedIntent[] }) {
  if (intents.length === 0) {
    return <Chip tone="mute">还没有写入意图</Chip>;
  }
  const { verdict } = consistencyOfTask(intents);
  const { label, tone } = verdictLooks[verdict];
  return <Chip tone={tone}>{label}</Chip>;
}

function NamedIntents({ intents }: { intents: readonly JudgedIntent[] }) {
  const { named } = consistencyOfTask(intents);
  if (named.length === 0) {
    return null;
  }
  return (
    <ul className="m-0 mb-1.5 grid list-none gap-0.5 p-0 text-2xs">
      {named.map((intent) => {
        const looks = namedLooks[intent.consistency];
        return (
          <li key={intent.operationId} className="truncate" title={intent.operationId}>
            <span className={`font-semibold ${looks?.className ?? ""}`}>{looks?.label}</span>
            {` · ${intent.tool} · ${intent.operation} · ${intent.state} · `}
            <span className="font-mono">
              <ClientRef clientRef={intent.operationId} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

interface BusinessPanelProps {
  taskId: string;
  timeline: readonly TimelineEvent[];
  polling: boolean;
}

export function BusinessPanel({ taskId, timeline, polling }: BusinessPanelProps) {
  const { records, error } = useBusinessRecords(taskId, { polling });
  const fenced = staleRequestsFenced(timeline);
  return (
    <section className="min-h-0 overflow-auto rounded-2xl border border-line bg-panel px-3.5 py-2.5">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <h2 className="m-0 mr-1 text-sm font-semibold text-mute">业务库</h2>
        {records !== undefined && <ConsistencyBadge intents={records.intents} />}
        {fenced > 0 && <Chip tone="warn">{`已拦截过期请求 ×${fenced}`}</Chip>}
      </div>
      {error !== null && (
        <p className="m-0 mb-1.5 text-xs text-bad">{`业务库读取失败：${error.message}`}</p>
      )}
      {records === undefined ? (
        error === null && <p className="m-0 text-xs text-mute">正在读取业务库…</p>
      ) : (
        <>
          <NamedIntents intents={records.intents} />
          {records.aftersales.length === 0 ? (
            <p className="m-0 text-xs text-mute">{`顾客 ${records.customerId} 没有售后单`}</p>
          ) : (
            <div className="grid gap-2">
              <AftersalesTable aftersales={records.aftersales} />
              <ReturnShipmentTable aftersales={records.aftersales} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
