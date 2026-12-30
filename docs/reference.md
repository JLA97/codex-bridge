# Codex App Bridge reference

[English](../README.md) · [简体中文](../README.zh-CN.md) · [Collaboration skill](../skills/codex-collab/SKILL.md)

Codex App Bridge connects Google Antigravity and other MCP hosts to the local `codex app-server` over JSON-RPC 2.0. It runs on macOS and Unix with Node.js 20+ and Codex CLI 0.170 or later. The bridge has no external npm dependencies.

## Install in Antigravity

Install from GitHub or choose a local checkout.

```bash
# From GitHub
agy plugin install https://github.com/JLA97/codex-bridge

# Or from a local directory
agy plugin install /path/to/codex-bridge
```

Run `agy plugin list` to check that `codex-bridge` is enabled. The plugin includes the `codex-bridge_app-server` MCP server, [collaboration rules](../rules/AGENTS.md), the [codex-collab skill](../skills/codex-collab/SKILL.md) and the [codex-delegate agent](../agents/codex-delegate.md) for concurrent work or heavy approval loops.

## Other MCP hosts

For Claude Code, Cursor or another stdio MCP client, point the client at the launcher in your checkout. By default, waiting tools (`codex_turn_send`, `codex_turn_status`, `codex_approval_respond`, `codex_review_start`) wait up to **120 seconds** (`120000` ms) after setup RPCs complete before returning compact `running_in_background` progress (leaving headroom under Antigravity's 180s MCP call deadline). On MCP hosts with shorter call timeouts (e.g., 60s), set `CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS` in the server `env` (clamped per tool to `[minimum, 120000]`: `1000` for send/review, `500` for status, `0` for approval where `0` returns a resolution acknowledgment without waiting; invalid values emit one `stderr` warning and fall back to `120000`):

```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "/bin/sh",
      "args": ["/absolute/path/to/codex-bridge/scripts/codex-bridge-mcp", "--mcp"],
      "env": {
        "CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS": "45000"
      }
    }
  }
}
```

## Independent advice and follow-ups

Before requesting advice, identify a decision the answer could change. Run a quick decisive check first when possible. Use `codex_turn_send` with `sandbox: "read-only"`, `approvalPolicy: "never"` and `approvalHandling: "decline"` for each advisory turn. Keep the returned `threadId`.

1. For an independent design, start a new thread with the goal, constraints, observations and relevant file paths. For example, “Clients retry after timeouts. A user may make two valid payments of the same amount. How can we avoid duplicate charges while preserving both payments?”
2. To test a candidate against that answer, resume the idle thread with just the follow-up. “What breaks if we merge equal amounts within eight seconds?” If the task is solely to assess that proposal, include it in the first request.

Stop when the evidence settles the decision. Use `fork` for alternatives that benefit from shared history. Use `new` for an independent judgment because a fork inherits previous assumptions.

## Working with Codex Desktop

- Read saved conversations with `codex_thread_list` and `codex_thread_read`. They read persisted history without resuming a thread or taking it away from an open desktop window. In-flight messages may still be missing from the saved history.
- Use `codex_turn_send` with `mode: "fork"` to continue from an open conversation in a new thread. Use `mode: "resume"` for an idle thread. The bridge unsubscribes once turns and approvals finish.
- For code reviews, run Round 1 on the full baseline diff with `codex_review_start` (note: `instructions` is forwarded only when `targetType: "custom"`; for routine iterations, skip unrelated historical debt unless directly coupled to or broken by the change). After fixes, recheck on the idle review thread with `codex_turn_send` (`mode: "resume"`, `approvalHandling: "decline"`), sending only the incremental fix delta since the prior reviewed state and open findings under Issue Freeze.
- Forks and resumed threads inherit sandbox and reviewer settings. When reopening a saved thread, pass custom `writableRoots` and `networkAccess` again if the task depends on them.
- Check `codex_capabilities` for available connectors and macOS Computer Use. A turn with `useComputerUse: true` checks for an active `cua_repl` tool or the legacy `computer-use` skill before starting.
- For interactive approvals, use the persistent MCP server. When a turn (or a Codex-spawned subagent under it) returns `awaiting_approval`, show the operation or question to the user and relay their decision with `codex_approval_respond`. For internal subagent approvals owned by an active parent turn, `codex_approval_respond` with `waitTimeoutMs > 0` resumes waiting on the parent turn, while `waitTimeoutMs: 0` returns immediate physical acknowledgment (including `rootThreadId`/`rootTurnId`).

## MCP tools

| Tool | Purpose |
| :--- | :--- |
| `codex_capabilities` | Check `codex app-server` version, auth, `cua_repl` Computer Use readiness, loaded skills, MCP connectors, and Desktop sections. |
| `codex_thread_list` | Browse active or archived `Codex.app` threads (filter by `cwd`, `searchTerm`, `sectionId`, `cursor`) without session locks. |
| `codex_thread_read` | Read persisted turns, messages, commands, file changes, MCP calls, and observed `contextCompacted` flags of any thread without locking it. |
| `codex_turn_send` | Start a `"new"` thread, `"fork"` an open Desktop thread, or `"resume"` an idle thread (`sandbox`, `networkAccess`, `writableRoots`, `useComputerUse`, `approvalHandling`, 120s default wait window). Returns compact `running_in_background` progress on timeout, or full outputs plus `tokenUsage` and `contextCompacted` on terminal/approval states. |
| `codex_turn_status` | Poll an active background turn (`status: "running_in_background"`, 120s default wait window) until completion or approval; waits on local session notifications (zero extra history RPCs, safe for ephemeral threads), surfaces verified subagent approvals, and returns compact progress on intermediate timeouts. |
| `codex_pending_approvals` | Inspect queued command, file, permission, user-input, or MCP elicitation callbacks (thread/turn filters include verified descendant subagent requests). |
| `codex_approval_respond` | Send an explicit decision (`accept`, `acceptForSession`, `decline`, `cancel`) and continue waiting on the owning turn (120s default wait window; `0` returns physical acknowledgment immediately). |
| `codex_turn_interrupt` | Cancel a running Codex turn, wait briefly for terminal settlement (returning the observed status if settlement times out), and release the thread subscription once no active turns or approvals remain. |
| `codex_review_start` | Run Codex's native code reviewer (`review/start`, 120s default wait window) on uncommitted changes, branches, commits, or custom instructions (`instructions` applies only to `targetType: "custom"`). |
| `codex_thread_organize` | Rename threads, move threads across `Codex.app` sidebar sections, or archive/unarchive threads. |

## Sandbox examples

Give a read-only investigation network access so a command can reach the service.

```json
{
  "prompt": "Check the health endpoint and summarize any anomalies",
  "cwd": "/abs/path/to/repo",
  "sandbox": "read-only",
  "networkAccess": true,
  "approvalPolicy": "never",
  "approvalHandling": "decline"
}
```

If a diagnostic CLI needs to update its cache, use `workspace-write` and pass the absolute cache path in `writableRoots`. Extra roots are merged and deduplicated. The workspace itself also remains writable.

```json
{
  "prompt": "Run the internal status CLI and inspect the output",
  "cwd": "/abs/path/to/repo",
  "sandbox": "workspace-write",
  "networkAccess": true,
  "writableRoots": ["/Users/me/.cache/internal-cli"],
  "approvalPolicy": "never",
  "approvalHandling": "decline"
}
```

You can pass the same JSON payload to `node server/index.mjs call codex_turn_send '<json>'`. For one-shot calls, set an explicit `approvalHandling` value such as `"decline"`. Use the persistent MCP server for `"defer"`.

## Repository Layout

```text
codex-bridge/
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # Antigravity stdio MCP server definition
├── scripts/
│   ├── codex-bridge-mcp         # Portable POSIX Node launcher
│   ├── self-test.mjs            # Zero-dependency offline unit test suite (node --test)
│   └── e2e-sandbox-test.mjs     # Opt-in live E2E sandbox/network verification against codex app-server
├── server/
│   ├── app-server-client.mjs    # Stateful JSON-RPC 2.0 client & approval/turn state machine
│   ├── tools.mjs                # Tool schemas, input validation & handlers
│   └── index.mjs                # MCP stdio server + stateless one-shot CLI
├── rules/
│   └── AGENTS.md                # Always-on triggers for proactive collaboration offers
├── skills/
│   └── codex-collab/SKILL.md    # Collaboration workflow & triage instructions
├── agents/
│   └── codex-delegate.md        # Context-isolating coordinator subagent
└── assets/
    └── logo.svg                 # Plugin icon
```

## Local development and verification

On macOS, you can link a development checkout into the plugin directory to pick up local edits. Run the following from the repository root if the destination is unused.

```sh
mkdir -p "$HOME/.gemini/config/plugins"
ln -s "$PWD" "$HOME/.gemini/config/plugins/codex-bridge"
```

Run the offline tests and the plugin validator from the repository root.

```sh
node --test scripts/self-test.mjs
agy plugin validate --strict .
```

The optional live sandbox test uses your signed-in Codex account and requires network access.

```sh
CODEX_BRIDGE_E2E=1 node --test scripts/e2e-sandbox-test.mjs
```

The bridge uses the [Codex App Server](https://github.com/openai/codex) protocol and the [Google Antigravity plugin system](https://antigravity.google/docs/plugins).
