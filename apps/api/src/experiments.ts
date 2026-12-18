import { exportExperiment, listExperiments } from "@reckon/experiment";
import type { ExecutionDb } from "@reckon/kernel";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ApiError, parseRequest } from "./tasks.ts";

const experimentParams = z.object({ experimentId: z.string() });

function experimentNotFound(): never {
  throw new ApiError(404, "EXPERIMENT_NOT_FOUND", "No such experiment");
}

export function registerExperimentRoutes(app: FastifyInstance, db: ExecutionDb): void {
  app.get("/experiments", async () => listExperiments(db));

  app.get("/experiments/:experimentId", async (request) => {
    const { experimentId } = parseRequest(experimentParams, request.params);
    if (!z.uuid().safeParse(experimentId).success) {
      experimentNotFound();
    }
    return (await exportExperiment(db, experimentId)) ?? experimentNotFound();
  });
}
