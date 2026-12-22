import type { ReactNode } from "react";

export function Panel({
  title,
  badges,
  children,
}: {
  title: string;
  badges?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="min-h-0 min-w-0 overflow-auto rounded-2xl border border-line bg-panel px-3.5 py-2.5">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <h2 className="m-0 mr-1 text-base font-semibold text-mute">{title}</h2>
        {badges}
      </div>
      {children}
    </section>
  );
}
