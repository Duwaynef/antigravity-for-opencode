import { spawn } from "bun";
import { buildChildEnv, terminateAndWait, type SpawnFn, type Tier } from "./agy-runner";

export const GATE_TIMEOUT_MS = 180_000;

export type GateTarget =
  | {
      kind: "known";
      model: "neon" | "helium";
      level: "low" | "medium" | "high" | "xhigh";
      slug: string;
    }
  | {
      kind: "unknown";
      slug: string;
    };

const KNOWN_TIER_MAP: Partial<
  Record<Tier, { model: "neon" | "helium"; level: "low" | "medium" | "high" | "xhigh"; slug: string }>
> = {
  "neon-4-hi": { model: "neon", level: "high", slug: "gemini-4-neon-high" },
  "neon-4-med": { model: "neon", level: "medium", slug: "gemini-4-neon-medium" },
  "neon-4-lo": { model: "neon", level: "low", slug: "gemini-4-neon-low" },
  "neon-4-xhigh": { model: "neon", level: "xhigh", slug: "gemini-4-neon-xhigh" },
  "helium-hi": { model: "helium", level: "high", slug: "gemini-helium-high" },
  "helium-med": { model: "helium", level: "medium", slug: "gemini-helium-medium" },
  "helium-lo": { model: "helium", level: "low", slug: "gemini-helium-low" },
  "helium-xhigh": { model: "helium", level: "xhigh", slug: "gemini-helium-xhigh" },
};

/**
 * Map a plugin tier (or explicit model override) to the gemini-task gate
 * target. Only neon-4-* and helium-* are priced by gemini-task; all others
 * (claude-*, carbon-*, hydrogen-*, or custom model overrides) are "unknown".
 */
export function mapTierToGateTarget(
  tier: Tier | undefined,
  modelOverride?: string
): GateTarget {
  if (modelOverride !== undefined) {
    return { kind: "unknown", slug: modelOverride };
  }
  const effectiveTier: Tier = tier ?? "hydrogen-4-med";
  const mapped = KNOWN_TIER_MAP[effectiveTier];
  if (mapped) {
    return { kind: "known", ...mapped };
  }
  return { kind: "unknown", slug: effectiveTier };
}

/**
 * Parse comma-separated `AGY_GATE_UNKNOWN_ALLOW` env var into a trimmed set.
 */
export function parseUnknownAllowList(
  env: Record<string, string | undefined> = process.env
): Set<string> {
  const raw = env.AGY_GATE_UNKNOWN_ALLOW ?? "";
  const set = new Set<string>();
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

export function buildGateArgs(target: GateTarget): string[] {
  if (target.kind === "known") {
    return ["--status", "--model", target.model, "--level", target.level];
  }
  return ["--status"];
}

export function extractRefusalCategory(reason: string): string {
  const lower = (reason || "").toLowerCase();
  if (lower.includes("floor")) return "floor";
  if (lower.includes("estimate")) return "estimate";
  if (lower.includes("spare")) return "spare";
  if (lower.includes("burn")) return "burn";
  return "usage-check";
}

/**
 * Parse `gemini-task --status` output. Fail-closed: scans all non-empty lines
 * for a GO / NO-GO status line; anything other than a clean exit 0 with a `GO`
 * line (and no `NO-GO` line) is rejected.
 */
export function parseGateStatusOutput(
  stdout: string,
  exitCode: number
): { allow: boolean; reason: string; refusalCode?: string } {
  const lines = (stdout || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const noGoLine = lines.find((l) => l === "NO-GO" || l.startsWith("NO-GO "));
  const goLine = lines.find((l) => l === "GO" || l.startsWith("GO "));

  if (exitCode === 0 && goLine && !noGoLine) {
    return { allow: true, reason: goLine };
  }
  if (noGoLine) {
    const reason = noGoLine.slice("NO-GO".length).trim() || "budget gate refused";
    return { allow: false, reason, refusalCode: extractRefusalCategory(reason) };
  }
  const firstLine = lines[0];
  if (exitCode !== 0) {
    return {
      allow: false,
      reason: firstLine || `gemini-task --status exited with code ${exitCode}`,
      refusalCode: "usage-check",
    };
  }
  return {
    allow: false,
    reason: firstLine
      ? `unparseable gemini-task --status output: ${firstLine.slice(0, 160)}`
      : "empty gemini-task --status output",
    refusalCode: "usage-check",
  };
}

export interface GateDecision {
  allow: boolean;
  reason: string;
  slug: string;
  unknownAllowed?: boolean;
  refusalCode?: string;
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
 * Run the fail-closed budget gate before spawning agy.
 *
 * Known tiers (`neon-4-*`, `helium-*`) delegate to `gemini-task --status`.
 * Unknown tiers (`claude-*`, `carbon-*`, `hydrogen-*`, or custom `model`) are
 * blocked unless explicitly listed in `AGY_GATE_UNKNOWN_ALLOW`.
 */
export async function checkBudgetGate(opts: {
  tier?: Tier;
  model?: string;
  spawnFn?: SpawnFn;
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<GateDecision> {
  const env = opts.env ?? process.env;
  const target = mapTierToGateTarget(opts.tier, opts.model);

  if (opts.signal?.aborted) {
    return {
      allow: false,
      reason: "aborted before gemini-task --status",
      slug: target.slug,
      refusalCode: "usage-check",
    };
  }

  if (target.kind === "unknown") {
    const allowSet = parseUnknownAllowList(env);
    if (allowSet.has(target.slug)) {
      return {
        allow: true,
        reason: "allowed via AGY_GATE_UNKNOWN_ALLOW",
        slug: target.slug,
        unknownAllowed: true,
      };
    }
    return {
      allow: false,
      reason: `tier '${target.slug}' cannot be priced by gemini-task; blocked (add to AGY_GATE_UNKNOWN_ALLOW to permit)`,
      slug: target.slug,
      refusalCode: "usage-check",
    };
  }

  const spawnFn = opts.spawnFn ?? spawn;
  const timeoutMs = opts.timeoutMs ?? GATE_TIMEOUT_MS;
  const args = buildGateArgs(target);
  const childEnv = buildChildEnv(env);
  if (typeof env.GEMINI_TASK_STATE_DIR === "string" && env.GEMINI_TASK_STATE_DIR.length > 0) {
    childEnv.GEMINI_TASK_STATE_DIR = env.GEMINI_TASK_STATE_DIR;
  }

  let proc: any;
  try {
    proc = spawnFn(["gemini-task", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
  } catch (err) {
    return {
      allow: false,
      reason: `failed to run gemini-task --status: ${err instanceof Error ? err.message : String(err)}`,
      slug: target.slug,
      refusalCode: "usage-check",
    };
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
    }, timeoutMs);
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
    const completion = Promise.all([
      readStreamText(proc.stdout as ReadableStream<Uint8Array> | null),
      readStreamText(proc.stderr as ReadableStream<Uint8Array> | null),
      proc.exited,
    ]).then(
      ([stdout, stderr, exitCode]) => ({ kind: "exit" as const, stdout, stderr, exitCode }),
      () => ({ kind: "error" as const })
    );

    const outcome = await Promise.race([completion, stopPromise]);
    if (outcome === "abort" || aborted) {
      if (terminatePromise) await terminatePromise;
      return {
        allow: false,
        reason: "gemini-task --status aborted (fail-closed)",
        slug: target.slug,
        refusalCode: "usage-check",
      };
    }
    if (outcome === "timeout" || timedOut) {
      if (terminatePromise) await terminatePromise;
      return {
        allow: false,
        reason: "gemini-task --status timed out (fail-closed)",
        slug: target.slug,
        refusalCode: "usage-check",
      };
    }
    if (outcome.kind === "error") {
      return {
        allow: false,
        reason: "gemini-task --status failed (fail-closed)",
        slug: target.slug,
        refusalCode: "usage-check",
      };
    }
    const parsed = parseGateStatusOutput(outcome.stdout, outcome.exitCode);
    return {
      allow: parsed.allow,
      reason: parsed.reason,
      slug: target.slug,
      ...(parsed.refusalCode ? { refusalCode: parsed.refusalCode } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
  }
}
