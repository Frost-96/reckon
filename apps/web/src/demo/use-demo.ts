import { useQuery } from "@tanstack/react-query";
import { fetchBusinessRecords, fetchDemoControls } from "./demo-api.ts";

const businessPollMs = 3000;

export function businessRecordsKey(taskId: string) {
  return ["business", taskId] as const;
}

export function useDemoControls() {
  return useQuery({
    queryKey: ["demo"],
    queryFn: fetchDemoControls,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  }).data;
}

export function useBusinessRecords(taskId: string, { polling }: { polling: boolean }) {
  const records = useQuery({
    queryKey: businessRecordsKey(taskId),
    queryFn: () => fetchBusinessRecords(taskId),
    refetchInterval: polling ? businessPollMs : false,
    refetchOnWindowFocus: false,
  });
  return { records: records.data, error: records.error };
}
