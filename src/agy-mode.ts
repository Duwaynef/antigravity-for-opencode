import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AgyError } from "./agy-runner";

export type AgyMode = "review" | "code";

export const MAX_ANSWER_CHARS = 12_000;

/**
 * Validate `mode` against the resolved workspace. `mode` is only valid in
 * `workspace: "copy"` so exploration-cap / patch semantics always apply to an
 * isolated copy.
 */
export function resolveMode(
  mode: unknown,
  workspace: "copy" | "project"
): AgyMode | undefined {
  if (mode === undefined) return undefined;
  if (mode !== "review" && mode !== "code") {
    throw new AgyError(
      `Invalid mode: ${JSON.stringify(mode)} (expected "review" or "code")`,
      "INVALID_ARGS",
      { mode }
    );
  }
  if (workspace !== "copy") {
    throw new AgyError(
      `mode="${mode}" requires workspace="copy"`,
      "INVALID_ARGS",
      { mode, workspace }
    );
  }
  return mode;
}

/**
 * Static port of gemini-task-mcp's mode_rules exploration-cap instructions.
 * Byte-identical to the installed gemini-task-mcp `mode_rules("review"|"code")`
 * output (same concatenation structure; verified by direct string comparison).
 */
export function modeRules(mode: AgyMode): string {
  const cap =
    "Read only the files and line ranges named in the task, plus at " +
    "most 3 other directly related files. Do not survey the repo. " +
    "If you need more, stop and say what you need.";
  if (mode === "code") {
    return (
      "Work inside this throwaway copy only: make the requested " +
      "changes by editing files in this directory. " +
      cap +
      " " +
      "Do not run " +
      "terminal commands (they are not permitted in this run), " +
      "do not access the network, do not touch anything outside " +
      "this directory. Finish with a summary of the changes in " +
      "at most ~40 lines (the patch is delivered separately): " +
      "what changed and why, no recap of the task or of steps " +
      "taken."
    );
  }
  return (
    "Answer the question about this repository copy. " +
    cap +
    " " +
    "Do not " +
    "modify any files; terminal commands are not needed. " +
    "Answer in at most ~40 lines: findings only, cite file:line, " +
    "no recap of the task or of steps taken."
  );
}

/**
 * Wrap a prompt with mode exploration-cap rules when `mode` is set.
 */
export function wrapPromptWithMode(
  prompt: string,
  mode: AgyMode | undefined
): string {
  if (!mode) return prompt;
  return `${modeRules(mode)}\n\n${prompt}`;
}

/**
 * Cap an answer string for code mode, writing the full answer to
 * `<taskDir>/answer-N.txt` when `taskDir` is provided and appending an explicit
 * truncation marker (mirrors gemini-task-mcp cap_answer).
 */
export function capAnswer(
  text: string,
  maxChars: number = MAX_ANSWER_CHARS,
  taskDir?: string
): string {
  if (text.length <= maxChars) return text;
  let savedPath: string | undefined;
  if (taskDir) {
    try {
      mkdirSync(taskDir, { recursive: true });
      let n = 1;
      while (existsSync(path.join(taskDir, `answer-${n}.txt`))) {
        n += 1;
      }
      const target = path.join(taskDir, `answer-${n}.txt`);
      writeFileSync(target, text, "utf8");
      savedPath = target;
    } catch {
      // Best-effort: still return the truncated text with marker.
    }
  }
  const suffix = savedPath
    ? `\n... [answer truncated ${text.length - maxChars} chars; full answer saved to ${savedPath}]`
    : `\n... [answer truncated ${text.length - maxChars} chars]`;
  return `${text.slice(0, maxChars)}${suffix}`;
}
