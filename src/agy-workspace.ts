import { spawn } from "bun";
import { existsSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AgyError, buildChildEnv, terminateAndWait, type SpawnFn } from "./agy-runner";

export type AgyWorkspace = "copy" | "project";

export const DEFAULT_OPENCODE_AGY_TMP_ROOT = "/tmp/opencode-agy";
export const WORKSPACE_CMD_TIMEOUT_MS = 60_000;
const WORKSPACE_COPY_FALLBACK_HINT =
  'Pass workspace: "project" or set AGY_DEFAULT_WORKSPACE=project to run directly in the project directory.';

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
 * importlib.machinery.SourceFileLoader, redirects its task root to this
 * plugin's own tmp root, sweeps old tasks, and calls build_copy. All paths
 * and the mode arrive via sys.argv — zero interpolation/escaping risk.
 *
 * gemini-task-mcp's real signature is build_copy(repo_arg, target, mode):
 * it generates its own task_id/task_dir under (the redirected) WORK_ROOT and
 * returns {"status": "ready"|"refused", "task_dir", "copy", "repo", ...},
 * where "copy" is the isolated working tree (agy's cwd) and "repo" is the
 * SOURCE repo. A non-"ready" status (e.g. sensitive-content refusal) exits
 * non-zero so the caller fails closed.
 */
export const BUILD_COPY_PY = [
  "import importlib.machinery, importlib.util, json, sys",
  "from pathlib import Path",
  "mcp_path, source_repo, tmp_root, mode, target = sys.argv[1:6]",
  "loader = importlib.machinery.SourceFileLoader('gemini_task_mcp', mcp_path)",
  "spec = importlib.util.spec_from_loader(loader.name, loader)",
  "mod = importlib.util.module_from_spec(spec)",
  "loader.exec_module(mod)",
  "mod.WORK_ROOT = Path(tmp_root)",
  "mod.WORK_ROOT.mkdir(parents=True, exist_ok=True)",
  "try:",
  "    mod.sweep_old_tasks()",
  "except Exception:",
  "    pass",
  "res = mod.build_copy(source_repo, target, mode or 'review')",
  "if not isinstance(res, dict) or res.get('status') != 'ready':",
  "    status = res.get('status') if isinstance(res, dict) else 'unknown'",
  "    sys.stderr.write('build_copy refused: status=%s\\n' % status)",
  "    sys.exit(1)",
  "task_dir = res.get('task_dir') or ''",
  "repo_dir = res.get('copy') or ''",
  "task_id = Path(task_dir).name if task_dir else ''",
  "print(json.dumps({'taskId': task_id, 'taskDir': task_dir, 'repoDir': repo_dir}))",
].join("\n");

/**
 * Python snippet that invokes gemini-task-mcp's post_turn helper and emits
 * JSON with any produced patch paths.
 *
 * gemini-task-mcp's real signature is post_turn(copy_dir, task_dir, mode) and
 * it returns a list of human-readable lines, e.g.
 *   "patch: /path/changes.patch (N file(s) changed)"
 *   "patch: /path/turn-1.patch (M file(s) changed this turn)"
 * or a single "error: ..." line when a git step fails (no patch written). We
 * parse the "patch:" lines back into the cumulative/turn patch paths.
 */
export const POST_TURN_PY = [
  "import importlib.machinery, importlib.util, json, sys",
  "from pathlib import Path",
  "mcp_path, copy_dir, task_dir, mode = sys.argv[1:5]",
  "loader = importlib.machinery.SourceFileLoader('gemini_task_mcp', mcp_path)",
  "spec = importlib.util.spec_from_loader(loader.name, loader)",
  "mod = importlib.util.module_from_spec(spec)",
  "loader.exec_module(mod)",
  "lines = mod.post_turn(Path(copy_dir), Path(task_dir), mode or 'code')",
  "cumulative = None",
  "turn_patch = None",
  "patches = []",
  "for ln in (lines or []):",
  "    if isinstance(ln, str) and ln.startswith('patch: '):",
  "        p = ln[len('patch: '):].split(' ', 1)[0].strip()",
  "        if p and p not in patches:",
  "            patches.append(p)",
  "        name = Path(p).name",
  "        if name == 'changes.patch':",
  "            cumulative = p",
  "        elif name.startswith('turn-') and name.endswith('.patch'):",
  "            turn_patch = p",
  "print(json.dumps({'cumulativePatch': cumulative, 'turnPatch': turn_patch, 'patches': patches}))",
].join("\n");

function isStrictlyInside(child: string, parent: string): boolean {
  const normParent = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child !== parent && child.startsWith(normParent);
}

export function parseCopyBuildOutput(
  stdout: string,
  fallbackTaskDir: string,
  fallbackTaskId: string,
  sourceRepo: string,
  tmpRoot: string = DEFAULT_OPENCODE_AGY_TMP_ROOT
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgyError(
      "build_copy returned non-object JSON",
      "WORKSPACE_COPY_FAILED"
    );
  }
  const taskDir =
    typeof parsed.taskDir === "string" && parsed.taskDir.length > 0
      ? parsed.taskDir
      : fallbackTaskDir;
  const repoDir =
    typeof parsed.repoDir === "string" && parsed.repoDir.length > 0
      ? parsed.repoDir
      : path.join(taskDir, "repo");

  if (!path.isAbsolute(taskDir) || !path.isAbsolute(repoDir) || taskDir.includes("\0") || repoDir.includes("\0")) {
    throw new AgyError(
      "build_copy returned invalid non-absolute path",
      "WORKSPACE_COPY_FAILED",
      { taskDir, repoDir }
    );
  }

  let realTmpRoot: string;
  let realTaskDir: string;
  let realRepoDir: string;
  try {
    realTmpRoot = realpathSync(path.resolve(tmpRoot));
    realTaskDir = realpathSync(path.resolve(taskDir));
    realRepoDir = realpathSync(path.resolve(repoDir));
  } catch (err) {
    throw new AgyError(
      `build_copy returned path that cannot be realpath-verified: ${err instanceof Error ? err.message : String(err)}`,
      "WORKSPACE_COPY_FAILED",
      { taskDir, repoDir, tmpRoot }
    );
  }

  let realSourceRepo: string;
  try {
    realSourceRepo = realpathSync(path.resolve(sourceRepo));
  } catch {
    realSourceRepo = path.resolve(sourceRepo);
  }

  if (!isStrictlyInside(realTaskDir, realTmpRoot)) {
    throw new AgyError(
      `build_copy taskDir (${realTaskDir}) is not strictly inside tmp root (${realTmpRoot})`,
      "WORKSPACE_COPY_FAILED",
      { taskDir: realTaskDir, tmpRoot: realTmpRoot }
    );
  }
  if (!isStrictlyInside(realRepoDir, realTmpRoot)) {
    throw new AgyError(
      `build_copy repoDir (${realRepoDir}) is not strictly inside tmp root (${realTmpRoot})`,
      "WORKSPACE_COPY_FAILED",
      { repoDir: realRepoDir, tmpRoot: realTmpRoot }
    );
  }
  if (realTaskDir === realSourceRepo || isStrictlyInside(realTaskDir, realSourceRepo)) {
    throw new AgyError(
      `build_copy taskDir (${realTaskDir}) must not be equal to or inside source repo (${realSourceRepo})`,
      "WORKSPACE_COPY_FAILED",
      { taskDir: realTaskDir, sourceRepo: realSourceRepo }
    );
  }
  if (realRepoDir === realSourceRepo || isStrictlyInside(realRepoDir, realSourceRepo)) {
    throw new AgyError(
      `build_copy repoDir (${realRepoDir}) must not be equal to or inside source repo (${realSourceRepo})`,
      "WORKSPACE_COPY_FAILED",
      { repoDir: realRepoDir, sourceRepo: realSourceRepo }
    );
  }

  return {
    taskId: typeof parsed.taskId === "string" && parsed.taskId.length > 0 ? parsed.taskId : fallbackTaskId,
    taskDir: realTaskDir,
    repoDir: realRepoDir,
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
  opts: {
    spawnFn: SpawnFn;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (opts.signal?.aborted) {
    throw new AgyError(
      `aborted before workspace python helper. ${WORKSPACE_COPY_FALLBACK_HINT}`,
      "WORKSPACE_COPY_FAILED"
    );
  }

  let proc: any;
  try {
    proc = opts.spawnFn(["python3", "-c", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: buildChildEnv(opts.env),
    });
  } catch (err) {
    throw new AgyError(
      `Failed to invoke python3: ${err instanceof Error ? err.message : String(err)}. ${WORKSPACE_COPY_FALLBACK_HINT}`,
      "WORKSPACE_COPY_FAILED"
    );
  }

  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  let terminatePromise: Promise<void> | undefined;

  const stopPromise = new Promise<"timeout" | "abort">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      terminatePromise = terminateAndWait(proc);
      resolve("timeout");
    }, opts.timeoutMs);
    if (opts.signal) {
      if (opts.signal.aborted) {
        aborted = true;
        terminatePromise = terminateAndWait(proc);
        resolve("abort");
      } else {
        abortHandler = () => {
          aborted = true;
          terminatePromise = terminateAndWait(proc);
          resolve("abort");
        };
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }
    }
  });

  try {
    const runPromise = Promise.all([
      readStreamText(proc.stdout as ReadableStream<Uint8Array> | null),
      readStreamText(proc.stderr as ReadableStream<Uint8Array> | null),
      proc.exited,
    ]).then(
      ([stdout, stderr, exitCode]) => ({ kind: "done" as const, stdout, stderr, exitCode }),
      (err) => ({ kind: "error" as const, err })
    );

    const outcome = await Promise.race([runPromise, stopPromise]);
    if (outcome === "abort" || aborted) {
      if (terminatePromise) await terminatePromise;
      throw new AgyError("workspace python helper aborted", "WORKSPACE_COPY_FAILED");
    }
    if (outcome === "timeout" || timedOut) {
      if (terminatePromise) await terminatePromise;
      throw new AgyError("workspace python helper timed out", "WORKSPACE_COPY_FAILED");
    }
    if (outcome.kind === "error") {
      throw new AgyError(
        `workspace python helper failed: ${outcome.err instanceof Error ? outcome.err.message : String(outcome.err)}. ${WORKSPACE_COPY_FALLBACK_HINT}`,
        "WORKSPACE_COPY_FAILED"
      );
    }
    return { stdout: outcome.stdout, stderr: outcome.stderr, exitCode: outcome.exitCode };
  } finally {
    if (timer) clearTimeout(timer);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
  }
}

/**
 * Git toplevel of `dir` via `git -C <dir> rev-parse --show-toplevel` (argv,
 * no shell). Returns the realpath'd toplevel, or undefined when `dir` is not
 * inside a git work tree (or git is unavailable).
 */
export function resolveGitToplevel(dir: string): string | undefined {
  try {
    const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.status !== 0) return undefined;
    const top = String(r.stdout ?? "").trim();
    if (!top || !path.isAbsolute(top)) return undefined;
    return realpathSync(top);
  } catch {
    return undefined;
  }
}

function listDirNames(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}

/** Remove only EMPTY dirs that appeared under tmpRoot during a failed build. */
function removeNewEmptyDirs(tmpRoot: string, before: Set<string>): void {
  for (const name of listDirNames(tmpRoot)) {
    if (before.has(name)) continue;
    try {
      rmdirSync(path.join(tmpRoot, name)); // fails unless empty
    } catch {
      /* not empty / not a dir: leave it */
    }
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
    mode?: string;
    target?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<WorkspaceCopyInfo> {
  const spawnFn = opts.spawnFn ?? spawn;
  const env = opts.env ?? process.env;
  const tmpRoot = opts.tmpRoot ?? DEFAULT_OPENCODE_AGY_TMP_ROOT;
  const taskId = opts.taskId ?? generateTaskId();
  const taskDir = path.join(tmpRoot, taskId);
  const mcpPath = geminiTaskMcpPath(env);
  const target = opts.target ?? "";

  if (target && (path.isAbsolute(target) || target === ".." || target.startsWith(".." + path.sep) || target.includes("\0"))) {
    throw new AgyError(
      `Invalid copy target (must be a relative path inside repo root): ${target}`,
      "INVALID_ARGS",
      { target }
    );
  }

  if (opts.spawnFn === undefined && !existsSync(mcpPath)) {
    throw new AgyError(
      `gemini-task-mcp not found at ${mcpPath}. ${WORKSPACE_COPY_FALLBACK_HINT}`,
      "WORKSPACE_COPY_FAILED",
      { mcpPath }
    );
  }

  let outcome: { stdout: string; stderr: string; exitCode: number };
  const dirsBefore = listDirNames(tmpRoot);
  try {
    // gemini-task-mcp generates its own task_id/task_dir under the redirected
    // WORK_ROOT (tmpRoot); the locally computed taskDir/taskId are only
    // fallbacks for parseCopyBuildOutput.
    outcome = await runPythonSnippet(
      [BUILD_COPY_PY, mcpPath, sourceRepo, tmpRoot, opts.mode ?? "review", target],
      { spawnFn, env, timeoutMs: opts.timeoutMs ?? WORKSPACE_CMD_TIMEOUT_MS, signal: opts.signal }
    );
  } catch (err) {
    removeNewEmptyDirs(tmpRoot, dirsBefore);
    if (err instanceof AgyError) throw err;
    throw new AgyError(
      `Failed to invoke python3 build_copy: ${err instanceof Error ? err.message : String(err)}. ${WORKSPACE_COPY_FALLBACK_HINT}`,
      "WORKSPACE_COPY_FAILED"
    );
  }

  if (outcome.exitCode !== 0) {
    removeNewEmptyDirs(tmpRoot, dirsBefore);
    throw new AgyError(
      `build_copy exited with code ${outcome.exitCode}: ${outcome.stderr.trim().slice(0, 300)}. ${WORKSPACE_COPY_FALLBACK_HINT}`,
      "WORKSPACE_COPY_FAILED",
      { exitCode: outcome.exitCode, taskDir }
    );
  }

  return parseCopyBuildOutput(outcome.stdout, taskDir, taskId, sourceRepo, tmpRoot);
}

/**
 * Run gemini-task-mcp's post_turn helper after a code-mode run (fail-safe).
 */
export async function runPostTurn(
  copy: WorkspaceCopyInfo,
  opts: {
    spawnFn?: SpawnFn;
    env?: Record<string, string | undefined>;
    mode?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<PatchInfo> {
  const spawnFn = opts.spawnFn ?? spawn;
  const env = opts.env ?? process.env;
  const mcpPath = geminiTaskMcpPath(env);

  try {
    // post_turn(copy_dir, task_dir, mode): copy_dir is the isolated working
    // tree (repoDir), task_dir holds meta.json + the patch files. Fail-safe:
    // any non-zero exit or error degrades to no patches.
    const outcome = await runPythonSnippet(
      [POST_TURN_PY, mcpPath, copy.repoDir, copy.taskDir, opts.mode ?? "code"],
      { spawnFn, env, timeoutMs: opts.timeoutMs ?? WORKSPACE_CMD_TIMEOUT_MS, signal: opts.signal }
    );
    if (outcome.exitCode !== 0) return { patches: [] };
    return parsePostTurnOutput(outcome.stdout);
  } catch {
    return { patches: [] };
  }
}
