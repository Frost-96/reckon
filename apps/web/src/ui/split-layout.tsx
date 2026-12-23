import type { ReactNode } from "react";
import { Group, Panel } from "react-resizable-panels";
import { Block, ResizeHandle, useRememberedLayout } from "./block.tsx";

type BlockContent = (collapse: () => void) => ReactNode;

interface SplitLayoutProps {
  conversation: BlockContent;
  timeline: BlockContent;
  writeIntents: BlockContent;
  business: BlockContent | null;
}

export function SplitLayout({ conversation, timeline, writeIntents, business }: SplitLayoutProps) {
  const columns = useRememberedLayout("workbench-columns");
  const right = useRememberedLayout(
    business === null ? "workbench-right" : "workbench-right-with-business",
  );
  const lower = useRememberedLayout("workbench-lower");
  return (
    <main className="flex min-h-0 flex-1 px-4 py-3">
      <Group orientation="horizontal" {...columns} className="min-h-0 flex-1">
        <Block
          id="conversation"
          title="对话工作台"
          orientation="horizontal"
          defaultSize="36%"
          minSize="20rem"
        >
          {conversation}
        </Block>
        <ResizeHandle orientation="horizontal" />
        <Panel id="right" minSize="24rem" className="flex min-h-0 min-w-0">
          <Group orientation="vertical" {...right} className="min-h-0 flex-1">
            <Block
              id="timeline"
              title="单任务执行时间线"
              orientation="vertical"
              defaultSize="68%"
              minSize="10rem"
            >
              {timeline}
            </Block>
            <ResizeHandle orientation="vertical" />
            {business === null ? (
              <Block
                id="write-intents"
                title="写入意图"
                orientation="vertical"
                defaultSize="32%"
                minSize="6rem"
              >
                {writeIntents}
              </Block>
            ) : (
              <Panel id="lower" defaultSize="32%" minSize="6rem" className="flex min-h-0 min-w-0">
                <Group orientation="horizontal" {...lower} className="min-h-0 flex-1">
                  <Block
                    id="write-intents"
                    title="写入意图"
                    orientation="horizontal"
                    defaultSize="45%"
                    minSize="14rem"
                  >
                    {writeIntents}
                  </Block>
                  <ResizeHandle orientation="horizontal" />
                  <Block
                    id="business"
                    title="业务库"
                    orientation="horizontal"
                    defaultSize="55%"
                    minSize="14rem"
                  >
                    {business}
                  </Block>
                </Group>
              </Panel>
            )}
          </Group>
        </Panel>
      </Group>
    </main>
  );
}
