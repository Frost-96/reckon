import type { Shown, ShownTable } from "../experiment/result-tables.ts";
import { Chip } from "./chip.tsx";

function ShownCell({ shown, first }: { shown: Shown; first: boolean }) {
  return (
    <td
      className={`border-b border-line px-2 py-1.5 align-top whitespace-nowrap ${first ? "sticky left-0 bg-panel" : ""}`}
    >
      {shown.status === null ? (
        <span className="tabular-nums">{shown.text}</span>
      ) : (
        <Chip tone={shown.status}>{shown.text}</Chip>
      )}
      {shown.detail !== null && <div className="text-2xs text-mute">{shown.detail}</div>}
    </td>
  );
}

export function ShownTableView({ table, label }: { table: ShownTable; label: string }) {
  if (table.rows.length === 0) {
    return <p className="m-0 text-mute">没有数据。</p>;
  }
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-panel">
      <table aria-label={label} className="w-max min-w-full border-collapse text-sm">
        <thead>
          <tr>
            {table.headings.map((heading, index) => (
              <th
                key={heading}
                scope="col"
                className={`border-b border-line bg-bg px-2 py-1.5 text-left text-xs font-semibold whitespace-nowrap text-mute ${index === 0 ? "sticky left-0" : ""}`}
              >
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row) => (
            <tr key={row.key} data-row={row.key}>
              {row.cells.map((shown, index) => (
                <ShownCell key={table.headings[index]} shown={shown} first={index === 0} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
