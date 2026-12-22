import { queryOptions, useQuery } from "@tanstack/react-query";
import { fetchExperiment, fetchExperiments } from "./experiment-api.ts";

export function experimentQuery(experimentId: string) {
  return queryOptions({
    queryKey: ["experiment", experimentId],
    queryFn: () => fetchExperiment(experimentId),
    refetchOnWindowFocus: false,
  });
}

export function experimentsQuery() {
  return queryOptions({
    queryKey: ["experiments"],
    queryFn: fetchExperiments,
    refetchOnWindowFocus: false,
  });
}

export function useExperiment(experimentId: string) {
  const { data, error } = useQuery(experimentQuery(experimentId));
  return { exported: data, error };
}

export function useExperiments() {
  const { data, error } = useQuery(experimentsQuery());
  return { experiments: data, error };
}
