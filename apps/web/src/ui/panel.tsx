import { type ReactNode, useState } from "react";
import { CollapseButton } from "./block.tsx";

export function Panel({
  title,
  badges,
  onCollapse,
  children,
}: {
  title: string;
  badges?: ReactNode;
  onCollapse?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const heading = <h2 className="m-0 mr-1 text-base font-semibold text-mute">{title}</h2>;
  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-auto rounded-2xl border border-line bg-panel px-3.5 py-2.5">
      <div className={`flex flex-wrap items-center gap-1.5 ${open ? "mb-1.5" : ""}`}>
        {onCollapse === undefined ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-mute"
          >
            <span>{open ? "▾" : "▸"}</span>
            {heading}
          </button>
        ) : (
          heading
        )}
        {badges}
        {onCollapse !== undefined && <CollapseButton onCollapse={onCollapse} />}
      </div>
      {open && children}
    </section>
  );
}
