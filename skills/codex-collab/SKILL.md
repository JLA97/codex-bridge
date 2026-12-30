---
name: codex-collab
description: Orchestrate stateful collaboration with the local Codex App (`codex app-server`) from Antigravity. Use when delegating tasks to Codex, running cross-model code reviews, second-opinion bug diagnosis, or design consultations, reading or forking persisted Codex Desktop threads without lock conflicts, organizing Codex Desktop sidebar sections, or driving macOS desktop/simulator apps via Codex Computer Use.
---

# Codex App Bridge (`codex-collab`)

Always prefer the persistent **`codex-bridge_app-server`** MCP server tools (`codex_*`) to interact with **Codex App Server**. Its in-memory state preserves active turns and interactive approval callbacks across calls. (The standalone CLI entrypoint is strictly for stateless one-shot queries such as `capabilities`, `threads`, or `read`.)

Antigravity owns the decision, verification and final report. Follow the collaboration rules. Use existing authorization within scope. Agreement to implement alone grants no permission to share. If a checkpoint calls for advice without existing approval, ask once whether to consult Codex and wait before deciding. Never repeat a pending or declined offer or delegate back to the caller.

## Asking for advice

Before suggesting advice, identify the decision it could change. Try a quick decisive check first. Skip routine work and questions already settled by evidence unless the user asks. Having a preferred answer alone does not settle a consequential decision. Follow the authorization rules above.

- **Planning.** Seek input before deciding or editing when a trade-off is significant or hard to reverse.
- **Investigation.** After two rounds of testing hypotheses without progress, send the observations and what each test ruled out. Retrying a command does not count.
- **Delivery.** Get one independent review of the finished high-risk change, even after design advice. Include the baseline, intended behavior, affected invariants and gaps in verification. Group related patches.

Group related questions around the decision. Give the user's goal and ask a concrete question. Include hard constraints, observations (including contrary evidence), and relevant paths, reproduction steps or a diff baseline. Distinguish measured results from assumptions. Share only authorized material.

- **Independent assessment.** Start fresh. Withhold your preferred solution, suspected cause and prior debate on the first pass. Preserve the user's requirements and any options they ask to compare. If both an independent answer and a critique are requested, save the candidate for the follow-up.
- **Critical evaluation.** When a proposal, hypothesis or patch is itself under evaluation, include it explicitly. Identify it as a candidate. Ask which assumptions hold, where it could fail and whether a simpler approach meets the goal. Accept well-supported agreement.

Ask for a concise conclusion, decisive evidence (file and line or observed check), remaining uncertainty and what could change the answer. Wait for the answer and verify decisive claims before acting.

## Following up

- Use `new` for a fresh judgment, an independent review after design, or an unrelated question. If history is stale, carry forward only the goal, constraints, verified facts and open question.
- Use `resume` on the same idle conversation for clarification, a material disagreement, new evidence or a fix check. Send only the delta. After the independent answer, share your reasoning where it differs and ask what observation would distinguish the explanations.
- Use `fork` to explore an alternative that benefits from shared history. A fork inherits prior assumptions and shares the workspace.
- Poll active work and reuse verified answers. Never resend the same question through another tool. A blank reply or echo is unverified. Check the existing record first. Without a distinct question, missing evidence to supply or an explicit user request, report the gap and move on.
- Stop when the evidence settles the decision. If uncertainty remains, run the smallest useful check or report the trade-off. Do not pursue agreement for its own sake.

For advice through `codex_turn_send`, include the assessment request in the prompt Codex receives. For example, “Assess the evidence independently. Treat explanations as unverified. Separate your own checks from reported results. Give the conclusion, key evidence and what would change it. Do not edit or delegate further.” If blocked, provide the missing authorized evidence on `resume` and label checks run by Antigravity.

## Collaboration Patterns

Adapt these patterns to the task and combine related questions in one request when useful.

- **Design Consultation** — Before a major decision, seek an independent view of alternatives, assumptions, and trade-offs.
- **Independent Diagnosis** — When an investigation stalls, ask for a fresh diagnosis from the symptoms and evidence without suggesting a cause.
- **Code Review** — After consequential changes, seek an independent check for defects, regressions, and broken invariants.
- **Simplicity Review** — When the solution seems too complex for the goal, ask what could be removed without losing required behavior.
- **Completion Review** — When completion is uncertain, compare the user's requirements with the evidence and identify gaps.
- **Direction Check** — When scope grows, progress stalls, or corrections recur, reassess the approach against the user's goal, setting aside effort already spent.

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
   - With `approvalHandling: "defer"` (default), escalated commands, file writes, permission requests, user-input questions, or MCP elicitations — including those raised by Codex-spawned subagents — pause and return `pendingApprovals: [{ approvalId, scope, method, params, rootThreadId?, rootTurnId? }]`. Verified subagent turns also inherit the parent turn's `approvalHandling` policy (`accept_once`, `accept_for_session`, `decline`, or `defer`) while respecting `humanCommand` and `availableDecisions` guards.
   - Always pass an explicit `decision` (`"accept"`, `"acceptForSession"`, `"decline"`, or `"cancel"`) to `codex_approval_respond`. For an internal subagent approval owned by an active parent turn, `codex_approval_respond` with `waitTimeoutMs > 0` sends the decision to the child request and resumes waiting on the parent turn (pass `waitTimeoutMs: 0` if you want an immediate physical acknowledgment and then continue polling the original parent `threadId`/`turnId`). Note that `humanCommand` checkpoints never auto-accept and only allow one-time decisions (`"accept"`, `"decline"`, `"cancel"` — `approvalHandling: "decline"` may still auto-reject them), MCP form elicitations with required fields expect `content`, and `item/tool/requestUserInput` expects `answers`.

4. **Using Codex macOS Computer Use (`useComputerUse: true`)**
   - Verify readiness first via `codex_capabilities` (`computerUse.ready === true`).
   - Modern Codex App (`unified-computer-use@openai-bundled`) exposes macOS UI control via the **`cua_repl` MCP server** (`js` tool), while older bundles attach a `computer-use` skill. `codex_turn_send({ useComputerUse: true, ... })` verifies that an enabled plugin + active `cua_repl` tool catalog (or skill) is present on the target thread, failing fast with an actionable reason if unavailable.

5. **Isolate Parallel Edits**
   - In Git repositories, pass a dedicated `git worktree` path as `cwd` when running parallel edits.

## Collaboration Playbook

- **Start Read-Only for Advisory Work, Escalate When Needed**:
  - For code reviews, diagnosis, and design consultations, always pass the target repo's absolute `cwd` and default to read-only (`codex_review_start`, or `codex_turn_send` with `sandbox: "read-only"`, `approvalPolicy: "never"`, `approvalHandling: "decline"`).
  - **Read-Only Networked Investigation**: Decouple filesystem writes from network access by passing `sandbox: "read-only"`, `networkAccess: true`, `approvalPolicy: "never"`, `approvalHandling: "decline"` — shell commands remain strictly read-only on disk while able to query remote APIs/services.
  - **Cache-Writing CLIs & Test Runners (`codex_review_start` vs. `codex_turn_send`)**: `codex_review_start` always runs in `sandbox: "read-only"` with `approvalPolicy: "never"`. If a diagnostic CLI or test runner needs to write local auth tokens, caches, or temp artifacts during review/verification, call `codex_turn_send` directly (choosing `mode: "new"` or `"resume"` by risk) with `sandbox: "workspace-write"`, optional extra `writableRoots: ["/abs/path/to/cache"]` (and `networkAccess: true` as needed), explicit allowed commands, and a strict prohibition on modifying project source or test files (`writableRoots` requires absolute paths and is rejected outside `workspace-write`, and does not restrict writes inside the workspace). If strict OS-level read-only isolation is required for the repo, run the command locally and have Codex label the result as main-agent-reported.
  - Treat read-only as a sensible default, not a straitjacket: when authorized by the user, use `workspace-write` + `approvalHandling: "defer"` (or explicit file-scope bounds) for standalone coding tasks, refactors, or opt-in black-box/edge-case-matrix test suites.
- **Reasoning Depth (`high` / `xhigh`)**:
  - Prioritize rigor over speed: default to `effort: "high"` on `codex_turn_send`, and use `"xhigh"` for stubborn bugs, concurrency/security issues, or high-stakes architectural trade-offs. (`codex_review_start` uses Codex's native reviewer config.)
- **Reusing Codex threads**
  - Keep `ephemeral: false` (default) and retain the returned `threadId` for follow-ups. Use the actual review thread (`reviewThreadId`) for a review. Poll with both `threadId` and `turnId`. A completed turn without substantive advice still needs verification.
  - Resume only idle persistent threads. Fork to continue from an open Desktop thread when its history is useful. For an independent review use a fresh thread or `codex_review_start`. Treat `tokenUsage.contextUsageRatio` and `contextCompacted` as signals alongside the freshness of the evidence.
  - Repeat `approvalHandling: "decline"` on every advisory turn, including resume and fork. It resets to `"defer"` per turn. When switching from a writable thread, also set `sandbox: "read-only"` and `approvalPolicy: "never"`. Use a separate thread for authorized edits. Optionally archive finished threads with `codex_thread_organize`.
- **Review Scope & Incremental Re-Review (Issue Freeze)**:
  - **Round 1 — Do Not Dig Up Historical Tech Debt**: For routine iterations, keep review scope on the requested change baseline (`codex_review_start`, or `targetType: "custom"` / a fresh read-only `codex_turn_send` when explicit scope or refactor criteria must be passed — note `codex_review_start` forwards `instructions` only for `targetType: "custom"`). Skip unrelated pre-existing debt unless the current change directly depends on it, triggers or exposes a defect there, or breaks its invariants (require findings to show that link). Honor explicit refactors or broader audits when requested.
  - **Round 2+ — Incremental Fix Delta & Issue Freeze**: After applying fixes, recheck by calling `codex_turn_send` with `mode: "resume"` on the idle persistent review thread (`approvalHandling: "decline"`; also explicitly pass `sandbox: "read-only"` and `approvalPolicy: "never"` if starting a fresh fallback thread or switching from a writable thread). Send **only the incremental fix delta since the prior reviewed state** plus the open findings being rechecked and affected invariants — note that for uncommitted worktrees, the fix delta is the change since the last reviewed snapshot, not blindly `git diff HEAD`. Instruct Codex to:
    1. Check whether open findings are resolved and report any regressions or broken cross-file invariants introduced by the fix delta at their actual severity (referencing prior thread context or surrounding code as needed).
    2. Freeze the issue list for untouched PR hunks: do not re-open untouched baseline hunks for fresh non-blocking critiques — for untouched code, surface only newly noticed credible P0/blocker defects (flagging wholly unrelated legacy blockers separately for a scope decision).
    3. If the original thread is unavailable, run a fresh read-only delta check with the retained fix diff and open findings; if the baseline was materially rewritten (e.g., rebased) and cannot be reconstructed cleanly, declare a new Round 1 full-diff baseline explicitly.
- **Direct Call vs. Async `codex-delegate`**:
  - Prefer direct `codex_turn_send` / `codex_review_start` calls for short tasks and routine reviews to avoid subagent overhead. Some hosts serialize MCP calls per server, so avoid overlapping a blocking `codex_turn_status` wait with other `codex_*` calls.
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
