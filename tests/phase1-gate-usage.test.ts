import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  mapTierToGateTarget,
  parseUnknownAllowList,
  buildGateArgs,
  parseGateStatusOutput,
  checkBudgetGate,
} from "../src/agy-gate";
import {
  parseAgyUsageBuckets,
  formatUsageLogLine,
  parseAgyJsonOutput,
} from "../src/agy-usage";
import { runAgy, AgyError } from "../src/agy-runner";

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

  test("parseGateStatusOutput is fail-closed", () => {
    expect(parseGateStatusOutput("GO\n", 0).allow).toBe(true);
    expect(parseGateStatusOutput("NO-GO weekly budget exhausted\n", 1)).toEqual({
      allow: false,
      reason: "weekly budget exhausted",
    });
    expect(parseGateStatusOutput("", 0).allow).toBe(false);
    expect(parseGateStatusOutput("GO", 1).allow).toBe(false);
    expect(parseGateStatusOutput("unexpected text", 0).allow).toBe(false);
  });

  test("checkBudgetGate allows GO, blocks NO-GO, blocks stub errors, handles unknown-allow", async () => {
    const go = await checkBudgetGate({
      tier: "helium-med",
      spawnFn: (() => makeFakeProc("GO\n", "", 0)) as any,
    });
    expect(go.allow).toBe(true);
    expect(go.slug).toBe("gemini-helium-medium");

    const nogo = await checkBudgetGate({
      tier: "helium-med",
      spawnFn: (() => makeFakeProc("NO-GO pacing floor\n", "", 1)) as any,
    });
    expect(nogo.allow).toBe(false);
    expect(nogo.reason).toBe("pacing floor");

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

    const allowedUnknown = await checkBudgetGate({
      tier: "hydrogen-4-med",
      env: { AGY_GATE_UNKNOWN_ALLOW: "hydrogen-4-med" },
      spawnFn: (() => { throw new Error("should not spawn"); }) as any,
    });
    expect(allowedUnknown.allow).toBe(true);
    expect(allowedUnknown.unknownAllowed).toBe(true);
  });
});

describe("F3: usage.log formatting & JSON envelope parsing", () => {
  test("parseAgyUsageBuckets handles top-level, array buckets, and fails closed", () => {
    expect(parseAgyUsageBuckets('{"weekly":{"used_pct":12.5},"5h":{"used_pct":3}}')).toEqual({
      weekly: "12.5%",
      fiveHour: "3%",
    });
    expect(
      parseAgyUsageBuckets(
        '{"buckets":[{"name":"weekly","remaining_pct":80},{"name":"5h","used_pct":10}]}'
      )
    ).toEqual({ weekly: "20%", fiveHour: "10%" });
    expect(parseAgyUsageBuckets("not json")).toEqual({ weekly: "?", fiveHour: "?" });
    expect(parseAgyUsageBuckets("")).toEqual({ weekly: "?", fiveHour: "?" });
  });

  test("formatUsageLogLine matches gemini-task format exactly", () => {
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

    const refused = formatUsageLogLine({
      timestamp: new Date("2026-12-25T09:41:58Z"),
      model: "hydrogen-4-med",
      result: "refused:usage-check",
    });
    expect(refused).toBe(
      "2026-12-25T09:41:58+00:00 model=hydrogen-4-med result=refused:usage-check tokens=none weekly_before=? weekly_after=? 5h_before=? 5h_after=? agent=none"
    );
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
  test("budget gate refusal throws BUDGET_GATE_REFUSED and logs refused:usage-check", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "opencode-agy-state-"));
    const prevStateDir = process.env.GEMINI_TASK_STATE_DIR;
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const calls: string[][] = [];
      const spawnFn = ((cmd: string[]) => {
        calls.push(cmd);
        return makeFakeProc("NO-GO quota low\n", "", 1);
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
      expect(log).toContain("result=refused:usage-check");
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
    try {
      process.env.GEMINI_TASK_STATE_DIR = stateDir;
      const calls: Array<{ cmd: string[]; cwd?: string }> = [];
      const spawnFn = ((cmd: string[], opts: any) => {
        calls.push({ cmd, cwd: opts?.cwd });
        if (cmd[0] === "gemini-task") {
          return makeFakeProc("GO\n", "", 0);
        }
        if (cmd[0] === "agy" && cmd[1] === "usage") {
          return makeFakeProc('{"weekly":{"used_pct":10},"5h":{"used_pct":2}}', "", 0);
        }
        if (cmd[0] === "python3" && cmd[2].includes("build_copy")) {
          return makeFakeProc(
            '{"taskId":"t1","taskDir":"/tmp/opencode-agy/t1","repoDir":"/tmp/opencode-agy/t1/repo"}',
            "",
            0
          );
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
      expect(log).toContain("weekly_before=10%");
      expect(log).toContain("weekly_after=10%");
      expect(log).toContain('tokens={"input":5,"output":15}');
    } finally {
      if (prevStateDir === undefined) delete process.env.GEMINI_TASK_STATE_DIR;
      else process.env.GEMINI_TASK_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
