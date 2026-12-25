import { runAgy, AgyError, isValidConversationId, redactError, scrubSecrets, type AgyResult } from "./agy-runner";
import { createAgyCommand, upsertRegistryEntry } from "./agy-command";
import agySkillMarkdown from "../skills/opencode-agy/SKILL.md";

/**
 * Native JSON Schema for OpenCode 2.x tool registration.
 * Has zero dependency on @opencode-ai/plugin or Zod.
 */
export const AGY_V2_TOOL_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Self-contained task for agy; specific and scoped.",
    },
    tier: {
      type: "string",
      enum: [
        "claude-sonnet-5-5-hi",
        "claude-sonnet-5-5-med",
        "claude-sonnet-5-5-lo",
        "claude-opus-5-5-hi",
        "claude-opus-5-5-med",
        "claude-opus-5-5-lo",
        "neon-4-hi",
        "neon-4-med",
        "neon-4-lo",
        "neon-4-xhigh",
        "carbon-4-hi",
        "carbon-4-med",
        "carbon-4-lo",
        "helium-hi",
        "helium-med",
        "helium-lo",
        "helium-xhigh",
        "hydrogen-4-hi",
        "hydrogen-4-med",
        "hydrogen-4-lo",
        "hydrogen-4-xhigh",
      ],
      description: "Default hydrogen-4-med. Tier table, plan limits, removed tiers: skill opencode-agy.",
    },
    dir: {
      type: "string",
      description: "Workspace directory (--add-dir). Must resolve inside the workspace root (AGY_WORKSPACE_ROOT).",
    },
    project: {
      type: "string",
      description: "Google Cloud project (--project); ignored in workspace='copy'.",
    },
    timeout: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "Duration ('15m', '300s') or ms integer. Default 15m; above 4h is clamped to '4h'; invalid values are rejected with INVALID_TIMEOUT.",
    },
    yolo: {
      type: "boolean",
      description: "Auto-approve every agy tool. Requires sandbox: true and host consent (AGY_ALLOW_YOLO=1), else YOLO_NOT_APPROVED.",
    },
    sandbox: {
      type: "boolean",
      description: "Restrict terminal commands only (--sandbox); file reads still work.",
    },
    continue: {
      type: "boolean",
      description: "Resume the latest agy conversation (--continue).",
    },
    disableSlashCommands: {
      type: "boolean",
      description: "Forward --disable-slash-commands (needs agy >= 1.5.21, else SLASH_FLAG_UNSUPPORTED).",
    },
    conversation: {
      type: "string",
      description: "Resume a specific agy conversation by ID (--conversation <id>).",
    },
    model: {
      type: "string",
      description: "Exact model label override, e.g. 'Claude Sonnet 5.5 (High)'.",
    },
    workspace: {
      type: "string",
      enum: ["copy", "project"],
      description: "'copy' (default) = isolated copy, code mode returns patch paths; 'project' = run in the project dir. See skill opencode-agy.",
    },
    mode: {
      type: "string",
      enum: ["review", "code"],
      description: "'review' (read-only, cites file:line) or 'code' (returns patch paths); needs workspace='copy'.",
    },
    agent: {
      type: "string",
      description: "Slim agent name; default 'gemini-task-worker' for copy/review/code, 'none' disables. See skill opencode-agy.",
    },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;

export interface AgyV2ToolResult {
  content: string;
  metadata?: Record<string, any>;
}

export function buildAgyV2ToolResult(
  result: AgyResult | undefined,
  args: Record<string, any> = {}
): AgyV2ToolResult {
  if (!result) {
    return {
      content: [
        "AGY_UNDEFINED_RESULT",
        "agy runner returned an undefined result. This usually means the tool was invoked by an incompatible OpenCode version.",
        "Please report this issue.",
      ].join("\n"),
      metadata: { error: true, unexpected: true, code: "UNDEFINED_RESULT" },
    };
  }

  const header = [
    `## agy result`,
    `tier: ${args.tier ?? "hydrogen-4-med"}`,
    `duration: ${result.durationMs}ms`,
    `exit: ${result.exitCode}`,
    result.workspace ? `workspace: ${result.workspace}` : "",
    result.mode ? `mode: ${result.mode}` : "",
    result.agent ? `agent: ${result.agent}` : "",
    result.taskDir ? `taskDir: ${result.taskDir}` : "",
    result.patches && result.patches.length > 0 ? `patches: ${result.patches.join(", ")}` : "",
    args.sandbox ? `sandbox: true` : "",
    (args.continue || args.conversation) ? `resumed: true` : "",
    (args.yolo && args.sandbox)
      ? "WARNING: yolo (--dangerously-skip-permissions) + sandbox both enabled. agy will auto-approve every tool inside a restricted terminal."
      : "",
    ``,
  ].filter(Boolean).join("\n");

  const content = header ? header + "\n" + result.stdout : result.stdout;

  return {
    content,
    metadata: {
      tier: args.tier ?? "hydrogen-4-med",
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      tool: "agy",
      sandbox: !!args.sandbox,
      yolo: !!args.yolo,
      resumed: !!(args.continue || args.conversation),
      ...(result.workspace ? { workspace: result.workspace } : {}),
      ...(result.mode ? { mode: result.mode } : {}),
      ...(result.agent ? { agent: result.agent } : {}),
      ...(result.taskDir ? { taskDir: result.taskDir } : {}),
      ...(result.patches ? { patches: result.patches } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.conversationId ? { conversationId: result.conversationId } : {}),
    },
  };
}

function formatV2Error(err: unknown): AgyV2ToolResult {
  if (err instanceof AgyError) {
    // Only echo a conversation id we would accept back as a selector; a value
    // the log parser invented must never become model guidance.
    const convId = isValidConversationId(err.details?.conversationId)
      ? err.details.conversationId
      : undefined;
    const resumeHint = convId
      ? `\nTo resume this exact conversation: pass conversation: "${convId}" (or --continue) together with a higher timeout (see details.suggestedNextTimeout) if available.`
      : "";

    const body = [
      `AGY_ERROR [${err.code}]`,
      redactError(err),
      err.details ? scrubSecrets(JSON.stringify(err.details, null, 2)) : "",
      "",
      "agy sub-agent failed. Decide whether to retry with higher timeout (see details.suggestedNextTimeout or durationMs), change tier, use --continue/--conversation, enable --sandbox (or not for merges), or handle manually.",
      resumeHint,
    ].join("\n");

    return {
      content: body,
      metadata: {
        error: true,
        code: err.code,
        details: err.details,
        ...(convId ? { conversationId: convId } : {}),
      },
    };
  }

  const body = [
    `AGY_UNEXPECTED_ERROR`,
    redactError(err),
    "",
    "Bug in opencode-agy plugin or environment. Please report.",
  ].join("\n");

  return {
    content: body,
    metadata: {
      error: true,
      unexpected: true,
    },
  };
}

/** v2 registration never overwrites: any defined existing value counts as taken. */
const defined = (value: unknown): boolean => value !== undefined;

const SKILL_ID = "opencode-agy";
const SKILL_NAME = "opencode-agy";
const SKILL_PATH = "/builtin/opencode-agy/SKILL.md";

/**
 * Split the embedded SKILL.md into its frontmatter `description` and the bare
 * body. Host builtins take `content` without frontmatter and the renderer
 * inserts it verbatim, so the YAML must never reach the prompt.
 */
function parseSkillMarkdown(markdown: string): { description: string; body: string } {
  const lines = markdown.split("\n");
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || close === -1) {
    throw new Error("SKILL.md must open and close a '---' frontmatter block");
  }
  const field = (key: string): string => {
    const line = lines.slice(1, close).find((l) => l.startsWith(`${key}:`));
    const value = line?.slice(key.length + 1).trim();
    if (!value) throw new Error(`SKILL.md frontmatter must set a non-empty '${key}'`);
    return value;
  };
  if (field("name") !== SKILL_NAME) throw new Error(`SKILL.md name must be '${SKILL_NAME}'`);
  const body = lines.slice(close + 1).join("\n").trim();
  if (!body) throw new Error("SKILL.md body must not be empty");
  return { description: field("description"), body };
}

/**
 * Upsert the opencode-agy skill (OpenCode 2.x). Never throws: a skill problem
 * must not fail plugin setup or block tool and command registration.
 */
async function registerAgySkill(ctx: any): Promise<void> {
  if (!ctx || typeof ctx !== "object") return;
  if (typeof ctx.skill?.transform !== "function") return;
  try {
    const { description: SKILL_DESCRIPTION, body: SKILL_CONTENT } = parseSkillMarkdown(agySkillMarkdown);
    await ctx.skill.transform((editor: any) => {
      // add overwrites silently, so check first; skip the write when nothing changed.
      const existing = typeof editor.get === "function" ? editor.get(SKILL_ID) : undefined;
      if (!existing) {
        editor.add({ id: SKILL_ID, name: SKILL_NAME, description: SKILL_DESCRIPTION, path: SKILL_PATH, content: SKILL_CONTENT });
      } else if (
        existing.content !== SKILL_CONTENT ||
        existing.description !== SKILL_DESCRIPTION ||
        existing.name !== SKILL_NAME ||
        existing.path !== SKILL_PATH
      ) {
        editor.update(SKILL_ID, (s: any) => {
          s.name = SKILL_NAME;
          s.description = SKILL_DESCRIPTION;
          s.path = SKILL_PATH;
          s.content = SKILL_CONTENT;
        });
      }
    });
  } catch (err: unknown) {
    // Logged, not rethrown: a skill problem must never fail plugin setup.
    console.warn("[opencode-agy] skill registration skipped:", err instanceof Error ? err.message : String(err));
  }
}

export async function setupV2Plugin(ctx: any): Promise<void> {
  if (!ctx || typeof ctx !== "object") return;

  if (typeof ctx.tool?.transform === "function") {
    await ctx.tool.transform((editor: any) => {
      upsertRegistryEntry(editor, "agy", {
        name: "agy",
        description: "Delegate a scoped task to Antigravity (agy / Gemini) headless: bulk work, tests, research, cross-model review. Verify the result. Tiers, resume, yolo, errors: skill opencode-agy.",
        schema: AGY_V2_TOOL_SCHEMA,
        input: AGY_V2_TOOL_SCHEMA,
        parameters: AGY_V2_TOOL_SCHEMA,
        execute: async (args: any, context?: any) => {
          try {
            const result = await runAgy({
              prompt: args.prompt,
              tier: args.tier,
              dir: args.dir,
              project: args.project,
              timeout: args.timeout,
              yolo: args.yolo,
              sandbox: args.sandbox,
              continue: args.continue,
              disableSlashCommands: args.disableSlashCommands,
              conversation: args.conversation,
              model: args.model,
              workspace: args.workspace,
              mode: args.mode,
              agent: args.agent,
              signal: context?.signal,
            });
            return buildAgyV2ToolResult(result, args);
          } catch (err: unknown) {
            return formatV2Error(err);
          }
        },
      }, defined);
    });
  }

  if (typeof ctx.command?.transform === "function") {
    await ctx.command.transform((editor: any) => {
      const cmd = createAgyCommand();
      upsertRegistryEntry(editor, "agy", {
        name: "agy",
        description: cmd.description,
        template: cmd.template,
      }, defined);
    });
  }

  await registerAgySkill(ctx);
}
