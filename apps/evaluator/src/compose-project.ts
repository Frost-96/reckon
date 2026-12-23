import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:net";

type StackPorts = Record<"POSTGRES_PORT" | "API_PORT" | "BUSINESS_MOCK_PORT" | "WEB_PORT", string>;

export async function stackPorts(chosen: NodeJS.ProcessEnv = {}): Promise<StackPorts> {
  const servers: Server[] = [];
  const portOf = async (name: string): Promise<string> => {
    const given = chosen[name];
    if (given !== undefined) {
      return given;
    }
    const server = createServer().listen(0, "0.0.0.0");
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Could not find a free port");
    }
    return String(address.port);
  };
  try {
    return {
      POSTGRES_PORT: await portOf("POSTGRES_PORT"),
      API_PORT: await portOf("API_PORT"),
      BUSINESS_MOCK_PORT: await portOf("BUSINESS_MOCK_PORT"),
      WEB_PORT: await portOf("WEB_PORT"),
    };
  } finally {
    await Promise.all(servers.map((server) => server[Symbol.asyncDispose]()));
  }
}

export function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited ${code}`)),
    );
  });
}
