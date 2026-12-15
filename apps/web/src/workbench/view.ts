export type View = "split" | "customer";

export function viewOf(search: string): View {
  return new URLSearchParams(search).get("view") === "customer" ? "customer" : "split";
}

export function searchWithView(search: string, view: View): string {
  const params = new URLSearchParams(search);
  if (view === "customer") {
    params.set("view", "customer");
  } else {
    params.delete("view");
  }
  const written = params.toString();
  return written === "" ? "" : `?${written}`;
}

export type Panel = "conversation" | "demo_controls" | "timeline" | "write_intents" | "business";

export function panelsOf(view: View, { demo }: { demo: boolean }): ReadonlySet<Panel> {
  const panels: Panel[] = ["conversation"];
  if (demo) {
    panels.push("demo_controls");
  }
  if (view === "split") {
    panels.push("timeline", "write_intents");
    if (demo) {
      panels.push("business");
    }
  }
  return new Set(panels);
}
