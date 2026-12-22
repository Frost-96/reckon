import type { ReactNode } from "react";

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center gap-2.5 border-b border-line bg-panel px-4 py-2.5">
      <h1 className="m-0 mr-2 text-xl font-semibold">{title}</h1>
      {children}
    </header>
  );
}
