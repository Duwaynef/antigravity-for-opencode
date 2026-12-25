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
 */
export function modeRules(mode: AgyMode): string {
  const shared =
    "Read only the files and line ranges named in the task, plus at most 3 other directly related files. Do not survey the repo. If you need more, stop and say what you need.";
  if (mode === "code") {
    return [
      "Rules (mode: code):",
      `- ${shared}`,
      "- Make the requested change by editing files in this directory only; don't touch anything outside this directory.",
      "- Do not run terminal commands; do not access the network.",
      "- Finish with a short summary: what changed and why, at most ~40 lines.",
    ].join("\n");
  }
  return [
    "Rules (mode: review):",
    `- ${shared}`,
    "- Do not modify any files.",
    "- Cite file:line references for every finding.",
    "- Keep your response concise: at most ~40 lines.",
  ].join("\n");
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
