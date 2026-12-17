import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { rerunLostJob } from "../scripts/rerun-lost-job.mjs";

/** The rerun must hide no real failure, and must not stop the run of a newer commit. */

const LOST = "The job was not acquired by Runner of type hosted even after multiple attempts";
const BUSY = "Due to capacity constraints, jobs targeting macOS arm64 runners may be slow.";
const RERUN = ["--method", "POST", "repos/{owner}/{repo}/actions/jobs/7/rerun"];

const green = { id: 1, name: "Check", conclusion: "success" };
const skipped = { id: 2, name: "Page tests", conclusion: "skipped" };
const macos = { id: 7, name: "macos-latest", conclusion: "cancelled", steps: [] as unknown[] };

/** Runs the script against a fake GitHub, and gives its answer, its calls and its waits. */
async function run({
  jobs = [green, skipped, macos],
  messages = [LOST, BUSY],
  newest = 50,
  attempt = 1,
  attemptNow = attempt,
  event = "pull_request",
  open = 1,
  fork = { owner: { login: "a&n" } },
}: {
  jobs?: { id: number; name: string; conclusion: string; steps?: unknown[] }[];
  messages?: string[];
  newest?: number;
  attempt?: number;
  attemptNow?: number;
  event?: string;
  open?: number;
  fork?: { owner: { login: string } } | null;
} = {}) {
  const gh = vi.fn<(...args: string[]) => string>((...args) => {
    const path = args.at(-1) ?? "";
    if (path.includes("/attempts/")) return JSON.stringify({ jobs });
    if (path.endsWith("/annotations"))
      return JSON.stringify(messages.map((message) => ({ message })));
    if (path.includes("/workflows/ci.yml/runs?")) {
      return JSON.stringify({ workflow_runs: newest ? [{ id: newest }] : [] });
    }
    if (path.endsWith("/actions/runs/50")) {
      const head = { head_branch: "feat/a&b", head_repository: fork };
      return JSON.stringify({ ...head, event, run_attempt: attemptNow });
    }
    if (path.includes("/pulls?")) return JSON.stringify(Array.from({ length: open }, () => ({})));
    return "";
  });
  const wait = vi.fn<(ms: number) => Promise<void>>(async () => {});
  const answer = await rerunLostJob({ runId: 50, attempt }, gh, wait);
  return {
    answer,
    calls: gh.mock.calls,
    reran: gh.mock.calls.some((c) => c.includes("POST")),
    wait,
  };
}

describe("rerun of a job that had no runner", () => {
  it("starts only the lost job again, after 30 minutes", async () => {
    const { answer, calls, wait } = await run();
    expect(answer).toBe('"macos-latest" runs again');
    expect(calls.at(-1)).toEqual(RERUN);
    expect(wait.mock.calls).toEqual([[30 * 60_000]]);
  });

  it("reads the jobs of the attempt that ended, and waits longer after each one", async () => {
    const { calls, wait, reran } = await run({ attempt: 3 });
    expect(calls[0]?.[0]).toContain("/actions/runs/50/attempts/3/jobs");
    expect(wait.mock.calls).toEqual([[90 * 60_000]]);
    expect(reran).toBe(true);
  });

  it.each([
    ["a test failed on macOS", { jobs: [green, { ...macos, conclusion: "failure" }] }],
    ["a person or a newer commit cancelled the job", { messages: ["The run was canceled.", BUSY] }],
    ["another job failed too", { jobs: [macos, { ...green, conclusion: "failure" }] }],
    ["the code of the job wrote the message itself", { jobs: [green, { ...macos, steps: [{}] }] }],
    ["no job is red", { jobs: [green] }],
    ["the run has no job", { jobs: [] }],
    ["two jobs had no runner", { jobs: [macos, { ...macos, id: 8 }] }],
    ["the job took too long", { jobs: [{ ...macos, conclusion: "timed_out" }] }],
    ["the job has only the note about the capacity", { messages: [BUSY] }],
    ["the job has no message", { messages: [] }],
  ])("does nothing, without a wait, when %s", async (_, github) => {
    const { reran, wait, answer } = await run(github);
    expect(reran).toBe(false);
    expect(wait).not.toHaveBeenCalled();
    expect(answer).toContain("nothing to do");
  });

  it.each([
    ["a newer commit has its own run, which a rerun would cancel", { newest: 51 }],
    ["a person started the run again", { attemptNow: 2 }],
    ["the branch has no run any more", { newest: 0 }],
    ["the pull request was merged or closed", { open: 0 }],
    ["the fork of the pull request was deleted", { fork: null }],
  ])("does nothing after the wait when %s", async (_, github) => {
    const { reran, wait } = await run(github);
    expect(wait).toHaveBeenCalledOnce();
    expect(reran).toBe(false);
  });

  it("starts the job of a push to main again, which has no pull request", async () => {
    const { reran } = await run({ event: "push", open: 0 });
    expect(reran).toBe(true);
  });

  it("keeps a special character of a branch name out of the query", async () => {
    const { calls } = await run();
    const paths = calls.map((c) => c[0]);
    expect(paths).toContainEqual(expect.stringMatching(/\?branch=feat%2Fa%26b&per_page=1$/));
    expect(paths).toContainEqual(expect.stringMatching(/\?state=open&head=a%26n:feat%2Fa%26b$/));
  });
});

const read = (name: string) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");

// a fake gh in the PATH; Windows starts no script without an extension, and CI runs this on Linux
describe.skipIf(process.platform === "win32")("the script as the workflow starts it", () => {
  const script = fileURLToPath(new URL("../scripts/rerun-lost-job.mjs", import.meta.url));

  function start(gh: string) {
    const dir = mkdtempSync(join(tmpdir(), "rerun-"));
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
      return execFileSync(process.execPath, [script], {
        encoding: "utf8",
        stdio: "pipe",
        env: { PATH: `${dir}${delimiter}/usr/bin${delimiter}/bin`, RUN_ID: "50", RUN_ATTEMPT: "2" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("asks gh for the attempt that ended, and prints a job name that is no command for GitHub", () => {
    const jobs = [{ id: 7, name: "x\n::error::y", conclusion: "failure", steps: [] }];
    const path = "repos/{owner}/{repo}/actions/runs/50/attempts/2/jobs?per_page=100";
    const out = start(
      `case "$*" in "api ${path}") cat <<'END'\n${JSON.stringify({ jobs })}\nEND\n;; *) exit 1;; esac`,
    );
    expect(out).toBe('"x\\n::error::y" ran: nothing to do\n');
  });

  it("fails when GitHub gives an error, so the run is not green", () => {
    expect(() => start("echo 'HTTP 403' >&2; exit 1")).toThrow(/HTTP 403/);
  });
});

describe("the workflow of the rerun", () => {
  const text = read("rerun-lost-job.yml");

  it("follows the CI workflow by its name, and not the release", () => {
    expect(read("ci.yml")).toMatch(/^name: CI$/m);
    expect(text).toContain("workflows: [CI]");
  });

  it("starts when a run ended and is not green, and stops after the third rerun", () => {
    expect(text).toContain("    types: [completed]\n");
    expect(text).toContain(
      "    if: github.event.workflow_run.conclusion != 'success' && github.event.workflow_run.run_attempt < 4\n",
    );
  });

  it("gives the job more time than the longest wait of 90 minutes", () => {
    expect(Number(text.match(/timeout-minutes: (\d+)/)?.[1])).toBeGreaterThan(90);
  });

  it("passes each value that the script and gh read: a missing one ends in a green run", () => {
    const env = text.match(/^ {10}[A-Z_]+: \$.*$/gm)?.map((l) => l.trim());
    expect(env).toEqual([
      "GH_TOKEN: ${{ github.token }}",
      "GH_REPO: ${{ github.repository }}",
      "RUN_ID: ${{ github.event.workflow_run.id }}",
      "RUN_ATTEMPT: ${{ github.event.workflow_run.run_attempt }}",
    ]);
    const script = readFileSync(new URL("../scripts/rerun-lost-job.mjs", import.meta.url), "utf8");
    expect(script).toContain("const { RUN_ID, RUN_ATTEMPT } = process.env;");
    expect(script).toContain("{ runId: Number(RUN_ID), attempt: Number(RUN_ATTEMPT) }");
  });

  it("can write, so it never gets the code of a pull request", () => {
    expect(text).not.toContain("ref:");
    expect(text).toContain("persist-credentials: false");
    expect(text.match(/^\s+(- )?run: .*/gm)).toEqual([
      "        run: node scripts/rerun-lost-job.mjs",
    ]);
    expect(text.match(/^\s+[\w-]+: (write|read)$/gm)?.map((l) => l.trim())).toEqual([
      "actions: write",
      "checks: read",
      "contents: read",
      "pull-requests: read",
    ]);
  });
});
