// Runs the macOS job of a CI run again when GitHub had no runner for it. GitHub then cancels the job before
// its first step, and the run is red although no test failed. .github/workflows/rerun-lost-job.yml starts it.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const REPO = "repos/{owner}/{repo}"; // gh fills in both, from GH_REPO
const NO_RUNNER = "The job was not acquired by Runner";
const WAIT_MS = 30 * 60_000;

const api = (...args) => execFileSync("gh", ["api", ...args], { encoding: "utf8" });

/**
 * Starts the lost job of a CI run again, after a wait, and returns what it did. It does nothing when
 * another job is not green too: the run then stays red, and a person must look.
 */
export async function rerunLostJob({ runId, attempt }, gh = api, wait = sleep) {
  const { jobs } = JSON.parse(
    gh(`${REPO}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
  );
  const red = jobs.filter((j) => j.conclusion !== "success" && j.conclusion !== "skipped");
  if (red.length !== 1) return `${red.length} jobs are not green: nothing to do`;
  const [job] = red;
  // a pull request from a fork selects this name: as JSON it stays on one line, after the quote, and
  // GitHub does not read it as a command (::error::)
  const name = JSON.stringify(job.name);
  // a job with a step ran code, and that code can write the message below itself
  if (job.conclusion !== "cancelled" || job.steps.length > 0) return `${name} ran: nothing to do`;
  // a person or a newer commit also cancels a job before its first step: only the message tells them apart
  const notes = JSON.parse(gh(`${REPO}/check-runs/${job.id}/annotations`));
  if (!notes.some((n) => n.message.startsWith(NO_RUNNER))) {
    return `${name} did not stop for lack of a runner: nothing to do`;
  }

  await wait(attempt * WAIT_MS);

  const run = JSON.parse(gh(`${REPO}/actions/runs/${runId}`));
  const branch = encodeURIComponent(run.head_branch);
  // CI runs one time per branch: an old run that starts again cancels the run of a newer commit
  const { workflow_runs: runs } = JSON.parse(
    gh(`${REPO}/actions/workflows/ci.yml/runs?branch=${branch}&per_page=1`),
  );
  if (runs[0]?.id !== runId || run.run_attempt !== attempt) {
    return "the branch has a newer run: nothing to do";
  }
  // a merged pull request needs no macOS runner, and main needs one at that moment
  if (run.event === "pull_request") {
    // a deleted fork has no repository, and its pull request is closed
    const owner = run.head_repository?.owner.login;
    const open = owner
      ? JSON.parse(gh(`${REPO}/pulls?state=open&head=${encodeURIComponent(owner)}:${branch}`))
      : [];
    if (open.length === 0) return "the pull request is closed: nothing to do";
  }
  gh("--method", "POST", `${REPO}/actions/jobs/${job.id}/rerun`);
  return `${name} runs again`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { RUN_ID, RUN_ATTEMPT } = process.env;
  const answer = await rerunLostJob({ runId: Number(RUN_ID), attempt: Number(RUN_ATTEMPT) });
  process.stdout.write(`${answer}\n`);
}
