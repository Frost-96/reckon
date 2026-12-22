import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

const src = import.meta.dirname;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const sources = sourceFiles(src).map((path) => ({
  file: relative(src, path),
  text: readFileSync(path, "utf8"),
}));

const styles = readFileSync(join(src, "styles.css"), "utf8");
const theme = styles.slice(styles.indexOf("@theme"), styles.indexOf("}", styles.indexOf("@theme")));

function tokens(namespace: string): Map<string, string> {
  const pattern = new RegExp(`--${namespace}-([a-z0-9-]+):\\s*([^;]+);`, "g");
  return new Map([...theme.matchAll(pattern)].map(([, name = "", value = ""]) => [name, value]));
}

const colors = new Set(tokens("color").keys());
const sizes = tokens("text");

const keywords: Record<string, readonly string[]> = {
  text: [
    "left",
    "center",
    "right",
    "start",
    "end",
    "justify",
    "wrap",
    "nowrap",
    "balance",
    "pretty",
    "ellipsis",
    "clip",
  ],
  bg: ["transparent", "none"],
  border: [
    "t",
    "b",
    "l",
    "r",
    "x",
    "y",
    "s",
    "e",
    "0",
    "2",
    "4",
    "8",
    "solid",
    "dashed",
    "dotted",
    "double",
    "none",
    "hidden",
    "collapse",
    "separate",
    "transparent",
  ],
  fill: ["none"],
  stroke: ["none", "0", "1", "2"],
  ring: ["0", "1", "2", "4", "8", "inset"],
  outline: ["none", "hidden", "0", "1", "2", "4", "8", "solid", "dashed", "dotted"],
  shadow: ["xs", "sm", "md", "lg", "xl", "2xl", "none", "inner"],
  from: [],
  via: [],
  to: [],
};

const utility =
  /(?<![\w-])(?:[a-z0-9-]+:)*(text|bg|border(?:-[trblxyse])?|fill|stroke|ring|outline|shadow|from|via|to)-(\[[^\]\s]*\]|[a-z0-9-]+)(?:\/\d+)?(?![\w-])/g;

function utilities() {
  return sources.flatMap(({ file, text }) =>
    [...text.matchAll(utility)].map(([found, prefix = "", value = ""]) => ({
      file,
      found,
      prefix: prefix.replace(/-[trblxyse]$/, ""),
      value,
    })),
  );
}

test("component source writes no color literal, color attribute or inline color and font size: they come from styles.css tokens", () => {
  const literal =
    /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(|\b(?:fill|stroke|color)=["'{](?!none["'])|\b(?:fill|stroke)\s*:\s*["'`](?!(?:fill|stroke)-)|\b(?:color|background(?:Color)?|fontSize)\s*:/g;
  const found = sources.flatMap(({ file, text }) =>
    [...text.matchAll(literal)].map(([match]) => `${file}: ${match}`),
  );

  expect(found).toEqual([]);
});

test("class names carry no arbitrary color or font size", () => {
  const found = utilities()
    .filter(
      ({ prefix, value }) =>
        value.startsWith("[") && !(prefix === "border" && /^\[[\d.]+(px|rem)\]$/.test(value)),
    )
    .map(({ file, found }) => `${file}: ${found}`);

  expect(found).toEqual([]);
});

test("every color and font size a class names is a styles.css token", () => {
  const found = utilities()
    .filter(({ value }) => !value.startsWith("["))
    .filter(({ prefix, value }) => {
      const allowed = keywords[prefix] ?? [];
      return (
        !colors.has(value) && !(prefix === "text" && sizes.has(value)) && !allowed.includes(value)
      );
    })
    .map(({ file, found }) => `${file}: ${found}`);

  expect(found).toEqual([]);
});

test("font sizes are rem, and none is below what stays readable on a projector", () => {
  const unreadable = [...sizes]
    .filter(([name]) => !name.includes("--"))
    .filter(([, value]) => !value.endsWith("rem") || Number.parseFloat(value) < 0.875)
    .map(([name, value]) => `--text-${name}: ${value}`);

  expect(sizes.size).toBeGreaterThan(0);
  expect(unreadable).toEqual([]);
});
