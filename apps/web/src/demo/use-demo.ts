import { type QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import {
  changeBusiness,
  dropWriteResponse,
  fetchBusinessRecords,
  fetchDemoControls,
  type OtherApplication,
} from "./demo-api.ts";

const businessPollMs = 3000;

function businessRecordsKey(taskId: string) {
  return ["business", taskId] as const;
}

export function businessRecordsQuery(taskId: string) {
  return queryOptions({
    queryKey: businessRecordsKey(taskId),
    queryFn: () => fetchBusinessRecords(taskId),
    refetchOnWindowFocus: false,
  });
}

export function refreshBusinessRecords(queryClient: QueryClient, taskId: string) {
  return queryClient.invalidateQueries({ queryKey: businessRecordsKey(taskId) });
}

export function businessChangingControls(queryClient: QueryClient, taskId: string) {
  async function thenRefresh(control: Promise<unknown>): Promise<void> {
    await control;
    await refreshBusinessRecords(queryClient, taskId);
  }
  return {
    dropWriteResponse: (endpoint: string) => thenRefresh(dropWriteResponse(taskId, endpoint)),
    changeBusiness: (changes: OtherApplication[]) => thenRefresh(changeBusiness(taskId, changes)),
  };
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
    ...businessRecordsQuery(taskId),
    refetchInterval: polling ? businessPollMs : false,
  });
  return { records: records.data, error: records.error };
}
