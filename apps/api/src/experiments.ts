import {
  type ExperimentExport,
  exportExperiment,
  type ListedExperiment,
  listExperiments,
} from "@reckon/experiment";
import type { ExecutionDb } from "@reckon/kernel";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type * as wire from "./experiment-wire.ts";
import { ApiError, parseRequest } from "./tasks.ts";

const experimentParams = z.object({ experimentId: z.string() });

function experimentNotFound(): never {
  throw new ApiError(404, "EXPERIMENT_NOT_FOUND", "No such experiment");
}

export function listedExperimentView(listed: ListedExperiment) {
  return { ...listed, createdAt: listed.createdAt.toISOString() };
}

export function experimentExportView({ experiment, ...summary }: ExperimentExport) {
  return {
    experiment: { ...experiment, createdAt: experiment.createdAt.toISOString() },
    ...summary,
  };
}

export function registerExperimentRoutes(app: FastifyInstance, db: ExecutionDb): void {
  app.get<{ Reply: wire.ListedExperiment[] }>("/experiments", async () =>
    (await listExperiments(db)).map(listedExperimentView),
  );

  app.get<{ Reply: wire.ExperimentExport }>("/experiments/:experimentId", async (request) => {
    const { experimentId } = parseRequest(experimentParams, request.params);
    if (!z.uuid().safeParse(experimentId).success) {
      experimentNotFound();
    }
    const exported = await exportExperiment(db, experimentId);
    return exported === undefined ? experimentNotFound() : experimentExportView(exported);
  });
}
