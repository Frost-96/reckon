export type Page =
  | { kind: "workbench"; taskId: string }
  | { kind: "experiment"; experimentId: string }
  | { kind: "index" };

export function pageOf(search: string): Page {
  const params = new URLSearchParams(search);
  const taskId = params.get("task");
  if (taskId !== null && taskId !== "") {
    return { kind: "workbench", taskId };
  }
  const experimentId = params.get("experiment");
  if (experimentId !== null && experimentId !== "") {
    return { kind: "experiment", experimentId };
  }
  return { kind: "index" };
}

export function experimentHref(experimentId: string): string {
  return `?${new URLSearchParams({ experiment: experimentId })}`;
}
