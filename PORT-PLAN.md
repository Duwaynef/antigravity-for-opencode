# PORT-PLAN — opencode-agy local fork: add gemini-task features

Fork: `local-main` @ ca43480 (= npm opencode-agy 0.18.0 gitHead); remote
`upstream` fetch-only (push URL `no-push`). Goal: ADD our gemini-task features
to the `agy` tool WITHOUT removing any existing plugin feature. Rules: entry
module keeps `export default` only (src/index.ts:191-203, guarded by
tests/entry-export-surface.test.ts); new features are optional params/env
knobs; with them absent, existing argv/behaviour stay identical — except the
budget gate, which by spec guards every run (intended deviation).

## Code map
- src/index.ts (203 ln): v1 plugin. zod args :41-103, execute :105-171, /agy
  command upsert via config hook :174-182.
- src/agy-v2.ts (314 ln): OpenCode 2.x. AGY_V2_TOOL_SCHEMA :9-96 (native JSON
  Schema, additionalProperties:false — new params must go in here AND the v1
  zod args), tool.transform :262-299, command :302-311, embedded skill
  registration :229-257 (skills/opencode-agy/SKILL.md).
- src/agy-runner.ts (1012 ln): the ONE spawn path. prepareAgy :465-523 builds
  `agy --model M --print-timeout T [--add-dir D] [--project P]
  [--dangerously-skip-permissions] [--sandbox] [--continue] [--conversation ID]
  -p <prompt>`; runAgy :722 (bun spawn :757, abort->SIGTERM/SIGKILL :550, host
  timeout timer :792, stdout cap 100 KB :533, --log-file tee :753 + conv-id
  extract, errors TIMEOUT/AGY_FAILED/EMPTY_OUTPUT :812-889). 21 tiers
  :111-133, dir containment :59+:186-239, env allowlist :136-162, scrub :969.
- src/agy-command.ts (295 ln): /agy parse + buildAgyToolResult :256.
  scripts/agy-delegate.sh: bash twin (sync or declare legacy: Q4).
- tests/: 15 files ~4.6k LoC, all `bun:test`; CI via bun (publish-gpr.yml).

## Features (phase 1 = F1-F5; F6-F9 phase 2)

### F1. `workspace` param: "project" | "copy" (default: project — Q1)
- Target: new `src/agy-workspace.ts`; params in both schemas; runAgy gains a cwd override (prepared.cwd exists :523).
- Approach: REUSE Python via subprocess — do NOT port. gemini-task-mcp is
  stdlib-only with a `__main__` guard (:1101); verified importable via
  importlib SourceFileLoader (no .py suffix). Shell `python3` calling
  build_copy (:385 — temp-index snapshot_tree :353 captures the working tree
  incl. uncommitted edits, gitignored excluded; archive extract; EXCLUDE strip
  :83-85; baseline commit; meta.json), post_turn (:630 — stage, cumulative +
  incremental diff, turn commit, writes changes.patch + turn-N.patch,
  fail-safe), sweep_old_tasks (:1067, 3-day SWEEP_AGE :77). "copy" run: task
  dir `/tmp/opencode-agy/<task-id>/` (own root, meta layout as
  gemini-task-mcp), agy cwd = copy/repo; code mode returns patch paths in
  result + metadata; containment still applies to the real repo at build time.
- Default: `project` keeps existing calls byte-identical (additivity wins); `copy` recommended in the tool description for delegated code work; `AGY_DEFAULT_WORKSPACE=copy` flips globally. Revisit after P1 (Q1).
- Tests: fixture git repo — uncommitted edit in copy, ignored file absent, exclusions stripped; argv cwd swap; patch files after fake code run; meta refused path; sweep age.

### F2. Budget gate: GO/NO-GO before every run
- Target: new `src/agy-gate.ts`; invoked at top of runAgy (covers v1+v2).
- Approach: REUSE subprocess — `gemini-task --status [--model neon|helium --level L]` prints one `GO` / `NO-GO <reason>` line, exit 0/1 (cmd_status :622, guard :602, decide :382; reads `agy usage --json` fail-closed :121). Never port the gate math (pacing floors, burn projection, history estimates, spare rules). Bound the subprocess (~90 s); error/timeout = fail closed.
- Tier mapping: neon-4-{hi,med,lo,xhigh} -> gemini-4-neon-{high,medium,low,xhigh}; helium-* -> gemini-helium-*. Unknown tiers (claude-*, carbon-*, hydrogen-*): gemini-task refuses non-neon/helium slugs (resolve_model :223) and holds no cost data -> NO-GO unless listed in `AGY_GATE_UNKNOWN_ALLOW` (explicit allow); such rows log `model=<tier>` so `--report` prices them at the unknown 8/8 default (default_cost :318). Refusals log `result=refused:usage-check` like gemini-task (:714).
- Optional phase 2: v2 `tool.execute.before` hook (@opencode/plugin 2.0.24 dist/promise/tool.d.ts:30) as second enforcement point.
- Tests: fake `gemini-task` stub — GO, NO-GO, refusal logged, unknown-tier refusal, allow-env pass, fail-closed on stub error.

### F3. usage.log rows in gemini-task format
- Target: new `src/agy-usage.ts`. Line (gemini-task log() :516-535):
  `<iso-seconds> model=<slug> result=<ok|error|refused:*> tokens=<json|none>
  weekly_before=..% weekly_after=..% 5h_before=..% 5h_after=..% agent=<name|
  none>` appended to ~/.local/state/gemini-task/usage.log (GEMINI_TASK_STATE_
  DIR override :72) so `gemini-task --report` (:633) keeps working. `model=`
  = resolved slug.
- Before/after pct: port ONLY the minimal `agy usage --json` bucket parse to
  TS (~30 ln, fail closed -> `?` like log()'s pct()); decisions stay Python
  (F2) — we re-read the same numbers.
- Output coexistence: YES with care — while logging is on, pass `--output-format json`, parse `.response`/`.usage` like gemini-task's task_result (:573-594), fall back to raw stdout when not JSON; tool result still returns response text (100 KB cap now covers the envelope). Runtime verify REQUIRED: json + `--print-timeout` + `--log-file` + `--agent` in one invocation (never combined upstream; check `agy --help`, no quota).
- Tests: line-format parity vs Python log() on fixtures; tokens capture;
  non-JSON fallback; fail-closed `?`.

### F4. Slim agent param
- Target: prepareAgy (:465) + both schemas. Param `agent`: default
  `gemini-task-worker` when workspace=copy or mode is review/code; explicit
  value overrides; `none`/empty disables. Missing
  ~/.gemini/config/agents/<name>.md -> warn + skip flag (mirror resolve_agent
  gemini-task :538-551). Passed on fresh AND resumed runs. Code mode also
  adds `--mode accept-edits` (gemini-task-mcp gemini_cmd :713-718).
- Tests: argv present/absent/override/missing-file-warn; resume keeps flag.

### F5. `mode` param (review|code) + exploration-cap rules
- Target: prompt wrap at the tool layer; new `modeRules(mode)` in TS = static port of gemini-task-mcp mode_rules :605-623 (read only files/line ranges named in the task + at most 3 directly related files, no repo surveys, stop-and-ask; code: edit inside the copy only, no terminal commands, ~40-line summary; review: no modifications, cite file:line).
- mode requires workspace=copy (else INVALID_ARGS); review returns the
  answer; code returns answer + patch paths (F1 post_turn), capped like
  cap_answer.
- Tests: TS/Python mode_rules parity via subprocess; prompt contains the cap;
  code-mode metadata carries patch paths.

### F6. Resume by task id (phase 2)
- New param `task` (id regex per RE_TASK_ID :79); exclusive with continue/conversation. Read task-dir meta.json, validate like resume_task :771-802 (id format, meta match, status ok, conversation present, copy exists), touch dir (sweep freshness), resume via existing --conversation path with cwd=copy; post_turn after. Plugin sweeps its own /tmp root.
- Tests: id/meta validation errors, touch effect, resume argv, post_turn.

### F7. Tier allowlist (phase 2, small)
- Env `AGY_ALLOWED_TIERS` (comma list); DEFAULT: all 21 tiers allowed
  (additivity). Checked in prepareAgy beside TIER_MODEL validation (:475),
  host-owned env only — never model args. New code TIER_NOT_ALLOWED.
- Tests: default allows all, list allows subset, deny code.

### F8. Background runs (phase 2)
- Feasible per installed @opencode/plugin 2.0.24 types: SessionDomain
  exposes create/get/prompt/generate/command/compact/synthetic/interrupt/
  wait/context (dist/promise/session.d.ts:143). Spike first: run agy via an
  SDK session, return a handle, progress via synthetic messages; design
  locks only after the spike.

### F9. claude-burn awareness (phase 2, optional)
- `claude-burn --json` measures Claude burn from the local OpenCode DB —
  orthogonal to agy/Gemini quota. If added: informational ALERT line in tool
  metadata, NOT a gate. Value decision: user.

## Phases
- P0 (blocker): approve + install bun (~/.bun official installer) -> `bun install --frozen-lockfile && bun test`; record baseline counts. (node_modules already present via `deno install`, 91 MB on disk; tsc --noEmit passes.)
- P1: **IMPLEMENTED** (F1-F5 + unit tests + v1/v2 sync + README updated; pending `bun test` / `tsc --noEmit` / `bun run build` verification in an environment with terminal access). User overrides applied: `workspace` default is `copy` (`AGY_DEFAULT_WORKSPACE=project` flips back); unknown tiers blocked unless listed in `AGY_GATE_UNKNOWN_ALLOW`.
- P2: F6, F7, then F8/F9 spikes.

## Acceptance checklist
- [ ] Baseline `bun test` on untouched local-main: pass/fail counts recorded.
- [ ] After P1: all pre-existing tests pass unmodified; new tests green; `tsc --noEmit` and `bun run build` clean.
- [ ] entry-export-surface test green (default-export-only holds).
- [ ] Plugin-written usage.log lines parse via `gemini-task --report`
      (fixture check); gate fail-closed proven with stubbed gemini-task.
- [ ] Quota-safe runtime checks: `agy --help` confirms json/print-timeout/
      log-file/agent flag coexistence; python loader snippet works.
- [ ] One real end-to-end copy-mode run ONLY with explicit user approval.
- [ ] Plugin NOT installed into OpenCode; ~/.config/opencode untouched.

## Open questions
1. workspace default: `project` now (recommended — zero behaviour change),
   flip to `copy` after P1? Env knob exists either way (AGY_DEFAULT_WORKSPACE).
2. Unknown-tier gate: explicit-allow env (recommended) vs later patching
   gemini-task with a `--slug` passthrough for hydrogen/carbon?
3. Install bun to ~/.bun via the official installer (required for tests)?
4. Keep scripts/agy-delegate.sh in sync with new params, or mark it legacy?
5. usage.log `model=<tier>` for explicitly-allowed unknown tiers (priced
   8/8 by --report) — acceptable?