export interface Sweeper {
  start(): void;
  stop(): Promise<void>;
}

export function createSweeper(
  sweep: () => Promise<unknown>,
  intervalMs: number,
  onError: (error: unknown) => void = (error) => console.error(error),
): Sweeper {
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let sweeping = Promise.resolve();
  const run = () => {
    sweeping = (async () => {
      try {
        await sweep();
      } catch (error) {
        onError(error);
      }
      if (running) {
        timer = setTimeout(run, intervalMs);
      }
    })();
  };
  return {
    start() {
      if (!running) {
        running = true;
        timer = setTimeout(run, intervalMs);
      }
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await sweeping;
    },
  };
}
