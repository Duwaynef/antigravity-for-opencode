import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { runAgy, AgyError, isValidConversationId, redactError, scrubSecrets } from "./agy-runner";
import { buildAgyToolResult, createAgyCommand, isCommandDef, upsertRegistryEntry } from "./agy-command";
import { setupV2Plugin } from "./agy-v2";

export interface UniversalAgyPlugin {
  id: string;
  server: Plugin;
  setup: (ctx: any) => Promise<void> | void;
}

/**
 * opencode-agy
 *
 * OpenCode plugin that exposes a single `agy` tool for delegating scoped work
 * to the Antigravity CLI in headless mode.
 *
 * Design goals:
 * - One tool (`agy`) plus one slash command (`/agy`).
 * - Small surface area: one config hook, no event or execution hooks.
 * - Failures are returned as text instead of crashing the host process.
 * - The caller is still responsible for reviewing the result.
 * - Supports `--sandbox`, `--continue`, `--conversation`, and exact model override.
 * - Slash command is provided via commands/agy.md.
 */
const v1Server: Plugin = async (ctx) => {
  return {
    tool: {
      agy: tool({
        description: "Delegate a scoped task to Antigravity (agy / Gemini) headless: bulk work, tests, research, cross-model review. Verify the result. Tiers, resume, yolo, errors: skill opencode-agy.",

        args: {
          prompt: tool.schema
            .string()
            .describe("Self-contained task for agy; specific and scoped."),

          tier: tool.schema
            .enum(["claude-sonnet-5-5-hi", "claude-sonnet-5-5-med", "claude-sonnet-5-5-lo", "claude-opus-5-5-hi", "claude-opus-5-5-med", "claude-opus-5-5-lo", "neon-4-hi", "neon-4-med", "neon-4-lo", "neon-4-xhigh", "carbon-4-hi", "carbon-4-med", "carbon-4-lo", "helium-hi", "helium-med", "helium-lo", "helium-xhigh", "hydrogen-4-hi", "hydrogen-4-med", "hydrogen-4-lo", "hydrogen-4-xhigh"])
            .optional()
            .describe("Default hydrogen-4-med. Tier table, plan limits, removed tiers: skill opencode-agy."),

          dir: tool.schema
            .string()
            .optional()
            .describe("Workspace directory (--add-dir). Must resolve inside the workspace root (AGY_WORKSPACE_ROOT)."),

          project: tool.schema
            .string()
            .optional()
            .describe("Google Cloud project (--project); ignored in workspace='copy'."),

          timeout: tool.schema
            .union([tool.schema
            .string(), tool.schema.number()])
            .optional()
            .describe("Duration ('15m', '300s') or ms integer. Default 15m; above 4h is clamped to '4h'; invalid values are rejected with INVALID_TIMEOUT."),

          yolo: tool.schema
            .boolean()
            .optional()
            .describe("Auto-approve every agy tool. Requires sandbox: true and host consent (AGY_ALLOW_YOLO=1), else YOLO_NOT_APPROVED."),

          sandbox: tool.schema
            .boolean()
            .optional()
            .describe("Restrict terminal commands only (--sandbox); file reads still work."),

          continue: tool.schema
            .boolean()
            .optional()
            .describe("Resume the latest agy conversation (--continue)."),

          disableSlashCommands: tool.schema
            .boolean()
            .optional()
            .describe("Forward --disable-slash-commands (needs agy >= 1.5.21, else SLASH_FLAG_UNSUPPORTED)."),

          conversation: tool.schema
            .string()
            .optional()
            .describe("Resume a specific agy conversation by ID (--conversation <id>)."),

          model: tool.schema
            .string()
            .optional()
            .describe("Exact model label override, e.g. 'Claude Sonnet 5.5 (High)'."),

          workspace: tool.schema
            .enum(["copy", "project"])
            .optional()
            .describe("'copy' (default) = isolated copy, code mode returns patch paths; 'project' = run in the project dir. See skill opencode-agy."),

          mode: tool.schema
            .enum(["review", "code"])
            .optional()
            .describe("'review' (read-only, cites file:line) or 'code' (returns patch paths); needs workspace='copy'."),

          agent: tool.schema
            .string()
            .optional()
            .describe("Slim agent name; default 'gemini-task-worker' for copy/review/code, 'none' disables. See skill opencode-agy."),
        },

        async execute(args, context) {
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
              signal: (context as any)?.signal,
            });

            return buildAgyToolResult(args, result);
          } catch (err: unknown) {
            // Never let agy failures crash the main opencode process.
            if (err instanceof AgyError) {
              // Only echo a conversation id we would accept back as a selector.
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
                title: `agy error (${err.code})`,
                output: body,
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
              title: "agy unexpected error",
              output: body,
              metadata: {
                error: true,
                unexpected: true,
              },
            };
          }
        },
      }),
    },
    config: async (cfg) => {
      // Shape-aware registry write (same helper as v2): object, Map and Array
      // registries keep their sibling entries; a schema-valid `agy` command is
      // preserved by identity, anything else is replaced in place.
      if (cfg.command == null || typeof cfg.command !== "object") {
        (cfg as any).command = {};
      }
      upsertRegistryEntry(cfg.command as any, "agy", createAgyCommand(), isCommandDef);
    },
  };
};

// V2 (opencode 2.x) requires `export default` to be a plain OBJECT with an id
// and a setup/effect function (a function default fails with "Expected object
// at [default]"). V1 loaders accept an object with `id` + `server` too.
const AgyPlugin: UniversalAgyPlugin = {
  id: "opencode-agy",
  server: v1Server,
  setup: setupV2Plugin,
};

// The entry module's runtime export surface MUST stay exactly { default }:
// opencode 1.19.4's legacy plugin loader walks every runtime export and
// INVOKES each distinct function export as a plugin server, pushing each
// return value into its hooks array. Any named function export whose return
// value is not a hooks object (setupV2Plugin -> undefined,
// buildAgyToolResult -> a tool result, ...) becomes a bogus hook and crashes
// the host. Programmatic consumers reach server/setup through the attached
// properties on the default export above. Type-only exports (`export type`,
// `export interface`) are erased by the bundler and are allowed. All
// helpers live in src/agy-runner.ts, src/agy-command.ts and src/agy-v2.ts
// for tests and internal use; the AGY_V2_TOOL_SCHEMA object stays in
// src/agy-v2.ts. Guarded by tests/entry-export-surface.test.ts.
export default AgyPlugin;
