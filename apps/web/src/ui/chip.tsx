import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "bad" | "info" | "mute";

const tones: Record<Tone, string> = {
  ok: "text-ok bg-soft-ok border-ok/30",
  warn: "text-warn bg-soft-warn border-warn/30",
  bad: "text-bad bg-soft-bad border-bad/30",
  info: "text-info bg-soft-info border-info/30",
  mute: "text-mute bg-bg border-line",
};

export function Chip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block whitespace-nowrap rounded-full border px-2 py-px text-xs ${tones[tone]}`}
    >
      {children}
    </span>
  );
}
