import { spawn } from "bun";
import { homedir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AgyError, buildChildEnv, type SpawnFn } from "./agy-runner";

export type AgyWorkspace = "copy" | "project";

export const DEFAULT_OPENCODE_AGY_TMP_ROOT = "/tmp/opencode-agy";
export const WORKSPACE_CMD_TIMEOUT_MS = 60_000;

/**
 * Resolve the effective workspace mode.
 *
 * Default is `"copy"` per user decision. `AGY_DEFAULT_WORKSPACE` may flip the
 * default to `"project"` (or `"copy"`). Explicit arg always wins.
 */
export function resolveWorkspace(
  explicit: unknown,
  env: Record<string, string | undefined> = process.env
): AgyWorkspace {
  if (explicit !== undefined) {
    if (explicit !== "copy" && explicit !== "project") {
      throw new AgyError(
        `Invalid workspace: ${JSON.stringify(explicit)} (expected "copy" or "project")`,
        "INVALID_ARGS",
        { workspace: explicit }
      );
    }
    return explicit;
  }
  const envVal = env.AGY_DEFAULT_WORKSPACE?.trim().toLowerCase();
  if (!envVal || envVal === "copy") return "copy";
  if (envVal === "project") return "project";
  throw new AgyError(
    `Invalid AGY_DEFAULT_WORKSPACE: ${JSON.stringify(env.AGY_DEFAULT_WORKSPACE)} (expected "copy" or "project")`,
    "INVALID_ARGS",
    { env: env.AGY_DEFAULT_WORKSPACE }
  );
}

export interface WorkspaceCopyInfo {
  taskId: string;
  taskDir: string;
  repoDir: string;
  sourceRepo: string;
}

export interface PatchInfo {
  cumulativePatch?: string;
  turnPatch?: string;
  patches: string[];
}

export function geminiTaskMcpPath(
  env: Record<string, string | undefined> = process.env
): string {
  return (
    env.GEMINI_TASK_MCP_PATH ||
    path.join(env.HOME || homedir(), ".local", "bin", "gemini-task-mcp")
  );
}

export function generateTaskId(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = randomBytes(4).toString("hex");
  return `${date}-${time}-${rand}`;
}

/**
 * Python snippet that loads gemini-task-mcp (no .py suffix) via
 * importlib.machinery.SourceFileLoader, sweeps old tasks, and calls build_copy.
 * All paths arrive via sys.argv — zero interpolation/escaping risk.
 */
export const BUILD_COPY_PY = [
  "import importlib.machinery, importlib.util, json, sys",
  "mcp_path, source_repo, task_dir, task_id, tmp_root = sys.argv[1:6]",
  "loader = importlib.machinery.SourceFileLoader('gemini_task_mcp', mcp_path)",
  "spec = importlib.util.spec_from_loader(loader.name, loader)",
  "mod = importlib.util.module_from_spec(spec)",
  "loader.exec_module(mod)",
  "if hasattr(mod, 'sweep_old_tasks'):",
  "    try: mod.sweep_old_tasks(tmp_root)",
  "    except TypeError:",
  "        try: mod.sweep_old_tasks()",
  "        except Exception: pass",
  "    except Exception: pass",
  "res = mod.build_copy(source_repo, task_dir, task_id)",
  "out = {'taskId': task_id, 'taskDir': task_dir, 'repoDir': (res if isinstance(res, str) else (res.get('repo') or res.get('repo_dir') or (task_dir + '/repo')) if isinstance(res, dict) else (task_dir + '/repo'))}",
  "print(json.dumps(out))",
].join("\n");

/**
 * Python snippet that invokes gemini-task-mcp's post_turn helper and emits
 * JSON with any produced patch paths.
 */
export const POST_TURN_PY = [
  "import importlib.machinery, importlib.util, json, os, sys",
  "mcp_path, task_dir, turn_str = sys.argv[1:4]",
  "turn = int(turn_str)",
  "loader = importlib.machinery.SourceFileLoader('gemini_task_mcp', mcp_path)",
  "spec = importlib.util.spec_from_loader(loader.name, loader)",
  "mod = importlib.util.module_from_spec(spec)",
  "loader.exec_module(mod)",
  "res = mod.post_turn(task_dir, turn)",
  "patches = []",
  "cum = None",
  "inc = None",
  "if isinstance(res, dict):",
  "    cum = res.get('changes_patch') or res.get('cumulative_patch')",
  "    inc = res.get('turn_patch') or res.get('incremental_patch')",
  "    for p in (res.get('patches') or []):",
  "        if isinstance(p, str) and p not in patches: patches.append(p)",
  "for candidate in (cum, inc):",
  "    if isinstance(candidate, str) and candidate and candidate not in patches: patches.append(candidate)",
  "for name in ('changes.patch', f'turn-{turn}.patch'):",
  "    p = os.path.join(task_dir, name)",
  "    if os.path.exists(p) and p not in patches: patches.append(p)",
  "print(json.dumps({'cumulativePatch': cum, 'turnPatch': inc, 'patches': patches}))",
].join("\n");

export function parseCopyBuildOutput(
  stdout: string,
  fallbackTaskDir: string,
  fallbackTaskId: string,
  sourceRepo: string
): WorkspaceCopyInfo {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new AgyError(
      "build_copy returned empty output",
      "WORKSPACE_COPY_FAILED"
    );
  }
  const lastLine = trimmed.split("\n").pop()!.trim();
  let parsed: any;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new AgyError(
      `build_copy returned invalid JSON: ${lastLine.slice(0, 200)}`,
      "WORKSPACE_COPY_FAILED"
    );
  }
  const repoDir =
    typeof parsed?.repoDir === "string" && parsed.repoDir.length > 0
      ? parsed.repoDir
      : path.join(fallbackTaskDir, "repo");
  return {
    taskId: typeof parsed?.taskId === "string" ? parsed.taskId : fallbackTaskId,
    taskDir: typeof parsed?.taskDir === "string" ? parsed.taskDir : fallbackTaskDir,
    repoDir,
    sourceRepo,
  };
}

export function parsePostTurnOutput(stdout: string): PatchInfo {
  const trimmed = stdout.trim();
  if (!trimmed) return { patches: [] };
  const lastLine = trimmed.split("\n").pop()!.trim();
  try {
    const parsed = JSON.parse(lastLine);
    const patches = Array.isArray(parsed?.patches)
      ? parsed.patches.filter((p: unknown): p is string => typeof p === "string" && p.length > 0)
      : [];
    const cumulativePatch =
      typeof parsed?.cumulativePatch === "string" ? parsed.cumulativePatch : undefined;
    const turnPatch =
      typeof parsed?.turnPatch === "string" ? parsed.turnPatch : undefined;
    return {
      ...(cumulativePatch ? { cumulativePatch } : {}),
      ...(turnPatch ? { turnPatch } : {}),
      patches,
    };
  } catch {
    return { patches: [] };
  }
}

async function readStreamText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  try {
    return await new Response(stream).text();
  } catch {
    return "";
  }
}

async function runPythonSnippet(
  args: string[],
  opts: { spawnFn: SpawnFn; env: Record<string, string | undefined>; timeoutMs: number }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = opts.spawnFn(["python3", "-c", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: buildChildEnv(opts.env),
  });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      resolve("timeout");
    }, opts.timeoutMs);
  });

  try {
    const runPromise = Promise.all([
      readStreamText(proc.stdout as ReadableStream<Uint8Array> | null),
      readStreamText(proc.stderr as ReadableStream<Uint8Array> | null),
      proc.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ kind: "done" as const, stdout, stderr, exitCode }));

    const outcome = await Promise.race([runPromise, timeoutPromise]);
    if (outcome === "timeout" || timedOut) {
      throw new AgyError("workspace python helper timed out", "WORKSPACE_COPY_FAILED");
    }
    return { stdout: outcome.stdout, stderr: outcome.stderr, exitCode: outcome.exitCode };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create an isolated working-tree copy via gemini-task-mcp's Python build_copy.
 */
export async function buildWorkspaceCopy(
  sourceRepo: string,
  opts: {
    spawnFn?: SpawnFn;
    env?: Record<string, string | undefined>;
    taskId?: string;
    tmpRoot?: string;
    timeoutMs?: number;
  } = {}
): Promise<WorkspaceCopyInfo> {
  const spawnFn = opts.spawnFn ?? spawn;
  const env = opts.env ?? process.env;
  const tmpRoot = opts.tmpRoot ?? DEFAULT_OPENCODE_AGY_TMP_ROOT;
  const taskId = opts.taskId ?? generateTaskId();
  const taskDir = path.join(tmpRoot, taskId);
  const mcpPath = geminiTaskMcpPath(env);

  let outcome: { stdout: string; stderr: string; exitCode: number };
  try {
    outcome = await runPythonSnippet(
      [BUILD_COPY_PY, mcpPath, sourceRepo, taskDir, taskId, tmpRoot],
      { spawnFn, env, timeoutMs: opts.timeoutMs ?? WORKSPACE_CMD_TIMEOUT_MS }
    );
  } catch (err) {
    if (err instanceof AgyError) throw err;
    throw new AgyError(
      `Failed to invoke python3 build_copy: ${err instanceof Error ? err.message : String(err)}`,
      "WORKSPACE_COPY_FAILED"
    );
  }

  if (outcome.exitCode !== 0) {
    throw new AgyError(
      `build_copy exited with code ${outcome.exitCode}: ${outcome.stderr.trim().slice(0, 300)}`,
      "WORKSPACE_COPY_FAILED",
      { exitCode: outcome.exitCode, taskDir }
    );
  }

  return parseCopyBuildOutput(outcome.stdout, taskDir, taskId, sourceRepo);
}

/**
 * Run gemini-task-mcp's post_turn helper after a code-mode run (fail-safe).
 */
export async function runPostTurn(
  copy: WorkspaceCopyInfo,
  opts: {
    spawnFn?: SpawnFn;
    env?: Record<string, string | undefined>;
    turn?: number;
    timeoutMs?: number;
  } = {}
): Promise<PatchInfo> {
  const spawnFn = opts.spawnFn ?? spawn;
  const env = opts.env ?? process.env;
  const turn = opts.turn ?? 1;
  const mcpPath = geminiTaskMcpPath(env);

  try {
    const outcome = await runPythonSnippet(
      [POST_TURN_PY, mcpPath, copy.taskDir, String(turn)],
      { spawnFn, env, timeoutMs: opts.timeoutMs ?? WORKSPACE_CMD_TIMEOUT_MS }
    );
    if (outcome.exitCode !== 0) return { patches: [] };
    return parsePostTurnOutput(outcome.stdout);
  } catch {
    return { patches: [] };
  }
}
