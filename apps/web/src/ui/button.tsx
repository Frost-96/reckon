import type { ButtonHTMLAttributes } from "react";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  primary?: boolean;
}

export function Button({ primary = false, className = "", ...props }: ButtonProps) {
  const look = primary ? "border-info bg-info text-panel" : "border-line bg-panel text-ink";
  return (
    <button
      type="button"
      className={`cursor-pointer rounded-lg border px-2 py-0.5 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${look} ${className}`}
      {...props}
    />
  );
}
