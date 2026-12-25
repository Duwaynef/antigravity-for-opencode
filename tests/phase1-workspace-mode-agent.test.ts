import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resolveWorkspace,
  parseCopyBuildOutput,
  parsePostTurnOutput,
  buildWorkspaceCopy,
  runPostTurn,
  generateTaskId,
} from "../src/agy-workspace";
import {
  resolveMode,
  modeRules,
  wrapPromptWithMode,
  capAnswer,
} from "../src/agy-mode";
import {
  buildAgyArgs,
  resolveAgent,
  DEFAULT_AGENT_NAME,
  AgyError,
} from "../src/agy-runner";

function fakeStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function makeFakeProc(stdout: string, stderr = "", exitCode = 0) {
  return {
    stdout: fakeStream(stdout),
    stderr: fakeStream(stderr),
    stdin: { end() {} },
    exited: Promise.resolve(exitCode),
    kill() {},
  };
}

describe("F1: workspace resolution & python bridge", () => {
  test("defaults to copy when unset", () => {
    expect(resolveWorkspace(undefined, {})).toBe("copy");
  });

  test("honors AGY_DEFAULT_WORKSPACE env override", () => {
    expect(resolveWorkspace(undefined, { AGY_DEFAULT_WORKSPACE: "project" })).toBe("project");
    expect(resolveWorkspace(undefined, { AGY_DEFAULT_WORKSPACE: "copy" })).toBe("copy");
  });

  test("explicit arg overrides env", () => {
    expect(resolveWorkspace("copy", { AGY_DEFAULT_WORKSPACE: "project" })).toBe("copy");
    expect(resolveWorkspace("project", { AGY_DEFAULT_WORKSPACE: "copy" })).toBe("project");
  });

  test("rejects invalid workspace values", () => {
    expect(() => resolveWorkspace("invalid", {})).toThrow(AgyError);
    expect(() => resolveWorkspace(undefined, { AGY_DEFAULT_WORKSPACE: "bogus" })).toThrow(AgyError);
  });

  test("generateTaskId produces timestamp-hex format", () => {
    const id = generateTaskId(new Date("2026-12-25T09:41:58Z"));
    expect(id).toMatch(/^20261225-094158-[0-9a-f]{8}$/);
  });

  test("parseCopyBuildOutput realpath-verifies paths strictly inside tmpRoot and not inside sourceRepo", () => {
    const base = mkdtempSync(path.join(tmpdir(), "opencode-agy-ws-"));
    try {
      const tmpRoot = path.join(base, "tmp");
      const taskDir = path.join(tmpRoot, "t1");
      const repoDir = path.join(taskDir, "repo");
      const sourceRepo = path.join(base, "source");
      const outside = path.join(base, "outside");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(sourceRepo, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const info = parseCopyBuildOutput(
        JSON.stringify({ taskId: "t1", taskDir, repoDir }) + "\n",
        path.join(tmpRoot, "fallback"),
        "fallback",
        sourceRepo,
        tmpRoot
      );
      expect(info).toEqual({
        taskId: "t1",
        taskDir: realpathSync(taskDir),
        repoDir: realpathSync(repoDir),
        sourceRepo,
      });

      // Falls back to parsed.taskDir/repo (not fallbackTaskDir/repo).
      const fallbackInfo = parseCopyBuildOutput(
        JSON.stringify({ taskId: "t1", taskDir }) + "\n",
        path.join(tmpRoot, "other"),
        "other",
        sourceRepo,
        tmpRoot
      );
      expect(fallbackInfo.repoDir).toBe(realpathSync(repoDir));

      // Empty / invalid JSON rejected.
      expect(() => parseCopyBuildOutput("", taskDir, "t1", sourceRepo, tmpRoot)).toThrow(AgyError);
      expect(() => parseCopyBuildOutput("not-json", taskDir, "t1", sourceRepo, tmpRoot)).toThrow(AgyError);

      // Outside tmpRoot rejected.
      expect(() =>
        parseCopyBuildOutput(
          JSON.stringify({ taskId: "t1", taskDir: outside, repoDir: outside }),
          taskDir,
          "t1",
          sourceRepo,
          tmpRoot
        )
      ).toThrow(AgyError);

      // Symlink escaping tmpRoot rejected.
      const escapeLink = path.join(taskDir, "escape");
      symlinkSync(outside, escapeLink);
      expect(() =>
        parseCopyBuildOutput(
          JSON.stringify({ taskId: "t1", taskDir, repoDir: escapeLink }),
          taskDir,
          "t1",
          sourceRepo,
          tmpRoot
        )
      ).toThrow(AgyError);

      // Inside or equal to sourceRepo rejected even when tmpRoot is inside sourceRepo.
      const nestedTmp = path.join(sourceRepo, "nested-tmp");
      const nestedTask = path.join(nestedTmp, "t2");
      const nestedRepo = path.join(nestedTask, "repo");
      mkdirSync(nestedRepo, { recursive: true });
      expect(() =>
        parseCopyBuildOutput(
          JSON.stringify({ taskId: "t2", taskDir: nestedTask, repoDir: nestedRepo }),
          nestedTask,
          "t2",
          sourceRepo,
          nestedTmp
        )
      ).toThrow(AgyError);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("parsePostTurnOutput extracts patches and fails safe on bad output", () => {
    expect(
      parsePostTurnOutput(
        '{"cumulativePatch":"/tmp/t1/changes.patch","turnPatch":"/tmp/t1/turn-1.patch","patches":["/tmp/t1/changes.patch","/tmp/t1/turn-1.patch"]}'
      )
    ).toEqual({
      cumulativePatch: "/tmp/t1/changes.patch",
      turnPatch: "/tmp/t1/turn-1.patch",
      patches: ["/tmp/t1/changes.patch", "/tmp/t1/turn-1.patch"],
    });
    expect(parsePostTurnOutput("broken")).toEqual({ patches: [] });
  });

  test("buildWorkspaceCopy invokes python3 with argv including target and handles abort", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "opencode-agy-copy-"));
    try {
      const tmpRoot = path.join(base, "tmp");
      const taskDir = path.join(tmpRoot, "task-123");
      const repoDir = path.join(taskDir, "repo");
      const sourceRepo = path.join(base, "repo");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(sourceRepo, { recursive: true });

      const calls: string[][] = [];
      const spawnFn = ((cmd: string[]) => {
        calls.push(cmd);
        return makeFakeProc(
          JSON.stringify({
            taskId: "task-123",
            taskDir,
            repoDir,
          })
        );
      }) as any;

      const info = await buildWorkspaceCopy(sourceRepo, {
        spawnFn,
        taskId: "task-123",
        tmpRoot,
        target: "packages/app",
        env: { HOME: "/home/u" },
      });
      expect(calls.length).toBe(1);
      expect(calls[0][0]).toBe("python3");
      expect(calls[0][1]).toBe("-c");
      expect(calls[0][3]).toBe("/home/u/.local/bin/gemini-task-mcp");
      expect(calls[0][4]).toBe(sourceRepo);
      expect(calls[0][5]).toBe(tmpRoot);
      expect(calls[0][7]).toBe("packages/app");
      expect(info.repoDir).toBe(realpathSync(repoDir));

      const controller = new AbortController();
      controller.abort();
      await expect(
        buildWorkspaceCopy(sourceRepo, {
          spawnFn: (() => { throw new Error("should not spawn"); }) as any,
          tmpRoot,
          signal: controller.signal,
        })
      ).rejects.toThrow(AgyError);

      await expect(
        buildWorkspaceCopy(sourceRepo, {
          spawnFn,
          tmpRoot,
          target: "../escape",
        })
      ).rejects.toThrow(AgyError);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("runPostTurn is fail-safe when python exits non-zero", async () => {
    const spawnFn = (() => makeFakeProc("", "boom", 1)) as any;
    const result = await runPostTurn(
      { taskId: "t1", taskDir: "/tmp/t1", repoDir: "/tmp/t1/repo", sourceRepo: "/real" },
      { spawnFn }
    );
    expect(result).toEqual({ patches: [] });
  });
});

describe("F5: mode rules & validation", () => {
  test("requires workspace='copy' when mode is set", () => {
    expect(resolveMode("review", "copy")).toBe("review");
    expect(resolveMode("code", "copy")).toBe("code");
    expect(resolveMode(undefined, "project")).toBeUndefined();
    expect(() => resolveMode("review", "project")).toThrow(AgyError);
    expect(() => resolveMode("code", "project")).toThrow(AgyError);
    expect(() => resolveMode("invalid", "copy")).toThrow(AgyError);
  });

  test("modeRules is byte-identical to gemini-task-mcp mode_rules output", () => {
    // Exact strings captured from the installed gemini-task-mcp
    // (SourceFileLoader → mode_rules("review"|"code")); keep in sync.
    const cap =
      "Read only the files and line ranges named in the task, plus at " +
      "most 3 other directly related files. Do not survey the repo. " +
      "If you need more, stop and say what you need.";
    const expectedReview =
      "Answer the question about this repository copy. " + cap + " " +
      "Do not " +
      "modify any files; terminal commands are not needed. " +
      "Answer in at most ~40 lines: findings only, cite file:line, " +
      "no recap of the task or of steps taken.";
    const expectedCode =
      "Work inside this throwaway copy only: make the requested " +
      "changes by editing files in this directory. " + cap + " " +
      "Do not run " +
      "terminal commands (they are not permitted in this run), " +
      "do not access the network, do not touch anything outside " +
      "this directory. Finish with a summary of the changes in " +
      "at most ~40 lines (the patch is delivered separately): " +
      "what changed and why, no recap of the task or of steps " +
      "taken.";
    expect(modeRules("review")).toBe(expectedReview);
    expect(modeRules("code")).toBe(expectedCode);
  });

  test("wrapPromptWithMode leaves prompt untouched when mode is undefined", () => {
    expect(wrapPromptWithMode("do stuff", undefined)).toBe("do stuff");
    const wrapped = wrapPromptWithMode("fix bug", "code");
    expect(wrapped).toContain("Work inside this throwaway copy only");
    expect(wrapped).toContain("fix bug");
  });

  test("capAnswer truncates oversized output, writes <taskDir>/answer-N.txt, and includes path", () => {
    expect(capAnswer("short", 10)).toBe("short");
    const capped = capAnswer("0123456789abcdef", 10);
    expect(capped).toContain("0123456789");
    expect(capped).toContain("truncated 6 chars");

    const taskDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-cap-"));
    try {
      const first = capAnswer("0123456789abcdef", 10, taskDir);
      const firstPath = path.join(taskDir, "answer-1.txt");
      expect(first).toContain(firstPath);
      expect(readFileSync(firstPath, "utf8")).toBe("0123456789abcdef");

      const second = capAnswer("ABCDEFGHIJKLMNOP", 10, taskDir);
      const secondPath = path.join(taskDir, "answer-2.txt");
      expect(second).toContain(secondPath);
      expect(readFileSync(secondPath, "utf8")).toBe("ABCDEFGHIJKLMNOP");
    } finally {
      rmSync(taskDir, { recursive: true, force: true });
    }
  });
});

describe("F4: agent resolution & argv building", () => {
  test("defaults to gemini-task-worker in every workspace and mode (project included)", () => {
    const existsYes = () => true;
    expect(resolveAgent(undefined, { workspace: "copy", existsFn: existsYes })).toEqual({
      name: DEFAULT_AGENT_NAME,
      requested: DEFAULT_AGENT_NAME,
    });
    expect(resolveAgent(undefined, { workspace: "project", mode: "review", existsFn: existsYes })).toEqual({
      name: DEFAULT_AGENT_NAME,
      requested: DEFAULT_AGENT_NAME,
    });
    expect(resolveAgent(undefined, { workspace: "project", existsFn: existsYes })).toEqual({
      name: DEFAULT_AGENT_NAME,
      requested: DEFAULT_AGENT_NAME,
    });
    // explicit agent still overrides; "none" still disables, also in project mode
    expect(resolveAgent("my-agent", { workspace: "project", existsFn: existsYes })).toEqual({
      name: "my-agent",
      requested: "my-agent",
    });
    expect(resolveAgent("none", { workspace: "project", existsFn: existsYes })).toEqual({
      requested: "none",
    });
  });

  test("none or empty disables agent; missing file warns and skips flag", () => {
    expect(resolveAgent("none", { workspace: "copy", existsFn: () => true })).toEqual({
      requested: "none",
    });
    expect(resolveAgent("", { workspace: "copy", existsFn: () => true })).toEqual({
      requested: "none",
    });
    const missing = resolveAgent("my-agent", {
      workspace: "copy",
      home: "/tmp/no-such-home",
      existsFn: () => false,
    });
    expect(missing.name).toBeUndefined();
    expect(missing.requested).toBe("my-agent");
    expect(missing.warning).toContain("skipping --agent my-agent");
  });

  test("rejects flag-like or invalid-character agent names", () => {
    expect(() => resolveAgent("--bad", { workspace: "copy", existsFn: () => true })).toThrow(AgyError);
    expect(() => resolveAgent("../evil", { workspace: "copy", existsFn: () => true })).toThrow(AgyError);
    expect(() => resolveAgent("a/b", { workspace: "copy", existsFn: () => true })).toThrow(AgyError);
    expect(() => resolveAgent("bad agent", { workspace: "copy", existsFn: () => true })).toThrow(AgyError);
    expect(resolveAgent("valid_agent-1.0", { workspace: "copy", existsFn: () => true })).toEqual({
      name: "valid_agent-1.0",
      requested: "valid_agent-1.0",
    });
  });

  test("buildAgyArgs includes --agent and --mode accept-edits for code mode (including resume) and drops --project in copy mode", () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "opencode-agy-home-"));
    const prevHome = process.env.HOME;
    try {
      const agentsDir = path.join(fakeHome, ".gemini", "config", "agents");
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(path.join(agentsDir, "gemini-task-worker.md"), "# worker\n");
      process.env.HOME = fakeHome;

      const args = buildAgyArgs({
        prompt: "implement x",
        workspace: "copy",
        mode: "code",
        project: "real-project",
        conversation: "ses_abc123",
      });
      expect(args).toContain("--agent");
      expect(args[args.indexOf("--agent") + 1]).toBe("gemini-task-worker");
      expect(args).toContain("--mode");
      expect(args[args.indexOf("--mode") + 1]).toBe("accept-edits");
      expect(args).toContain("--conversation");
      expect(args).not.toContain("--project");
      expect(args[args.length - 2]).toBe("-p");
      expect(args[args.length - 1]).toContain("Work inside this throwaway copy only");

      const disabledArgs = buildAgyArgs({
        prompt: "plain",
        workspace: "project",
        project: "real-project",
        agent: "none",
      });
      expect(disabledArgs).not.toContain("--agent");
      expect(disabledArgs).not.toContain("--mode");
      expect(disabledArgs).toContain("--project");
      expect(disabledArgs[disabledArgs.length - 1]).toBe("plain");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
