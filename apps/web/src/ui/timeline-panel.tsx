import { useLayoutEffect, useRef, useState } from "react";
import type { TurnGroup } from "../timeline/timeline.ts";
import { Button } from "./button.tsx";
import { Chip } from "./chip.tsx";
import { dispositionLooks, writeIntentTones } from "./looks.ts";
import { TimelineEventRow } from "./timeline-event.tsx";

interface Toggle {
  open: boolean;
  faults: number;
}

interface TimelinePanelProps {
  groups: readonly TurnGroup[];
  latestTurn: number;
  selectedTurn: number | null;
  onFollow(): void;
}

function TurnChips({ group }: { group: TurnGroup }) {
  const { faults, recovered, disposition, handedOff, writeIntents } = group.summary;
  return (
    <>
      <Chip tone="mute">{group.events.length} 个事件</Chip>
      {faults > 0 && <Chip tone="bad">故障 {faults}</Chip>}
      {recovered && <Chip tone="ok">已接管恢复</Chip>}
      {disposition !== null && (
        <Chip tone={dispositionLooks[disposition].tone}>
          处置：{dispositionLooks[disposition].label}
        </Chip>
      )}
      {handedOff && <Chip tone="bad">已转人工</Chip>}
      {writeIntents.map(({ operation, state }) => (
        <Chip key={operation} tone={writeIntentTones[state]}>
          {operation} {state}
        </Chip>
      ))}
    </>
  );
}

interface TurnSectionProps {
  group: TurnGroup;
  open: boolean;
  selected: boolean;
  onToggle(): void;
  sectionRef(element: HTMLElement | null): void;
}

function TurnSection({ group, open, selected, onToggle, sectionRef }: TurnSectionProps) {
  const faulted = group.summary.faults > 0;
  const frame = faulted ? "border-bad/30 bg-soft-bad/40" : "border-line bg-panel";
  const ring = selected ? "ring-2 ring-info" : "";
  return (
    <section ref={sectionRef} className={`rounded-xl border text-sm ${frame} ${ring}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full cursor-pointer flex-wrap items-center gap-1.5 border-0 bg-transparent px-2.5 py-1.5 text-left text-mute select-none"
      >
        <span className="font-semibold text-ink">
          {open ? "▾" : "▸"} 第 {group.turn} 轮
        </span>
        {group.customerSaid !== null && (
          <span className="max-w-64 truncate">顾客：{group.customerSaid}</span>
        )}
        <TurnChips group={group} />
      </button>
      {open && (
        <ol className="m-0 list-none border-t border-line px-2.5 py-0.5">
          {group.events.length === 0 && <li className="py-1.5 text-xs text-mute">还没有事件</li>}
          {group.events.map((event) => (
            <TimelineEventRow key={event.id} event={event} />
          ))}
        </ol>
      )}
    </section>
  );
}

export function TimelinePanel({ groups, latestTurn, selectedTurn, onFollow }: TimelinePanelProps) {
  const list = useRef<HTMLDivElement>(null);
  const sections = useRef(new Map<number, HTMLElement>());
  const scrolledTo = useRef<number | null>(null);
  const followedCount = useRef<number | null>(null);
  const [toggled, setToggled] = useState<ReadonlyMap<number, Toggle>>(new Map());
  const [jumpedTo, setJumpedTo] = useState<number | null>(null);
  const eventCount = groups.reduce((count, group) => count + group.events.length, 0);

  if (selectedTurn !== jumpedTo) {
    setJumpedTo(selectedTurn);
    if (selectedTurn !== null && toggled.has(selectedTurn)) {
      const reopened = new Map(toggled);
      reopened.delete(selectedTurn);
      setToggled(reopened);
    }
  }

  useLayoutEffect(() => {
    if (selectedTurn === null) {
      scrolledTo.current = null;
      if (followedCount.current !== eventCount) {
        followedCount.current = eventCount;
        list.current?.scrollTo({ top: list.current.scrollHeight });
      }
      return;
    }
    followedCount.current = null;
    if (scrolledTo.current !== selectedTurn) {
      scrolledTo.current = selectedTurn;
      sections.current.get(selectedTurn)?.scrollIntoView({ block: "start" });
    }
  });

  function isOpen(group: TurnGroup): boolean {
    const toggle = toggled.get(group.turn);
    if (toggle !== undefined && group.summary.faults <= toggle.faults) {
      return toggle.open;
    }
    return group.turn === selectedTurn || group.summary.faults > 0 || group.turn === latestTurn;
  }

  return (
    <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-panel">
      <header className="flex items-center gap-2 border-b border-line px-3.5 py-2">
        <h2 className="m-0 text-sm font-semibold text-mute">单任务执行时间线 · 按轮次</h2>
        <Chip tone="mute">
          {groups.length} 轮 · {eventCount} 条事件
        </Chip>
        <span className="flex-1" />
        {selectedTurn === null ? (
          <Chip tone="info">跟随最新</Chip>
        ) : (
          <Button onClick={onFollow}>已定位第 {selectedTurn} 轮 · 回到最新</Button>
        )}
      </header>
      <div ref={list} className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3 py-2.5">
        {groups.length === 0 && <p className="m-0 text-xs text-mute">还没有事件</p>}
        {groups.map((group) => (
          <TurnSection
            key={group.turn}
            group={group}
            open={isOpen(group)}
            selected={group.turn === selectedTurn}
            onToggle={() =>
              setToggled(
                new Map(toggled).set(group.turn, {
                  open: !isOpen(group),
                  faults: group.summary.faults,
                }),
              )
            }
            sectionRef={(element) => {
              if (element === null) {
                sections.current.delete(group.turn);
              } else {
                sections.current.set(group.turn, element);
              }
            }}
          />
        ))}
      </div>
    </section>
  );
}
