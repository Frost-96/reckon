import { join } from "node:path";
import { drizzleCheckProblems } from "@reckon/shared/testing";
import { expect, test } from "vitest";

test("the execution database's migrations have no conflicting branches and reach the schema", async () => {
  expect(await drizzleCheckProblems(join(import.meta.dirname, "../.."))).toEqual([]);
});
