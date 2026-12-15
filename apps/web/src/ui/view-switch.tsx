import type { View } from "../workbench/view.ts";

const viewLabels: Record<View, string> = {
  customer: "顾客视角",
  split: "分栏",
};

const views: readonly View[] = ["customer", "split"];

export function ViewSwitch({ view, onSwitch }: { view: View; onSwitch(view: View): void }) {
  return (
    <fieldset className="m-0 flex min-w-0 overflow-hidden rounded-lg border border-line p-0">
      <legend className="sr-only">视图</legend>
      {views.map((candidate) => (
        <button
          key={candidate}
          type="button"
          aria-pressed={candidate === view}
          onClick={() => onSwitch(candidate)}
          className={`cursor-pointer border-0 px-2.5 py-1 text-xs ${candidate === view ? "bg-info text-panel" : "bg-panel text-ink"}`}
        >
          {viewLabels[candidate]}
        </button>
      ))}
    </fieldset>
  );
}
