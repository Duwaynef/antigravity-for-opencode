import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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

  test("parseCopyBuildOutput parses valid JSON and rejects empty/bad output", () => {
    const info = parseCopyBuildOutput(
      '{"taskId":"t1","taskDir":"/tmp/t1","repoDir":"/tmp/t1/repo"}\n',
      "/tmp/t1",
      "t1",
      "/real/repo"
    );
    expect(info).toEqual({
      taskId: "t1",
      taskDir: "/tmp/t1",
      repoDir: "/tmp/t1/repo",
      sourceRepo: "/real/repo",
    });
    expect(() => parseCopyBuildOutput("", "/tmp/t1", "t1", "/real/repo")).toThrow(AgyError);
    expect(() => parseCopyBuildOutput("not-json", "/tmp/t1", "t1", "/real/repo")).toThrow(AgyError);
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

  test("buildWorkspaceCopy invokes python3 with argv and returns copy info", async () => {
    const calls: string[][] = [];
    const spawnFn = ((cmd: string[]) => {
      calls.push(cmd);
      return makeFakeProc(
        JSON.stringify({
          taskId: "task-123",
          taskDir: "/tmp/opencode-agy/task-123",
          repoDir: "/tmp/opencode-agy/task-123/repo",
        })
      );
    }) as any;

    const info = await buildWorkspaceCopy("/real/repo", {
      spawnFn,
      taskId: "task-123",
      env: { HOME: "/home/u" },
    });
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe("python3");
    expect(calls[0][1]).toBe("-c");
    expect(calls[0][3]).toBe("/home/u/.local/bin/gemini-task-mcp");
    expect(calls[0][4]).toBe("/real/repo");
    expect(info.repoDir).toBe("/tmp/opencode-agy/task-123/repo");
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

  test("modeRules includes exploration cap and mode-specific constraints", () => {
    const review = modeRules("review");
    expect(review).toContain("at most 3 directly related files");
    expect(review).toContain("Do not modify any files");
    expect(review).toContain("file:line");

    const code = modeRules("code");
    expect(code).toContain("at most 3 directly related files");
    expect(code).toContain("Do not run terminal commands");
    expect(code).toContain("~40 lines");
  });

  test("wrapPromptWithMode leaves prompt untouched when mode is undefined", () => {
    expect(wrapPromptWithMode("do stuff", undefined)).toBe("do stuff");
    const wrapped = wrapPromptWithMode("fix bug", "code");
    expect(wrapped).toContain("Rules (mode: code):");
    expect(wrapped).toContain("fix bug");
  });

  test("capAnswer truncates oversized output with marker", () => {
    expect(capAnswer("short", 10)).toBe("short");
    const capped = capAnswer("0123456789abcdef", 10);
    expect(capped).toContain("0123456789");
    expect(capped).toContain("truncated 6 chars");
  });
});

describe("F4: agent resolution & argv building", () => {
  test("defaults to gemini-task-worker for copy/review/code, none for project", () => {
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

  test("rejects flag-like agent name", () => {
    expect(() => resolveAgent("--bad", { workspace: "copy", existsFn: () => true })).toThrow(AgyError);
  });

  test("buildAgyArgs includes --agent and --mode accept-edits for code mode (including resume)", () => {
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
        conversation: "ses_abc123",
      });
      expect(args).toContain("--agent");
      expect(args[args.indexOf("--agent") + 1]).toBe("gemini-task-worker");
      expect(args).toContain("--mode");
      expect(args[args.indexOf("--mode") + 1]).toBe("accept-edits");
      expect(args).toContain("--conversation");
      expect(args[args.length - 2]).toBe("-p");
      expect(args[args.length - 1]).toContain("Rules (mode: code):");

      const disabledArgs = buildAgyArgs({
        prompt: "plain",
        workspace: "project",
        agent: "none",
      });
      expect(disabledArgs).not.toContain("--agent");
      expect(disabledArgs).not.toContain("--mode");
      expect(disabledArgs[disabledArgs.length - 1]).toBe("plain");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
