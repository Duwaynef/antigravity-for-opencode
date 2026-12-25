import { spawn } from "bun";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { buildChildEnv, isValidConversationId, type SpawnFn } from "./agy-runner";

export interface UsagePct {
  weekly: string;
  fiveHour: string;
}

export const UNKNOWN_USAGE_PCT: UsagePct = { weekly: "?", fiveHour: "?" };

const USAGE_PROBE_TIMEOUT_MS = 5_000;

function formatPct(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return `${value}%`;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "?") return "?";
    return trimmed.endsWith("%") ? trimmed : `${trimmed}%`;
  }
  return "?";
}

function pickNumber(obj: any, keys: string[]): number | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function extractBucketPct(bucket: any): string {
  if (typeof bucket === "number" && Number.isFinite(bucket)) return `${bucket}%`;
  if (typeof bucket === "string") return formatPct(bucket);
  if (!bucket || typeof bucket !== "object") return "?";
  const used = pickNumber(bucket, ["used_pct", "usedPct", "used_percent", "usedPercent", "percent", "pct"]);
  if (used !== undefined) return `${used}%`;
  const remaining = pickNumber(bucket, ["remaining_pct", "remainingPct", "remaining_percent", "remainingPercent"]);
  if (remaining !== undefined) return `${Math.max(0, 100 - remaining)}%`;
  const frac = pickNumber(bucket, ["utilization", "fraction"]);
  if (frac !== undefined) return `${Math.round(frac * 1000) / 10}%`;
  return "?";
}

/**
 * Minimal fail-closed parser for `agy usage --json`. Returns `"?"` for any
 * bucket that cannot be read cleanly.
 */
export function parseAgyUsageBuckets(raw: string): UsagePct {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ...UNKNOWN_USAGE_PCT };
  let data: any;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { ...UNKNOWN_USAGE_PCT };
  }
  if (!data || typeof data !== "object") return { ...UNKNOWN_USAGE_PCT };

  let weekly = extractBucketPct(data.weekly ?? data["7d"] ?? data.seven_day ?? data.week);
  let fiveHour = extractBucketPct(data["5h"] ?? data.five_hour ?? data.fiveHour ?? data.window_5h);

  const buckets = data.buckets ?? data.windows ?? data.quotas;
  if (buckets && typeof buckets === "object") {
    const entries: any[] = Array.isArray(buckets) ? buckets : Object.values(buckets);
    if (!Array.isArray(buckets)) {
      if (weekly === "?") weekly = extractBucketPct(buckets.weekly ?? buckets["7d"] ?? buckets.seven_day);
      if (fiveHour === "?") fiveHour = extractBucketPct(buckets["5h"] ?? buckets.five_hour ?? buckets.fiveHour);
    }
    for (const b of entries) {
      if (!b || typeof b !== "object") continue;
      const label = String(b.name ?? b.window ?? b.id ?? b.bucket ?? "").toLowerCase();
      if (weekly === "?" && (label.includes("week") || label.includes("7d"))) {
        weekly = extractBucketPct(b);
      }
      if (fiveHour === "?" && (label.includes("5h") || label.includes("five"))) {
        fiveHour = extractBucketPct(b);
      }
    }
  }

  return { weekly, fiveHour };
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
  const model = entry.model || "unknown";
  const result = entry.result || "error";
  const tokens =
    entry.tokens == null || entry.tokens === ""
      ? "none"
      : typeof entry.tokens === "string"
        ? entry.tokens
        : JSON.stringify(entry.tokens);
  const wb = formatPctField(entry.weeklyBefore);
  const wa = formatPctField(entry.weeklyAfter);
  const hb = formatPctField(entry.fiveHourBefore);
  const ha = formatPctField(entry.fiveHourAfter);
  const agent = entry.agent && entry.agent.trim() ? entry.agent.trim() : "none";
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
  env: Record<string, string | undefined> = process.env
): Promise<UsagePct> {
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

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      resolve("timeout");
    }, USAGE_PROBE_TIMEOUT_MS);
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
    const outcome = await Promise.race([completion, timeoutPromise]);
    if (outcome === "timeout" || outcome.kind === "error" || outcome.exitCode !== 0) {
      return { ...UNKNOWN_USAGE_PCT };
    }
    return parseAgyUsageBuckets(outcome.stdout);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
