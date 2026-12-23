import { type ReactNode, useState } from "react";
import {
  type LayoutStorage,
  type Orientation,
  Panel,
  Separator,
  useDefaultLayout,
  usePanelRef,
} from "react-resizable-panels";

const browserStorage: LayoutStorage = {
  getItem(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      return;
    }
  },
};

export function useRememberedLayout(id: string) {
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: `reckon:${id}`,
    storage: browserStorage,
  });
  return { id, defaultLayout, onLayoutChanged };
}

export function CollapseButton({ onCollapse }: { onCollapse(): void }) {
  return (
    <button
      type="button"
      onClick={onCollapse}
      title="收起这一块，把空间让给旁边的块"
      className="ml-auto shrink-0 cursor-pointer rounded-lg border border-line bg-panel px-2 py-0.5 text-sm text-mute hover:text-ink"
    >
      收起
    </button>
  );
}

function CollapsedBlock({
  title,
  orientation,
  onExpand,
}: {
  title: string;
  orientation: Orientation;
  onExpand(): void;
}) {
  const shape =
    orientation === "horizontal"
      ? "h-full flex-col justify-start px-0 py-3"
      : "w-full justify-start px-3.5 py-2";
  return (
    <button
      type="button"
      onClick={onExpand}
      aria-expanded={false}
      title={`展开${title}`}
      className={`flex flex-1 cursor-pointer items-center gap-2 rounded-2xl border border-line bg-panel text-base font-semibold text-mute hover:text-ink ${shape}`}
    >
      <span>▸</span>
      <span className={orientation === "horizontal" ? "[writing-mode:vertical-rl]" : ""}>
        {title}
      </span>
    </button>
  );
}

interface BlockProps {
  id: string;
  title: string;
  orientation: Orientation;
  defaultSize: string;
  minSize: string;
  children(collapse: () => void): ReactNode;
}

export function Block({ id, title, orientation, defaultSize, minSize, children }: BlockProps) {
  const panel = usePanelRef();
  const [collapsed, setCollapsed] = useState(false);
  return (
    <Panel
      id={id}
      panelRef={panel}
      collapsible
      collapsedSize={orientation === "horizontal" ? "3rem" : "2.75rem"}
      defaultSize={defaultSize}
      minSize={minSize}
      onResize={() => setCollapsed(panel.current?.isCollapsed() ?? false)}
      className="flex min-h-0 min-w-0"
    >
      {collapsed ? (
        <CollapsedBlock
          title={title}
          orientation={orientation}
          onExpand={() => panel.current?.expand()}
        />
      ) : (
        children(() => panel.current?.collapse())
      )}
    </Panel>
  );
}

export function ResizeHandle({ orientation }: { orientation: Orientation }) {
  const across = orientation === "horizontal";
  return (
    <Separator
      className={`group flex shrink-0 items-center justify-center outline-none ${across ? "w-3" : "h-3"}`}
    >
      <span
        className={`rounded-full bg-line group-data-[separator=active]:bg-info group-data-[separator=focus]:bg-info group-data-[separator=hover]:bg-info ${across ? "h-12 w-1" : "h-1 w-12"}`}
      />
    </Separator>
  );
}
