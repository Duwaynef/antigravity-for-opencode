import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  mapTierToGateTarget,
  parseUnknownAllowList,
  buildGateArgs,
  parseGateStatusOutput,
  extractRefusalCategory,
  checkBudgetGate,
  GATE_TIMEOUT_MS,
} from "../src/agy-gate";
import {
  parseAgyUsageBuckets,
  formatUsageLogLine,
  parseAgyJsonOutput,
} from "../src/agy-usage";
import { runAgy, AgyError, MAX_STDOUT_BYTES, setPhase1DepsForTests } from "../src/agy-runner";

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

describe("F2: budget gate", () => {
  test("maps known neon/helium tiers and marks others unknown", () => {
    expect(mapTierToGateTarget("neon-4-hi")).toEqual({
      kind: "known",
      model: "neon",
      level: "high",
      slug: "gemini-4-neon-high",
    });
    expect(mapTierToGateTarget("helium-med")).toEqual({
      kind: "known",
      model: "helium",
      level: "medium",
      slug: "gemini-helium-medium",
    });
    expect(mapTierToGateTarget("hydrogen-4-med")).toEqual({
      kind: "unknown",
      slug: "hydrogen-4-med",
    });
    expect(mapTierToGateTarget("carbon-4-hi")).toEqual({
      kind: "unknown",
      slug: "carbon-4-hi",
    });
    expect(mapTierToGateTarget("claude-opus-5-5-hi")).toEqual({
      kind: "unknown",
      slug: "claude-opus-5-5-hi",
    });
    expect(mapTierToGateTarget(undefined, "Custom Model")).toEqual({
      kind: "unknown",
      slug: "Custom Model",
    });
    // Explicit model override is always gated as unknown even when a known tier is supplied.
    expect(mapTierToGateTarget("helium-med", "Custom Model")).toEqual({
      kind: "unknown",
      slug: "Custom Model",
    });
    expect(mapTierToGateTarget("neon-4-hi", "Gemini Neon (High)")).toEqual({
      kind: "unknown",
      slug: "Gemini Neon (High)",
    });
  });

  test("GATE_TIMEOUT_MS is 180s", () => {
    expect(GATE_TIMEOUT_MS).toBe(180_000);
  });

  test("parseUnknownAllowList parses comma-separated values", () => {
    const list = parseUnknownAllowList({ AGY_GATE_UNKNOWN_ALLOW: " hydrogen-4-med , carbon-4-hi, " });
    expect([...list]).toEqual(["hydrogen-4-med", "carbon-4-hi"]);
  });

  test("buildGateArgs builds expected gemini-task --status argv", () => {
    expect(buildGateArgs(mapTierToGateTarget("neon-4-lo"))).toEqual([
      "--status",
      "--model",
      "neon",
      "--level",
      "low",
    ]);
    expect(buildGateArgs(mapTierToGateTarget("hydrogen-4-med"))).toEqual(["--status"]);
  });

  test("parseGateStatusOutput is fail-closed, scans all lines, and extracts refusal category", () => {
    expect(parseGateStatusOutput("GO\n", 0).allow).toBe(true);
    expect(parseGateStatusOutput("debug line\nGO ok\n", 0)).toEqual({
      allow: true,
      reason: "GO ok",
    });
    expect(parseGateStatusOutput("NO-GO weekly budget exhausted\n", 1)).toEqual({
      allow: false,
      reason: "weekly budget exhausted",
      refusalCode: "usage-check",
    });
    expect(parseGateStatusOutput("info: checking\nNO-GO pacing floor hit\n", 1)).toEqual({
      allow: false,
      reason: "pacing floor hit",
      refusalCode: "floor",
    });
    expect(extractRefusalCategory("projected burn too high")).toBe("burn");
    expect(extractRefusalCategory("insufficient spare quota")).toBe("spare");
    expect(extractRefusalCategory("estimate exceeds window")).toBe("estimate");
    expect(parseGateStatusOutput("", 0).allow).toBe(false);
    expect(parseGateStatusOutput("GO", 1).allow).toBe(false);
    expect(parseGateStatusOutput("unexpected text", 0).allow).toBe(false);
  });

  test("checkBudgetGate allows GO, blocks NO-GO, blocks stub errors, handles unknown-allow, abort, and GEMINI_TASK_STATE_DIR", async () => {
    let seenEnv: Record<string, string> | undefined;
    const go = await checkBudgetGate({
      tier: "helium-med",
      env: { GEMINI_TASK_STATE_DIR: "/tmp/custom-state", PATH: "/usr/bin" },
      spawnFn: ((_cmd: string[], opts: any) => {
        seenEnv = opts?.env;
        return makeFakeProc("GO\n", "", 0);
      }) as any,
    });
    expect(go.allow).toBe(true);
    expect(go.slug).toBe("gemini-helium-medium");
    expect(seenEnv?.GEMINI_TASK_STATE_DIR).toBe("/tmp/custom-state");

    const nogo = await checkBudgetGate({
      tier: "helium-med",
      spawnFn: (() => makeFakeProc("NO-GO pacing floor\n", "", 1)) as any,
    });
    expect(nogo.allow).toBe(false);
    expect(nogo.reason).toBe("pacing floor");
    expect(nogo.refusalCode).toBe("floor");

    const err = await checkBudgetGate({
      tier: "helium-med",
      spawnFn: (() => { throw new Error("ENOENT"); }) as any,
    });
    expect(err.allow).toBe(false);

    const blockedUnknown = await checkBudgetGate({
      tier: "hydrogen-4-med",
      env: {},
      spawnFn: (() => { throw new Error("should not spawn"); }) as any,
    });
    expect(blockedUnknown.allow).toBe(false);

    const blockedOverride = await checkBudgetGate({
      tier: "helium-med",
      model: "Custom Model",
      env: {},
      spawnFn: (() => { throw new Error("should not spawn"); }) as any,
    });
    expect(blockedOverride.allow).toBe(false);
    expect(blockedOverride.slug).toBe("Custom Model");

    const allowedUnknown = await checkBudgetGate({
      tier: "hydrogen-4-med",
      env: { AGY_GATE_UNKNOWN_ALLOW: "hydrogen-4-med" },
      spawnFn: (() => { throw new Error("should not spawn"); }) as any,
    });
    expect(allowedUnknown.allow).toBe(true);
    expect(allowedUnknown.unknownAllowed).toBe(true);

    const controller = new AbortController();
    controller.abort();
    const aborted = await checkBudgetGate({
      tier: "helium-med",
      signal: controller.signal,
      spawnFn: (() => { throw new Error("should not spawn"); }) as any,
    });
    expect(aborted.allow).toBe(false);
    expect(aborted.reason).toContain("aborted");
  });
});

describe("F3: usage.log formatting & JSON envelope parsing", () => {
  test("parseAgyUsageBuckets parses real command.data.groups[].buckets[] remaining_fraction shape and fails closed", () => {
    const fixture = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Claude",
              models: ["claude-opus-5-5-high"],
              buckets: [
                { name: "weekly", remaining_fraction: 0.4 },
                { name: "5h", remaining_fraction: 0.75 },
              ],
            },
            {
              name: "Gemini",
              models: ["gemini-helium-medium", "gemini-4-neon-high"],
              buckets: [
                { name: "weekly", remaining_fraction: 0.85 },
                { name: "5h", remaining_fraction: 0.925 },
              ],
            },
          ],
        },
      },
    });
    expect(parseAgyUsageBuckets(fixture, "gemini-helium-medium")).toEqual({
      weekly: "85%",
      fiveHour: "92.5%",
    });
    expect(parseAgyUsageBuckets(fixture, "claude-opus-5-5-high")).toEqual({
      weekly: "40%",
      fiveHour: "75%",
    });
    expect(parseAgyUsageBuckets(fixture)).toEqual({
      weekly: "40%",
      fiveHour: "75%",
    });
    expect(parseAgyUsageBuckets("not json")).toEqual({ weekly: "?", fiveHour: "?" });
    expect(parseAgyUsageBuckets("")).toEqual({ weekly: "?", fiveHour: "?" });
    expect(parseAgyUsageBuckets('{"command":{"data":{"groups":[]}}}')).toEqual({
      weekly: "?",
      fiveHour: "?",
    });
  });

  test("formatUsageLogLine matches gemini-task format and sanitizes whitespace/newlines", () => {
    const line = formatUsageLogLine({
      timestamp: new Date("2026-12-25T09:41:58.123Z"),
      model: "gemini-helium-medium",
      result: "ok",
      tokens: { input: 100, output: 50 },
      weeklyBefore: "12%",
      weeklyAfter: "12.5",
      fiveHourBefore: "?",
      fiveHourAfter: "4%",
      agent: "gemini-task-worker",
    });
    expect(line).toBe(
      '2026-12-25T09:41:58+00:00 model=gemini-helium-medium result=ok tokens={"input":100,"output":50} weekly_before=12% weekly_after=12.5% 5h_before=? 5h_after=4% agent=gemini-task-worker'
    );

    const custom = formatUsageLogLine({
      timestamp: new Date("2026-12-25T09:41:58Z"),
      model: "Custom Model\n(High)",
      result: "refused:pacing floor",
      agent: "my agent",
    });
    expect(custom).toBe(
      "2026-12-25T09:41:58+00:00 model=Custom_Model_(High) result=refused:pacing_floor tokens=none weekly_before=? weekly_after=? 5h_before=? 5h_after=? agent=my_agent"
    );
    expect(custom.match(/model=(\S+)/)?.[1]).toBe("Custom_Model_(High)");
  });

  test("parseAgyJsonOutput extracts response/usage/conversationId and falls back on non-JSON", () => {
    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          response: "done",
          usage: { input: 10, output: 20 },
          conversation_id: "ses_test123",
        })
      )
    ).toEqual({
      response: "done",
      usage: { input: 10, output: 20 },
      conversationId: "ses_test123",
      wasJson: true,
    });

    expect(parseAgyJsonOutput("plain text reply")).toEqual({
      response: "plain text reply",
      usage: null,
      wasJson: false,
    });

    expect(parseAgyJsonOutput('{"unrelated": 1}')).toEqual({
      response: '{"unrelated": 1}',
      usage: null,
      wasJson: false,
    });
  });
});

describe("runAgy Phase 1 integration (mocked subprocesses)", () => {
  test("budget gate refusal throws BUDGET_GATE_REFUSED and logs refused:<category>", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const calls: string[][] = [];
      const spawnFn = ((cmd: string[]) => {
        calls.push(cmd);
        return makeFakeProc("NO-GO pacing floor reached\n", "", 1);
      }) as any;

      let caught: any;
      try {
        await runAgy({ prompt: "hi", tier: "helium-med", workspace: "project" }, spawnFn);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AgyError);
      expect(caught.code).toBe("BUDGET_GATE_REFUSED");
      expect(calls.length).toBe(1);
      expect(calls[0][0]).toBe("gemini-task");

      const log = readFileSync(path.join(stateDir, "usage.log"), "utf8");
      expect(log).toContain("result=refused:floor");
      expect(log).toContain("model=gemini-helium-medium");
    } finally {
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("copy + code mode runs gate, build_copy, agy (--output-format json), post_turn, and logs ok", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    const realUsageFixture = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini",
              models: ["gemini-helium-medium"],
              buckets: [
                { name: "weekly", remaining_fraction: 0.9 },
                { name: "5h", remaining_fraction: 0.98 },
              ],
            },
          ],
        },
      },
    });
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      setPhase1DepsForTests({
        resolveGitToplevel: (dir: string) => dir,
        buildWorkspaceCopy: async (sourceRepo: string) => ({
          taskId: "t1",
          taskDir: "/tmp/opencode-agy/t1",
          repoDir: "/tmp/opencode-agy/t1/repo",
          sourceRepo,
        }),
      });
      const calls: Array<{ cmd: string[]; cwd?: string }> = [];
      const spawnFn = ((cmd: string[], opts: any) => {
        calls.push({ cmd, cwd: opts?.cwd });
        if (cmd[0] === "gemini-task") {
          return makeFakeProc("GO\n", "", 0);
        }
        if (cmd[0] === "agy" && cmd[1] === "usage") {
          return makeFakeProc(realUsageFixture, "", 0);
        }
        if (cmd[0] === "python3" && cmd[2].includes("post_turn")) {
          return makeFakeProc(
            '{"cumulativePatch":"/tmp/opencode-agy/t1/changes.patch","turnPatch":"/tmp/opencode-agy/t1/turn-1.patch","patches":["/tmp/opencode-agy/t1/changes.patch","/tmp/opencode-agy/t1/turn-1.patch"]}',
            "",
            0
          );
        }
        if (cmd[0] === "agy") {
          return makeFakeProc(
            JSON.stringify({
              response: "edited foo.ts",
              usage: { input: 5, output: 15 },
            }),
            "",
            0
          );
        }
        throw new Error(`unexpected spawn: ${cmd.join(" ")}`);
      }) as any;

      const result = await runAgy(
        { prompt: "edit foo.ts", tier: "helium-med", workspace: "copy", mode: "code", agent: "none" },
        spawnFn
      );
      expect(result.stdout).toBe("edited foo.ts");
      expect(result.workspace).toBe("copy");
      expect(result.mode).toBe("code");
      expect(result.taskDir).toBe("/tmp/opencode-agy/t1");
      expect(result.patches).toEqual([
        "/tmp/opencode-agy/t1/changes.patch",
        "/tmp/opencode-agy/t1/turn-1.patch",
      ]);

      const agyCall = calls.find((c) => c.cmd[0] === "agy" && c.cmd[1] !== "usage");
      expect(agyCall).toBeDefined();
      expect(agyCall!.cwd).toBe("/tmp/opencode-agy/t1/repo");
      expect(agyCall!.cmd).toContain("--output-format");
      expect(agyCall!.cmd).toContain("json");
      expect(agyCall!.cmd).toContain("--mode");
      expect(agyCall!.cmd).toContain("accept-edits");

      const log = readFileSync(path.join(stateDir, "usage.log"), "utf8");
      expect(log).toContain("model=gemini-helium-medium result=ok");
      expect(log).toContain("weekly_before=90%");
      expect(log).toContain("weekly_after=90%");
      expect(log).toContain("5h_before=98%");
      expect(log).toContain('tokens={"input":5,"output":15}');
    } finally {
      setPhase1DepsForTests(null);
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("retries once without --output-format json on unknown flag error and logs tokens=?", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const agyCalls: string[][] = [];
      const spawnFn = ((cmd: string[]) => {
        if (cmd[0] === "gemini-task") return makeFakeProc("GO\n", "", 0);
        if (cmd[0] === "agy" && cmd[1] === "usage") return makeFakeProc("{}", "", 0);
        if (cmd[0] === "agy") {
          agyCalls.push(cmd);
          if (cmd.includes("--output-format")) {
            return makeFakeProc("", "Error: unknown flag: --output-format\n", 2);
          }
          return makeFakeProc("plain fallback answer", "", 0);
        }
        throw new Error(`unexpected spawn: ${cmd.join(" ")}`);
      }) as any;

      const result = await runAgy({ prompt: "hi", tier: "helium-med", workspace: "project" }, spawnFn);
      expect(agyCalls.length).toBe(2);
      expect(agyCalls[0]).toContain("--output-format");
      expect(agyCalls[1]).not.toContain("--output-format");
      expect(result.stdout).toBe("plain fallback answer");

      const log = readFileSync(path.join(stateDir, "usage.log"), "utf8");
      expect(log).toContain("tokens=?");
    } finally {
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("rejects empty response inside JSON envelope as EMPTY_OUTPUT", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const spawnFn = ((cmd: string[]) => {
        if (cmd[0] === "gemini-task") return makeFakeProc("GO\n", "", 0);
        if (cmd[0] === "agy" && cmd[1] === "usage") return makeFakeProc("{}", "", 0);
        if (cmd[0] === "agy") {
          return makeFakeProc(JSON.stringify({ response: "   ", usage: { input: 1 } }), "", 0);
        }
        throw new Error(`unexpected spawn: ${cmd.join(" ")}`);
      }) as any;

      let caught: any;
      try {
        await runAgy({ prompt: "hi", tier: "helium-med", workspace: "project" }, spawnFn);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AgyError);
      expect(caught.code).toBe("EMPTY_OUTPUT");
    } finally {
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("parses JSON envelope before 100KB display truncation and caps envelope.response", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const bigText = "A".repeat(MAX_STDOUT_BYTES + 500);
      const spawnFn = ((cmd: string[]) => {
        if (cmd[0] === "gemini-task") return makeFakeProc("GO\n", "", 0);
        if (cmd[0] === "agy" && cmd[1] === "usage") return makeFakeProc("{}", "", 0);
        if (cmd[0] === "agy") {
          return makeFakeProc(
            JSON.stringify({ response: bigText, usage: { input: 99, output: 1000 } }),
            "",
            0
          );
        }
        throw new Error(`unexpected spawn: ${cmd.join(" ")}`);
      }) as any;

      const result = await runAgy({ prompt: "big", tier: "helium-med", workspace: "project" }, spawnFn);
      expect(result.usage).toEqual({ input: 99, output: 1000 });
      expect(result.stdout.startsWith("A".repeat(100))).toBe(true);
      expect(result.stdout).toContain("truncated 500 chars");
    } finally {
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
