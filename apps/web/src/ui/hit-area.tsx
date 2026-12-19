export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function percent(part: number, whole: number): string {
  return `${(part / whole) * 100}%`;
}

export function HitArea({
  box,
  within,
  label,
  onEnter,
  onLeave,
}: {
  box: Box;
  within: { width: number; height: number };
  label: string;
  onEnter(): void;
  onLeave(): void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onFocus={onEnter}
      onBlur={onLeave}
      className="absolute m-0 cursor-crosshair border-0 bg-transparent p-0"
      style={{
        left: percent(box.x, within.width),
        top: percent(box.y, within.height),
        width: percent(box.width, within.width),
        height: percent(box.height, within.height),
      }}
    />
  );
}
