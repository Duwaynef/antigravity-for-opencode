import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setPhase1DepsForTests, type Phase1Deps } from "../src/agy-runner";

/**
 * Permissive phase-1 side-effect stubs for tests that predate phase 1 and
 * mock spawn argv-blind. The budget gate always allows, usage logging and
 * probing are no-ops, and the workspace copy is a pass-through
 * (repoDir === sourceRepo) so cwd/--add-dir behaviour stays identical to
 * workspace:"project". The real implementations stay covered by
 * tests/phase1-*.test.ts, which never install these stubs.
 *
 * Install in `beforeAll`, restore in `afterAll`. This file is deliberately
 * not a test file: bun test only picks up *.test.* files.
 */
export function phase1PermissiveStubs(): Phase1Deps {
  return {
    checkBudgetGate: async () => ({
      allow: true,
      reason: "test stub (gate not under test here)",
      slug: "test-stub",
    }),
    appendUsageLog: async () => {},
    readUsagePct: async () => ({ weekly: "?", fiveHour: "?" }),
    resolveGitToplevel: (dir: string) => dir,
    buildWorkspaceCopy: async (sourceRepo: string) => ({
      taskId: "test-task",
      taskDir: sourceRepo,
      repoDir: sourceRepo,
      sourceRepo,
    }),
    runPostTurn: async () => ({ patches: [] }),
  };
}

let prevStateDir: string | undefined;
let stateDirSaved = false;

/**
 * Install the stubs and make sure GEMINI_TASK_STATE_DIR never points at the
 * real state directory, so a missed stub can still not write to the real
 * ~/.local/state/gemini-task/usage.log. An already-set value (e.g. a temp
 * dir chosen by the test runner) is respected.
 */
export function installPhase1Stubs(): void {
  if (!stateDirSaved) {
    prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    stateDirSaved = true;
  }
  if (!process.env.GEMINI_TASK_STATE_DIR) {
    process.env.GEMINI_TASK_STATE_DIR = mkdtempSync(
      path.join(tmpdir(), "opencode-agy-test-state-")
    );
  }
  setPhase1DepsForTests(phase1PermissiveStubs());
}

/** Restore the real phase-1 implementations for subsequent test files. */
export function restorePhase1Real(): void {
  setPhase1DepsForTests(null);
  if (stateDirSaved) {
    if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
    else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
    prevStateDir = undefined;
    stateDirSaved = false;
  }
}