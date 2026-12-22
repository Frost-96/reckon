import { pageOf } from "../page.ts";
import { ExperimentIndex } from "./experiment-index.tsx";
import { ExperimentPage } from "./experiment-page.tsx";
import { Workbench } from "./workbench.tsx";

export function App() {
  const page = pageOf(window.location.search);
  switch (page.kind) {
    case "workbench":
      return <Workbench taskId={page.taskId} />;
    case "experiment":
      return <ExperimentPage experimentId={page.experimentId} />;
    case "index":
      return <ExperimentIndex />;
  }
}
