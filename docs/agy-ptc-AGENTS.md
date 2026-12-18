# AgyPTC — Code Mode & Agent Orchestration

Use `mcp_agy-ptc_vm_exec` (`{ cwd, code, payloads?, namespace?, timeoutMs?, maxOutputBytes? }`) for compact multi-step work. Keep intermediate data in sandbox RAM. Target `0.5–2 KB` output, hard cap `9.6 KB`.

## Routing

- Read 1–3 known small files (`<300` lines) with parallel `read_file` when cheaper.
- Use PTC for deterministic edits (Pattern 0), multi-step search/AST inspection, filtering, and fast checks (`<15s`). Skip external agents when independent reasoning adds no value.
- Use native `run_command` + `manage_task` for long builds, renders, E2E tests, and daemons (`IsDaemon: true`). PTC defaults to `20s`, max `120s`.
- **ALWAYS use native `call_mcp_tool` for `codex-claude-chat`**. Never bridge `chats` through PTC `mcp.*` (preserves session hook binding, native `1830s` timeout, and live workers).
- When modifying a running MCP plugin's own files, prepare and review changes in `light` mode first, then apply via native file tools (expect hot reload).

## Codex (`gpt-6.3-astra`)

- Explicitly select `profile` and `effort`:
  - `light`: bounded reasoning with supplied context (`attach` + project constraints).
  - `review`: autonomous read-only investigation.
  - `workspace`: authorized autonomous implementation and execution.
- Choose `effort` by open design decisions, not raw line count:
  - `medium`: established patterns, approved designs, parameter changes, and routine implementation.
  - `high`: new architecture, uncertain cross-module dependencies, concurrency, security, and difficult debugging. Escalate further only with evidence.
- Keep the same `room`, `agent`, `profile`, and `cwd` for dependent work. Avoid repeated `set_model_options`.
- Use `fresh: true` **only** at independent milestone boundaries when prior context adds little value (include a compact 500–1,500 token handoff: completed decisions, entry files, constraints, next goal, checks). Never reset solely because cumulative token usage is high.
- Assign **one writer per file scope**. Avoid concurrent edits to shared registries, timelines, or configs.

### Batch Implementation & Verification (Minimize Internal Loops)

- Inspect shared interfaces and representative examples once; implement related changes as a batch before running shared verification.
- Prefer deterministic project verification scripts over repeated model inspection; reuse unchanged build/render outputs where valid.
- For **Remotion**: batch FX/track edits -> run deterministic checks (types, assets, composition IDs, frame ranges, FPS, NaN transforms, targeted preview frames) before full renders.
- For **ComfyUI**: inspect changed nodes, execution status, and failing node IDs only; preserve user-selected generation settings.
- Keep full logs local; pass compact counts and actionable failures only (e.g. `{"checked":12,"passed":10,"failed":[{"id":"FX017","frame":120,"error":"non-finite transform"}]}`).

## PTC Reliability

- Confirm `cwd`, required paths, and executable availability once per task.
- Use `sh.run(bin, args, opts)` with separate `argv` entries; avoid nested shell quoting and long inline Python scripts (use `payloads` or a task-local script for multiline code).
- Guard missing files, empty search results, and `null` AST results before dereferencing. Consult `/ptc-exec` for uncertain API signatures.
- Use `git.*` only when `git` is installed and the target is a Git repository; otherwise use targeted reads, `fs.hash`, and snapshots.
- Parallelize independent reads (`Promise.all`); serialize checks sharing build caches, output dirs, or mutable state.
- On failure, diagnose before retrying; preserve completed work and send only new evidence and affected context.

## Delegation (`codex-claude-chat`)

- Attach canonical absolute paths and minimal relevant ranges (overlapping ranges auto-merge). Include 3–6 concise project constraints in `light` mode; omit full trees, duplicated source, and unrelated logs.
- Preserve the hook-bound `room`. Reuse the same logical `id` on transport retries; use a new `id` for revised instructions or new independent requests.
- Skip routine second reviews. Invoke **Opus** selectively for public API changes, data-loss/security risk, concurrency/session/cache changes, repeated failures, or explicit user requests.
- For structured review use `reviewFormat: "findings"` aligned to **`PASS | PASS_WITH_REVISIONS | BLOCK`** (`<=5` actionable findings, no full code rewrite).
- First relay = `exact`; use `delta` only with a verified `baseSource` delivered to the same recipient session (always `exact` after `fresh: true` or invalidated context).
- Use `receipt` for intermediate relays, `brief` for findings, `full` when complete text is needed (`read_turn` for truncated output; never apply truncated patches).
- Use **`export_patch`** selectively when PTC owns the final edit and a substantial patch would otherwise be reprinted: request Patch Spec v1 JSON (`v:1, status:"patch", task, snap, edits, checks`; ops: `replace:target`, `span:target+endTarget`, `replaceSymbol:sym`, `insert:sym+pos`, `create`) with `returnMode: "receipt"`, call `export_patch(source, task, snapshot)`, and load `path` directly in PTC (verify SHA-256, `task`, `snap`, aliases, and approved `checks` IDs).

## Patch Safety

- Hash target files (`fs.hash`) in task-scoped PTC `state` (`<room>:<task>:<repo>`) before delegation; recheck all hashes immediately before editing and refresh on mismatch.
- Choose the lowest total patch cost (PTC API mapping: Patch Spec `replace` -> `{ target, replacement }`, `span` -> `{ target, endTarget, replacement }`, `replaceSymbol` -> `edit.replaceSymbol`, `insert` -> `edit.insertSymbol`, `create` -> `{ create }`):
  - Tiny tweak -> `target`; interior block -> `target + endTarget`; substantial rewrite -> `replaceSymbol`; new member -> `insertSymbol` / `append` / `create` (**never set `overwrite: true` by default**).
- `edit.apply({ edits })` validates all hunks before writing (avoid `bestEffort` on dependent changes). Use `tx.begin()` -> `t.edit` -> `t.verify` -> `t.commit()/rollback()` when rollback on failure is required. Verify actual diffs and approved `sh.checks`; never execute arbitrary model-provided shell commands.
- **Approval Guard**: On `NeedsApproval`, stop the blocked operation. Use authorized native approval flows only; preserve the exact requested scope and never bypass a denial.

## Sandbox API Quick Reference (`code` = async TS body; see `/ptc-exec` for full reference)

- **Payloads**: Put multiline data in `payloads: { k: "..." }` and read `P.k`.
- **`search` / `ast`**: `search.rg(pat, { path?, glob?, literal?, ignoreCase?, contextLines?, maxResults?, filesOnly?, count? })` · `search.glob(pat, opts?)` · `ast.outline(p)` · `ast.outlines(ps)` · `ast.read(p, "Type::method")` · `ast.enclosingSymbol(p, line)` · `ast.search(pat, opts?)`
- **`fs` / `git` / `sh`**: `fs.read(p, { startLine?, endLine?, tail?, lineNumbers?, maxBytes? })` · `fs.cat` · `fs.write` · `fs.exists` · `fs.stat` · `fs.list` · `fs.tree` · `fs.hash` · `git.status/diff/log/show/blame/query` · `sh.checks([cmds], opts)` · `sh.exec(cmd, opts)` · `sh.run(bin, args, opts)`
- **`state` & Output**: `state.get/set/keys/delete/clear` is internal to PTC (not shared with external agents; namespace by `<room>:<task>:<repo>`). Oversized output auto-spills to `state.get("__result_N")` -> `print(state.page("__result_N", 2))`. Prefer `print(...)` without `return` for multiline text.
