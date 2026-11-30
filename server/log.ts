import pino from "pino";

// Synchronous writes make a phase start visible even if shutdown is killed.
export const log = pino(
  {
    base: { pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (level) => ({ level }) },
  },
  pino.destination({ dest: 2, sync: true }),
);

export async function shutdownPhase<T>(
  phase: string,
  run: () => T | Promise<T>,
): Promise<T> {
  const start = performance.now();
  log.info({ event: "shutdown.phase", phase, status: "start" });
  try {
    const result = await run();
    const fields = {
      event: "shutdown.phase",
      phase,
      status: result === false ? "failed" : "complete",
      durationMs: Math.round(performance.now() - start),
    };
    if (result === false) log.error(fields);
    else log.info(fields);
    return result;
  } catch (error) {
    log.error({
      event: "shutdown.phase",
      phase,
      status: "failed",
      durationMs: Math.round(performance.now() - start),
    });
    throw error;
  }
}
