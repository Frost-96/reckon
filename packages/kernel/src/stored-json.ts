export function asStoredJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value) ?? "null");
}
