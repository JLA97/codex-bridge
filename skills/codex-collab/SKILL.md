---
name: codex-collab
description: Orchestrate stateful collaboration with the local Codex App (`codex app-server`) from Antigravity. Use when delegating tasks to Codex, running cross-model code reviews, second-opinion bug diagnosis, or design consultations, reading or forking persisted Codex Desktop threads without lock conflicts, organizing Codex Desktop sidebar sections, or driving macOS desktop/simulator apps via Codex Computer Use.
---

# Codex App Bridge (`codex-collab`)

Always prefer the persistent **`codex-bridge_app-server`** MCP server tools (`codex_*`) to interact with **Codex App Server**. Its in-memory state preserves active turns and interactive approval callbacks across calls. (The standalone CLI entrypoint is strictly for stateless one-shot queries such as `capabilities`, `threads`, or `read`.)

## Core Principles

1. **Avoid Session Lock Conflicts & Understand Snapshot Boundaries**
   - Use `codex_thread_list` and `codex_thread_read` to inspect sessions. Both read persisted SQLite/rollout history (`snapshotSource: "persisted_state_db"` / `"persisted_rollout_history"`) without calling `thread/resume`, so `Codex.app` never hits `"Conversation opened in another application"`. Note that unpersisted in-flight tokens inside an actively streaming `Codex.app` window only appear once flushed to disk.
   - When continuing from a thread that may be open in `Codex.app`, use `codex_turn_send` with **`mode: "fork"`** (`threadId` set to the source thread). `mode: "fork"` and `mode: "resume"` automatically inherit the source thread's sandbox, approval policy, and reviewer settings unless you explicitly pass overrides. Note that when a persisted thread with custom `writableRoots` is cold-reloaded on `resume`, upstream Codex portability checks may drop those path grants (and the network flag from that saved policy) — re-pass `networkAccess` / `writableRoots` explicitly when deterministic overrides are required.
   - Once all active turns and pending approvals on a thread finish, `codex-bridge` automatically unsubscribes so the thread can be opened in `Codex.app` without lock contention.

2. **Poll Long Tasks Safely (`waitTimeoutMs` & `codex_turn_status`)**
   - `codex_turn_send`, `codex_turn_status`, `codex_approval_respond`, and `codex_review_start` default to `waitTimeoutMs: 120000` (120s, configurable via `CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS` for shorter-timeout MCP hosts) — safely below Antigravity's 180s MCP call timeout.
   - When a turn is still running at timeout, the bridge returns a **compact** `status: "running_in_background"` payload (`threadId`, `turnId`, `elapsedMs`, `progress` counts, `tokenUsage`, `contextCompacted`, bounded `warnings`) without repeating bulky command outputs or diffs; full outputs return once the turn reaches `"completed"`, `"awaiting_approval"`, `"failed"`, or `"interrupted"`.
   - Loop with `codex_turn_status({ threadId, turnId })` until a terminal or approval state is reached (pass a shorter explicit `waitTimeoutMs` if you need control back sooner).
   - Cancelling an MCP tool call only stops waiting; call `codex_turn_interrupt({ threadId, turnId })` when you actually want Codex to abort execution.

3. **Handle Interactive Approvals (`status: "awaiting_approval"`)**
   - With `approvalHandling: "defer"` (default), escalated commands, file writes, permission requests, user-input questions, or MCP elicitations pause and return `pendingApprovals: [{ approvalId, scope, method, params }]`.
   - Always pass an explicit `decision` (`"accept"`, `"acceptForSession"`, `"decline"`, or `"cancel"`) to `codex_approval_respond`. Note that `humanCommand` checkpoints only allow one-time decisions (`"accept"`, `"decline"`, `"cancel"`), MCP form elicitations with required fields expect `content`, and `item/tool/requestUserInput` expects `answers`.

4. **Using Codex macOS Computer Use (`useComputerUse: true`)**
   - Verify readiness first via `codex_capabilities` (`computerUse.ready === true`).
   - Modern Codex App (`unified-computer-use@openai-bundled`) exposes macOS UI control via the **`cua_repl` MCP server** (`js` tool), while older bundles attach a `computer-use` skill. `codex_turn_send({ useComputerUse: true, ... })` verifies that an enabled plugin + active `cua_repl` tool catalog (or skill) is present on the target thread, failing fast with an actionable reason if unavailable.

5. **Isolate Parallel Edits & Heavy Loops**
   - In Git repositories, pass a dedicated `git worktree` path as `cwd` when running parallel edits.
   - Use direct persistent MCP calls for short tasks and routine 1–2 round reviews; reserve the `codex-delegate` subagent for independent concurrent work or heavy multi-round approval workflows.

## Collaboration Playbook

- **Start Read-Only for Advisory Work, Escalate When Needed**:
  - For code reviews, diagnosis, and design consultations, always pass the target repo's absolute `cwd` and default to read-only (`codex_review_start`, or `codex_turn_send` with `sandbox: "read-only"`, `approvalPolicy: "never"`, `approvalHandling: "decline"`).
  - **Read-Only Networked Investigation**: Decouple filesystem writes from network access by passing `sandbox: "read-only"`, `networkAccess: true`, `approvalPolicy: "never"`, `approvalHandling: "decline"` — shell commands remain strictly read-only on disk while able to query remote APIs/services.
  - **Cache-Writing CLIs & Test Runners (`codex_review_start` vs. `codex_turn_send`)**: `codex_review_start` always runs in `sandbox: "read-only"` with `approvalPolicy: "never"`. If a diagnostic CLI or test runner needs to write local auth tokens, caches, or temp artifacts during review/verification, call `codex_turn_send` directly (choosing `mode: "new"` or `"resume"` by risk) with `sandbox: "workspace-write"`, optional extra `writableRoots: ["/abs/path/to/cache"]` (and `networkAccess: true` as needed), explicit allowed commands, and a strict prohibition on modifying project source or test files (`writableRoots` requires absolute paths and is rejected outside `workspace-write`, and does not restrict writes inside the workspace). If strict OS-level read-only isolation is required for the repo, run the command locally and have Codex label the result as main-agent-reported.
  - Treat read-only as a sensible default, not a straitjacket: when authorized by the user, use `workspace-write` + `approvalHandling: "defer"` (or explicit file-scope bounds) for standalone coding tasks, refactors, or opt-in black-box/edge-case-matrix test suites.
- **Reasoning Depth (`high` / `xhigh`)**:
  - Prioritize rigor over speed: default to `effort: "high"` on `codex_turn_send`, and use `"xhigh"` for stubborn bugs, concurrency/security issues, or high-stakes architectural trade-offs. (`codex_review_start` uses Codex's native reviewer config.)
- **Prevent Anchoring — Keep Codex Independent**:
  - **Separate Raw Inputs from Main-Agent Hypotheses**: Never package your own investigation conclusions as `"Verified Context"` or settled facts in the prompt. Provide the goal, hard constraints, reproduction steps, and file/symbol pointers; explicitly mark your own diagnosis or proposed plan as **unverified hypotheses** for Codex to verify directly against the codebase and challenge from first principles (including questioning the premise or proposing a simpler alternative).
  - **Blind-First Round 1 for High-Stakes Choices & Stubborn Bugs**: For major architectural trade-offs, security/permission boundaries, or root-causing a stubborn bug, withhold your proposed design or theory on Round 1 — give Codex only the problem statement, observed symptoms, constraints, and entry pointers so it investigates independently first, then compare and reconcile stances in Round 2.
  - **Flag Unreproduced Secondhand Claims**: When Codex runs in an offline/restricted sandbox and cannot reproduce a live E2E or external check, either grant minimal read-only verification capability (e.g., `networkAccess: true`) or instruct Codex to explicitly call out any main-agent-reported results it could not independently verify rather than silently treating them as proven.
- **Compact Handoff Contract (Keep Main-Agent Context Lean)**:
  - **Send**: absolute `cwd`, goal & hard constraints, entry pointers or diff baseline, and the concrete decisions/questions needed (on `resume`, send only incremental deltas, not full-repo recaps).
  - **Request Back**: concise verdict/recommendation, decisive `file:line` pointers, commands actually run with observed results (plus minimal runnable repro probes or concrete precondition/input/expected-invariant specs for uncovered edges), unverified items that could change the decision, and `threadId`.
- **Session Reuse & Context Telemetry (`resume` / `fork` / `new`)**:
  - **Same-Task Default (`mode: "resume"`)**: Prefer `mode: "resume"` with the existing `threadId` for iterative follow-ups within the **same phase** on a bridge-owned, idle, persistent (`ephemeral: false`) thread — including multi-round design discussions, review → fix → re-verify loops, and low-risk design-to-review transitions when context is healthy. Send only incremental diffs, evidence, or counter-arguments instead of re-dumping full context.
  - **Branching (`mode: "fork"`)**: Prefer `mode: "fork"` when continuing from a `Codex.app` thread that may be open in Desktop (lock-free) or spawning parallel explorations off warm codebase context (inherits history and may hit prefix cache while isolating subsequent turns).
  - **Fresh Thread (`mode: "new"` or `codex_review_start`)**: Default to a **fresh-eyes** thread (`mode: "new"` or `codex_review_start`) for **high-risk code reviews** (core state machines, concurrency, auth/security/permission boundaries, protocol/API contracts, or major refactors) so shared design-phase assumptions do not carry into review. Also start a fresh thread when switching to an unrelated task/module, or when telemetry signals bloated/stale context at a phase boundary or after major refactors. Treat `tokenUsage.contextUsageRatio` (e.g., `>= 0.65`) and `contextCompacted: true` as **advisory signals**, not rigid cutoffs (e.g., if compaction already lowered `contextUsageRatio` to ~`0.30` and only one short verification remains, resuming is still preferable).
  - **Practical Pitfalls**: Keep `ephemeral: false` (default) on any thread you may continue — `ephemeral: true` drops on auto-unsubscribe and fails `thread/resume` (`no rollout found`). When resuming a completed read-only thread, pass `approvalHandling: "decline"` (`sandbox`/`approvalPolicy` inherit from the thread, while `approvalHandling` resets to `"defer"` per turn); when transitioning a `workspace-write` thread back to read-only work, explicitly tighten `sandbox: "read-only"` and `approvalHandling: "decline"`; conversely, override `sandbox`, `approvalPolicy`, and `approvalHandling` explicitly when moving into authorized edits. Optionally archive finished threads via `codex_thread_organize({ threadId, archive: true })` to keep `Codex.app`'s sidebar tidy.
  - Let the problem dictate rounds: stop after 1 round if already conclusive; use 2–3 rounds as a practical convergence guardrail for iterative diagnosis or design debates, then present consensus plus any unresolved trade-offs (your stance vs. Codex's stance) to the user.
- **Review Scope & Incremental Re-Review (Issue Freeze)**:
  - **Round 1 — Do Not Dig Up Historical Tech Debt**: For routine iterations, keep review scope on the requested change baseline (`codex_review_start`, or `targetType: "custom"` / a fresh read-only `codex_turn_send` when explicit scope or refactor criteria must be passed — note `codex_review_start` forwards `instructions` only for `targetType: "custom"`). Skip unrelated pre-existing debt unless the current change directly depends on it, triggers or exposes a defect there, or breaks its invariants (require findings to show that link). Honor explicit refactors or broader audits when requested.
  - **Round 2+ — Incremental Fix Delta & Issue Freeze**: After applying fixes, recheck by calling `codex_turn_send` with `mode: "resume"` on the idle persistent review thread (`approvalHandling: "decline"`; also explicitly pass `sandbox: "read-only"` and `approvalPolicy: "never"` if starting a fresh fallback thread or switching from a writable thread). Send **only the incremental fix delta since the prior reviewed state** plus the open findings being rechecked and affected invariants — note that for uncommitted worktrees, the fix delta is the change since the last reviewed snapshot, not blindly `git diff HEAD`. Instruct Codex to:
    1. Check whether open findings are resolved and report any regressions or broken cross-file invariants introduced by the fix delta at their actual severity (referencing prior thread context or surrounding code as needed).
    2. Freeze the issue list for untouched PR hunks: do not re-open untouched baseline hunks for fresh non-blocking critiques — for untouched code, surface only newly noticed credible P0/blocker defects (flagging wholly unrelated legacy blockers separately for a scope decision).
    3. If the original thread is unavailable, run a fresh read-only delta check with the retained fix diff and open findings; if the baseline was materially rewritten (e.g., rebased) and cannot be reconstructed cleanly, declare a new Round 1 full-diff baseline explicitly.
- **Direct Call vs. Async `codex-delegate`**:
  - **Default to direct `codex_turn_send` / `codex_review_start`** with the compact handoff contract for short tasks and routine 1–2 round reviews: with the 120s default wait window and compact `running_in_background` polls, direct calls avoid spawning `codex-delegate` (whose subagent prompt and schema-read overhead can increase total main-side token spend). Avoid firing other `codex_*` calls concurrently with a blocking `codex_turn_status` wait (some MCP hosts serialize calls per server).
  - Reserve `codex-delegate` (`invoke_subagent`) for cases where the main agent has **independent concurrent work** to run in parallel, or for **very long multi-round approval workflows** where interactive back-and-forth would clutter the main chat. When delegating follow-up turns on an existing task, explicitly pass the active `threadId`, `mode: "resume"` (or `"fork"`), and whether local edits/escalations are disallowed.
- **Triage Critically — Verify What Decides, Avoid Double Reading**:
  - Before adopting Codex's design claim or defect report, locate the specific contract, call site, or failing repro supporting that decision and verify key premises; stop expanding inspection once evidence is sufficient, and widen only when evidence conflicts, the baseline shifted, or blast radius is unclear. Adopt real, in-scope defects (including legacy defects directly depended on, triggered/exposed, or broken by the change) and dismiss unrelated historical debt, speculative edge cases, redundant guards, or unrelated refactors (briefly noting what was skipped and why).
  - Respect task scope: if reviewing your own authorized implementation, fix verified in-scope defects directly; if the user requested a standalone review only, report findings first and ask before editing.

## Tool Quick Reference

| Goal | Tool | Key Arguments |
| :--- | :--- | :--- |
| Check auth, Computer Use (`cua_repl`), skills & sections | `codex_capabilities` | `{ cwd? }` |
| Browse persisted Codex Desktop threads | `codex_thread_list` | `{ cwd?, searchTerm?, sectionId?, archived?, cursor?, limit? }` |
| Read persisted thread turns (lock-free) | `codex_thread_read` | `{ threadId, turnLimit?: 5, cursor?, itemsView? }` |
| Run new task / fork Desktop thread / Computer Use | `codex_turn_send` | `{ mode?: "new" \| "fork" \| "resume", prompt, threadId?, cwd?, sandbox?, networkAccess?, writableRoots?, title?, sectionId?, useComputerUse?, approvalHandling?, waitTimeoutMs? }` |
| Poll in-progress turn | `codex_turn_status` | `{ threadId, turnId, waitTimeoutMs? }` |
| Reply to command / permission / MCP approval | `codex_approval_respond` | `{ approvalId, decision, scope?, content?, answers?, waitTimeoutMs? }` |
| List active approval callbacks | `codex_pending_approvals` | `{ threadId?, turnId? }` |
| Stop active turn | `codex_turn_interrupt` | `{ threadId, turnId }` |
| Run native Codex diff/branch review | `codex_review_start` | `{ cwd, targetType?: "uncommittedChanges" \| "baseBranch" \| "commit" \| "custom", waitTimeoutMs? }` |
| Rename, move section, or archive thread | `codex_thread_organize` | `{ threadId, name?, sectionId?, archive? }` |
