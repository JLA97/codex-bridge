# Codex App Bridge

**English** · [简体中文](README.zh-CN.md)

**Send this prompt to your coding agent**

```text
Install Codex App Bridge in Antigravity so I can use Codex on this machine.
Check for Node.js 20+, the Antigravity CLI (agy), and Codex CLI 0.170+.
Run these commands and confirm codex-bridge is enabled.
Skip the first command if the plugin is already installed.

agy plugin install https://github.com/JLA97/codex-bridge
agy plugin list
```

Run `codex login` to sign in. Then open a new Antigravity session and try this prompt.

> Read the latest Codex conversation for this project. Tell me where we left off and which tests still need to run. Leave the files unchanged for now.

## Use cases

- **Catch up on a project** by reading the commands, file changes, and test results saved in a Codex desktop thread without resuming it.
- **Explore another approach** by forking an open thread. Codex keeps the original context and records the new discussion separately.
- **Review a branch** by asking Codex to check Antigravity’s changes against the base branch before you merge, then resume the review thread with only the incremental fix diff after updates.

## Architecture

```text
Antigravity ←─ MCP ─→ Codex App Bridge ←─ JSON-RPC ─→ codex app-server --stdio
```

Antigravity calls the bridge’s local MCP tools. The Node.js bridge communicates with Codex App Server over standard input and output using JSON-RPC 2.0.

Codex manages the threads and runs the tasks. The bridge tracks each turn and relays progress, approval requests, and results to Antigravity.

[Configuration and tools](docs/reference.md) · [Use Antigravity in Codex](https://github.com/JLA97/antigravity-bridge)

## Acknowledgements

Thanks to the [LINUX DO](https://linux.do/) community for sharing the ways you work with multiple coding agents. Your examples helped shape this project.

[MIT License](LICENSE)
