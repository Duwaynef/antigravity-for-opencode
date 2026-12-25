import { spawn } from "bun";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { buildChildEnv, isValidConversationId, terminateAndWait, type SpawnFn } from "./agy-runner";

export interface UsagePct {
  weekly: string;
  fiveHour: string;
}

export const UNKNOWN_USAGE_PCT: UsagePct = { weekly: "?", fiveHour: "?" };

export const USAGE_PROBE_TIMEOUT_MS = 5_000;

function formatRemainingFraction(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  if (value < 0 || value > 1) return "?";
  return `${Math.round(value * 1000) / 10}%`;
}

function groupMatchesModel(group: any, modelSlug: string): boolean {
  const needle = modelSlug.toLowerCase();
  const candidates: string[] = [];
  for (const key of ["models", "model_ids", "modelIds", "display_names", "displayNames"]) {
    if (Array.isArray(group?.[key])) {
      for (const item of group[key]) {
        if (typeof item === "string") candidates.push(item.toLowerCase());
      }
    }
  }
  for (const c of candidates) {
    if (c === needle || c.includes(needle) || needle.includes(c)) return true;
  }
  const groupName = String(group?.name ?? group?.label ?? group?.id ?? group?.group ?? "").toLowerCase();
  if (!groupName) return false;
  if (needle.includes(groupName) || groupName.includes(needle)) return true;
  for (const family of ["neon", "helium", "hydrogen", "carbon", "claude", "opus", "sonnet", "gemini"]) {
    if (needle.includes(family) && groupName.includes(family)) return true;
  }
  return false;
}

function parseGroupBuckets(group: any): UsagePct {
  const buckets = group?.buckets;
  if (!Array.isArray(buckets)) return { ...UNKNOWN_USAGE_PCT };
  let weekly = "?";
  let fiveHour = "?";
  for (const b of buckets) {
    if (!b || typeof b !== "object") continue;
    const label = String(b.name ?? b.label ?? b.window ?? b.id ?? b.bucket ?? b.period ?? b.type ?? "").toLowerCase();
    const frac = b.remaining_fraction;
    const pct = formatRemainingFraction(frac);
    if (pct === "?") continue;
    if (weekly === "?" && (label.includes("week") || label.includes("7d"))) {
      weekly = pct;
    } else if (
      fiveHour === "?" &&
      (label.includes("5h") || label.includes("five") || label.includes("5-h") || label.includes("5_h") || label.includes("5 h"))
    ) {
      fiveHour = pct;
    }
  }
  return { weekly, fiveHour };
}

/**
 * Minimal fail-closed parser for `agy usage --json`.
 *
 * Real shape: `command.data.groups[].buckets[]` with `remaining_fraction`
 * (0..1) per bucket. Reports remaining % = `remaining_fraction * 100` for the
 * weekly and 5h buckets of the model's group (matching gemini-task).
 * Returns `"?"` for any bucket that cannot be read cleanly.
 */
export function parseAgyUsageBuckets(raw: string, modelSlug?: string): UsagePct {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ...UNKNOWN_USAGE_PCT };
  let data: any;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { ...UNKNOWN_USAGE_PCT };
  }
  if (!data || typeof data !== "object") return { ...UNKNOWN_USAGE_PCT };

  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    return { ...UNKNOWN_USAGE_PCT };
  }

  if (modelSlug) {
    const matched = groups.find((g: any) => g && typeof g === "object" && groupMatchesModel(g, modelSlug));
    if (matched) {
      return parseGroupBuckets(matched);
    }
  }

  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const parsed = parseGroupBuckets(g);
    if (parsed.weekly !== "?" || parsed.fiveHour !== "?") return parsed;
  }

  return { ...UNKNOWN_USAGE_PCT };
}

export function usageLogPath(
  env: Record<string, string | undefined> = process.env
): string {
  const stateDir =
    env.GEMINI_TASK_STATE_DIR ||
    path.join(env.HOME || homedir(), ".local", "state", "gemini-task");
  return path.join(stateDir, "usage.log");
}

export interface UsageLogEntry {
  timestamp?: Date;
  model: string;
  result: string;
  tokens?: Record<string, unknown> | string | null;
  weeklyBefore?: string;
  weeklyAfter?: string;
  fiveHourBefore?: string;
  fiveHourAfter?: string;
  agent?: string | null;
}

function formatPctField(value: string | undefined): string {
  if (!value || value === "?") return "?";
  const trimmed = value.trim();
  if (!trimmed || trimmed === "?") return "?";
  return trimmed.endsWith("%") ? trimmed : `${trimmed}%`;
}

function sanitizeLogField(value: string): string {
  return value.replace(/[\s\r\n]+/g, "_");
}

/**
 * Format a single usage.log line matching gemini-task's exact format:
 * `<iso-seconds> model=<slug> result=<ok|error|refused:*> tokens=<json|none> weekly_before=..% weekly_after=..% 5h_before=..% 5h_after=..% agent=<name|none>`
 *
 * The timestamp is rendered the way gemini-task's writer renders it
 * (`datetime.now(timezone.utc).isoformat(timespec="seconds")` →
 * `YYYY-MM-DDTHH:MM:SS+00:00`), so lines are byte-compatible with the rows
 * in ~/.local/state/gemini-task/usage.log.
 */
export function formatUsageLogLine(entry: UsageLogEntry): string {
  const iso = (entry.timestamp ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  const model = sanitizeLogField(entry.model || "unknown");
  const result = sanitizeLogField(entry.result || "error");
  const tokens =
    entry.tokens == null || entry.tokens === ""
      ? "none"
      : typeof entry.tokens === "string"
        ? sanitizeLogField(entry.tokens)
        : sanitizeLogField(JSON.stringify(entry.tokens));
  const wb = sanitizeLogField(formatPctField(entry.weeklyBefore));
  const wa = sanitizeLogField(formatPctField(entry.weeklyAfter));
  const hb = sanitizeLogField(formatPctField(entry.fiveHourBefore));
  const ha = sanitizeLogField(formatPctField(entry.fiveHourAfter));
  const agent = entry.agent && entry.agent.trim() ? sanitizeLogField(entry.agent.trim()) : "none";
  return `${iso} model=${model} result=${result} tokens=${tokens} weekly_before=${wb} weekly_after=${wa} 5h_before=${hb} 5h_after=${ha} agent=${agent}`;
}

/**
 * Best-effort append to `~/.local/state/gemini-task/usage.log`
 * (or `$GEMINI_TASK_STATE_DIR/usage.log`). Never throws.
 */
export async function appendUsageLog(
  entry: UsageLogEntry,
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  try {
    const filePath = usageLogPath(env);
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, formatUsageLogLine(entry) + "\n", "utf8");
  } catch {
    // Best-effort logging must never break tool execution.
  }
}

export interface ParsedJsonEnvelope {
  response: string;
  usage: Record<string, unknown> | null;
  conversationId?: string;
  wasJson: boolean;
}

/**
 * Parse agy's `--output-format json` envelope, falling back to raw stdout
 * when output is not a JSON response object.
 */
export function parseAgyJsonOutput(stdout: string): ParsedJsonEnvelope {
  const trimmed = (stdout || "").trim();
  if (!trimmed.startsWith("{")) {
    return { response: stdout, usage: null, wasJson: false };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { response: stdout, usage: null, wasJson: false };
    }
    const rawResponse =
      typeof parsed.response === "string"
        ? parsed.response
        : typeof parsed.result === "string"
          ? parsed.result
          : undefined;
    if (rawResponse === undefined) {
      return { response: stdout, usage: null, wasJson: false };
    }
    const usage =
      parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
        ? (parsed.usage as Record<string, unknown>)
        : null;
    const rawConv = parsed.conversationId ?? parsed.conversation_id;
    const conversationId = isValidConversationId(rawConv) ? rawConv : undefined;
    return {
      response: rawResponse,
      usage,
      ...(conversationId ? { conversationId } : {}),
      wasJson: true,
    };
  } catch {
    return { response: stdout, usage: null, wasJson: false };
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

/**
 * Best-effort `agy usage --json` read; fails closed to `{ weekly: "?", fiveHour: "?" }`.
 */
export async function readUsagePct(
  spawnFn: SpawnFn = spawn,
  cwd?: string,
  env: Record<string, string | undefined> = process.env,
  opts: { signal?: AbortSignal; timeoutMs?: number; modelSlug?: string } = {}
): Promise<UsagePct> {
  if (opts.signal?.aborted) {
    return { ...UNKNOWN_USAGE_PCT };
  }

  let proc: any;
  try {
    proc = spawnFn(["agy", "usage", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: buildChildEnv(env),
      ...(cwd ? { cwd } : {}),
    });
  } catch {
    return { ...UNKNOWN_USAGE_PCT };
  }

  const timeoutMs = opts.timeoutMs ?? USAGE_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  let terminatePromise: Promise<void> | undefined;

  const stopPromise = new Promise<"timeout" | "abort">((resolve) => {
    timer = setTimeout(() => {
      terminatePromise = terminateAndWait(proc);
      resolve("timeout");
    }, timeoutMs);
    if (opts.signal) {
      if (opts.signal.aborted) {
        terminatePromise = terminateAndWait(proc);
        resolve("abort");
      } else {
        abortHandler = () => {
          terminatePromise = terminateAndWait(proc);
          resolve("abort");
        };
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }
    }
  });

  try {
    const completion = Promise.all([
      readStreamText(proc.stdout as ReadableStream<Uint8Array> | null),
      readStreamText(proc.stderr as ReadableStream<Uint8Array> | null),
      proc.exited,
    ]).then(
      ([stdout, _stderr, exitCode]) => ({ kind: "exit" as const, stdout, exitCode }),
      () => ({ kind: "error" as const })
    );
    const outcome = await Promise.race([completion, stopPromise]);
    if (outcome === "timeout" || outcome === "abort") {
      if (terminatePromise) await terminatePromise;
      return { ...UNKNOWN_USAGE_PCT };
    }
    if (outcome.kind === "error" || outcome.exitCode !== 0) {
      return { ...UNKNOWN_USAGE_PCT };
    }
    return parseAgyUsageBuckets(outcome.stdout, opts.modelSlug);
  } finally {
    if (timer) clearTimeout(timer);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
  }
}
