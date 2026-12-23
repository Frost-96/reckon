import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "bad" | "info" | "mute";

const tones: Record<Tone, string> = {
  ok: "text-ok-ink bg-soft-ok border-ok/40",
  warn: "text-warn-ink bg-soft-warn border-warn/40",
  bad: "text-bad-ink bg-soft-bad border-bad/40",
  info: "text-info-ink bg-soft-info border-info/40",
  mute: "text-mute bg-bg border-line",
};

export function Chip({
  tone,
  strong = false,
  children,
}: {
  tone: Tone;
  strong?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-px text-sm ${strong ? "font-semibold" : "font-medium"} ${tones[tone]}`}
    >
      {children}
    </span>
  );
}
