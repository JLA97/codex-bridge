# Codex App Bridge

[English](README.md) · **简体中文**

> 主战场在 Codex、想在 Codex 里调用本机 Antigravity？请看反向姐妹项目 **[Antigravity Bridge](https://github.com/JLA97/antigravity-bridge)**。

**把这段话发给你的 Agent**

```text
请在 Antigravity 里安装 Codex App Bridge，让 Antigravity 能调用本机的 Codex。
先检查 Node.js 20+、Antigravity CLI（agy）和 Codex CLI 0.170+。
用下面的命令安装并确认 codex-bridge 已启用。已安装时跳过第一条。

agy plugin install https://github.com/JLA97/codex-bridge
agy plugin list
```

首次使用时，运行 `codex login` 登录 Codex。然后新开一个 Antigravity 会话，试试这样说。

> 读一下这个项目最近一次 Codex 会话，告诉我上次做到了哪一步、还有哪些测试没跑。先别改文件。

## 使用场景

- 接手项目时，直接读取 Codex 桌面端会话中保存的命令、文件改动和测试结果，**了解上次的进展**，无需恢复会话。
- 想**尝试另一种方案**时，从正在使用的 Codex 会话分叉。新会话沿用原来的上下文，后续讨论单独保存。
- 合并前，请 Codex 对照基准分支**审查 Antigravity 提交的改动**；修复后回到原审查线程，**仅针对修复增量复查**。

## 基本架构

```text
Antigravity ←─ MCP ─→ Codex App Bridge ←─ JSON-RPC ─→ codex app-server --stdio
```

Antigravity 调用本机桥接服务提供的 MCP 工具。桥接服务用 Node.js 运行，通过标准输入输出与 Codex App Server 交换 JSON-RPC 2.0 消息。

Codex 负责管理会话和执行任务。桥接服务默认单次等待最长 120 秒（超时更短的 MCP 宿主可通过 `CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS` 调低），长任务执行中仅返回精简进度以避免上下文膨胀，并在完成或需要审批时把完整结果传回 Antigravity。

[配置与工具参考（英文）](docs/reference.md)

## 姐妹项目

- **[Antigravity Bridge](https://github.com/JLA97/antigravity-bridge)** — 反向桥接插件，用于在 Codex 中调用本机 Google Antigravity（`Codex → Antigravity`）。可按主开发环境任选其一，或两边同时安装，实现 Codex ↔ Antigravity 的双向跨模型独立 Review 与疑难排查。

## 致谢

感谢 [LINUX DO](https://linux.do/) 社区的朋友们分享多 Agent 协作的实践经验，给了这个项目很多启发。

[MIT 许可证](LICENSE)
