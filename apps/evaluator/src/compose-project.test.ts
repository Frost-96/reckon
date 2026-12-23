import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stackPorts } from "./compose-project.ts";

test("every port compose.yaml publishes gets a free port of its own", async () => {
  const composeFile = await readFile(join(import.meta.dirname, "../../../compose.yaml"), "utf8");
  const published = new Set(
    [...composeFile.matchAll(/- "\$\{(\w+):-\d+\}:\d+"/g)].map(([, name]) => name),
  );

  const ports = await stackPorts();

  expect(new Set(Object.keys(ports))).toEqual(published);
  expect(new Set(Object.values(ports)).size).toBe(published.size);
  for (const port of Object.values(ports)) {
    const server = createServer().listen(Number(port), "0.0.0.0");
    await once(server, "listening");
    server.close();
    await once(server, "close");
  }
});

test("a port already chosen is kept and the others are still allocated", async () => {
  const ports = await stackPorts({ API_PORT: "3000", PATH: "/bin" });

  expect(ports.API_PORT).toBe("3000");
  expect(Object.keys(ports)).toHaveLength(4);
  expect(ports.WEB_PORT).toMatch(/^\d+$/);
});
