// Types of scripts/rerun-lost-job.mjs, for its test.
export function rerunLostJob(
  run: { runId: number; attempt: number },
  gh?: (...args: string[]) => string,
  wait?: (ms: number) => Promise<unknown>,
): Promise<string>;
