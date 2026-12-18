import { execFileSync } from "node:child_process";
import { generateDataset, scenarioSetDirectory, writeDataset } from "./dataset.ts";
import {
  defaultFreezeOptions,
  describeFreezeChange,
  freezeTestSet,
  verifyFreeze,
} from "./freeze.ts";

const usage = "Usage: pnpm dataset generate | freeze | verify";
const [command, ...extra] = process.argv.slice(2);
if (extra.length > 0) {
  console.error(usage);
  process.exit(2);
}

switch (command) {
  case "generate": {
    const written = await writeDataset(generateDataset());
    execFileSync(
      "pnpm",
      [
        "exec",
        "biome",
        "format",
        "--write",
        scenarioSetDirectory("dev"),
        scenarioSetDirectory("test"),
      ],
      { stdio: "inherit" },
    );
    console.log(`Wrote ${written.length} scenario files.`);
    break;
  }
  case "freeze": {
    const options = defaultFreezeOptions();
    const record = await freezeTestSet(options);
    console.log(
      `Froze ${Object.keys(record.testSet).length} test scenarios, the prompt, the tool definitions and the model in ${options.recordPath}.`,
    );
    break;
  }
  case "verify": {
    const check = await verifyFreeze(defaultFreezeOptions());
    if (!check.frozen) {
      console.error("The test set is not frozen yet: run `pnpm dataset freeze`.");
      process.exit(2);
    }
    for (const change of check.changes) {
      console.error(`Changed since the freeze: ${describeFreezeChange(change)}`);
    }
    if (check.changes.length > 0) {
      process.exit(1);
    }
    console.log("The test set, the prompt, the tool definitions and the model are as frozen.");
    break;
  }
  default:
    console.error(usage);
    process.exit(2);
}
