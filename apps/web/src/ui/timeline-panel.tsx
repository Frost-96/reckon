import { useLayoutEffect, useRef, useState } from "react";
import type { TimelineMark, TurnGroup } from "../timeline/timeline.ts";
import { CollapseButton } from "./block.tsx";
import { Button } from "./button.tsx";
import type { Tone } from "./chip.tsx";
import { Chip } from "./chip.tsx";
import { dispositionLooks, momentLooks, toneBorders, toneInks, writeIntentTones } from "./looks.ts";
import { momentTitle, TimelineEventRow } from "./timeline-event.tsx";

interface Toggle {
  open: boolean;
  faults: number;
}

interface TimelinePanelProps {
  groups: readonly TurnGroup[];
  marks: ReadonlyMap<number, TimelineMark>;
  latestTurn: number;
  selectedTurn: number | null;
  onSelectTurn(turn: number): void;
  onFollow(): void;
  onCollapse(): void;
}

const unmarked: TimelineMark = { instance: null, moment: null };

function TurnChips({ group }: { group: TurnGroup }) {
  const { faults, recovered, disposition, handedOff, writeIntents } = group.summary;
  return (
    <>
      <Chip tone="mute">{group.events.length} 个事件</Chip>
      {faults > 0 && (
        <Chip tone="bad" strong>
          故障 {faults}
        </Chip>
      )}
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
  marks: ReadonlyMap<number, TimelineMark>;
  open: boolean;
  selected: boolean;
  onToggle(): void;
  sectionRef(element: HTMLElement | null): void;
}

function TurnSection({ group, marks, open, selected, onToggle, sectionRef }: TurnSectionProps) {
  const faulted = group.summary.faults > 0;
  const frame = faulted ? "border-bad/40 bg-soft-bad/30" : "border-line bg-panel";
  const ring = selected ? "ring-2 ring-info" : "";
  return (
    <section ref={sectionRef} className={`rounded-xl border ${frame} ${ring}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full cursor-pointer flex-wrap items-center gap-2 border-0 bg-transparent px-3 py-2 text-left text-md text-mute select-none"
      >
        <span className="text-xl font-bold text-ink">
          {open ? "▾" : "▸"} 第 {group.turn} 轮
        </span>
        {group.customerSaid !== null && (
          <span className="max-w-72 truncate">顾客：{group.customerSaid}</span>
        )}
        <TurnChips group={group} />
      </button>
      {open && (
        <ol className="m-0 list-none border-t border-line px-3 py-0.5">
          {group.events.length === 0 && <li className="py-2 text-md text-mute">还没有事件</li>}
          {group.events.map((event) => (
            <TimelineEventRow key={event.id} event={event} mark={marks.get(event.id) ?? unmarked} />
          ))}
        </ol>
      )}
    </section>
  );
}

interface MomentLink {
  eventId: number;
  turn: number;
  title: string;
  label: string;
  tone: Tone;
}

function momentLinksOf(
  groups: readonly TurnGroup[],
  marks: ReadonlyMap<number, TimelineMark>,
): MomentLink[] {
  return groups.flatMap((group) =>
    group.events.flatMap((event) => {
      const moment = marks.get(event.id)?.moment ?? null;
      return moment === null
        ? []
        : [
            {
              eventId: event.id,
              turn: group.turn,
              title: momentTitle(moment, event),
              ...momentLooks[moment.kind],
            },
          ];
    }),
  );
}

function MomentStrip({
  links,
  onJump,
}: {
  links: readonly MomentLink[];
  onJump(link: MomentLink): void;
}) {
  if (links.length === 0) {
    return null;
  }
  return (
    <nav
      aria-label="故障与接管"
      className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b border-bad/30 bg-soft-bad/50 px-3.5 py-2"
    >
      <span className="mr-1 text-md font-bold text-bad-ink">故障与接管</span>
      {links.map((link, index) => (
        <span key={link.eventId} className="flex items-center gap-1.5">
          {index > 0 && <span className="text-sm text-mute">→</span>}
          <button
            type="button"
            onClick={() => onJump(link)}
            title="在时间线中定位这一行"
            className={`cursor-pointer rounded-lg border bg-panel px-2 py-0.5 text-left text-sm font-semibold ${toneBorders[link.tone]} ${toneInks[link.tone]}`}
          >
            <span className="font-normal text-mute">第 {link.turn} 轮 · </span>
            {link.label}：{link.title}
          </button>
        </span>
      ))}
    </nav>
  );
}

export function TimelinePanel({
  groups,
  marks,
  latestTurn,
  selectedTurn,
  onSelectTurn,
  onFollow,
  onCollapse,
}: TimelinePanelProps) {
  const list = useRef<HTMLDivElement>(null);
  const sections = useRef(new Map<number, HTMLElement>());
  const scrolledTo = useRef<number | null>(null);
  const followedCount = useRef<number | null>(null);
  const [toggled, setToggled] = useState<ReadonlyMap<number, Toggle>>(new Map());
  const [jumpedTo, setJumpedTo] = useState<number | null>(null);
  const [focused, setFocused] = useState<{ eventId: number } | null>(null);
  const eventCount = groups.reduce((count, group) => count + group.events.length, 0);
  const links = momentLinksOf(groups, marks);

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
    if (focused !== null) {
      list.current
        ?.querySelector(`[data-event="${focused.eventId}"]`)
        ?.scrollIntoView({ block: "center" });
      setFocused(null);
    }
  });

  function isOpen(group: TurnGroup): boolean {
    const toggle = toggled.get(group.turn);
    if (toggle !== undefined && group.summary.faults <= toggle.faults) {
      return toggle.open;
    }
    return group.turn === selectedTurn || group.summary.faults > 0 || group.turn === latestTurn;
  }

  function jump(link: MomentLink) {
    onSelectTurn(link.turn);
    setFocused({ eventId: link.eventId });
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-panel">
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2">
        <h2 className="m-0 text-base font-semibold text-mute">单任务执行时间线 · 按轮次</h2>
        <Chip tone="mute">
          {groups.length} 轮 · {eventCount} 条事件
        </Chip>
        <span className="flex-1" />
        {selectedTurn === null ? (
          <Chip tone="info">跟随最新</Chip>
        ) : (
          <Button onClick={onFollow}>已定位第 {selectedTurn} 轮 · 回到最新</Button>
        )}
        <CollapseButton onCollapse={onCollapse} />
      </header>
      <MomentStrip links={links} onJump={jump} />
      <div ref={list} className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto px-3 py-2.5">
        {groups.length === 0 && <p className="m-0 text-md text-mute">还没有事件</p>}
        {groups.map((group) => (
          <TurnSection
            key={group.turn}
            group={group}
            marks={marks}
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
