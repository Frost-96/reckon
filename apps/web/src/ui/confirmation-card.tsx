import type { ConfirmationCardState } from "../conversation/cards.ts";
import type { ConfirmationField } from "../task-api.ts";
import { Button } from "./button.tsx";
import { Chip, type Tone } from "./chip.tsx";

const looks: Record<ConfirmationCardState, { label: string; tone: Tone }> = {
  pending: { label: "待确认", tone: "info" },
  confirmed: { label: "已确认", tone: "ok" },
  superseded: { label: "已失效", tone: "mute" },
};

interface ConfirmationCardProps {
  fields: readonly ConfirmationField[];
  state: ConfirmationCardState;
  answerable: boolean;
  onConfirm(): void;
  onAmend(): void;
}

export function ConfirmationCard({
  fields,
  state,
  answerable,
  onConfirm,
  onAmend,
}: ConfirmationCardProps) {
  const { label, tone } = looks[state];
  const faded = state === "superseded" ? "opacity-60" : "";
  return (
    <div className={`mt-2 rounded-lg border border-line bg-bg p-2 ${faded}`}>
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-md">
        {fields.map(({ label: name, value }) => (
          <div key={name} className="contents">
            <dt className="text-mute">{name}</dt>
            <dd className="m-0">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2 flex items-center gap-1.5">
        <Chip tone={tone}>{label}</Chip>
        {state === "pending" && (
          <>
            <Button primary disabled={!answerable} onClick={onConfirm}>
              确认
            </Button>
            <Button disabled={!answerable} onClick={onAmend}>
              修改
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
