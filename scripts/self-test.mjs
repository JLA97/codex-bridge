#!/usr/bin/env node
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(PLUGIN_DIR, "server", "index.mjs");

test("connection isolation across delayed child exit and failed initialization", async () => {
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const origSpawn = childProcess.spawn;
  const children = [];
  let rejectInit = false;

  childProcess.spawn = () => {
    const child = new EventEmitter();
    children.push(child);
    const shouldReject = rejectInit;
    rejectInit = false;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(bytes, _enc, done) {
        const msg = JSON.parse(bytes.toString());
        if (msg.method === "initialize") {
          const reply = shouldReject
            ? { id: msg.id, error: { code: -32603, message: "fixture init failure" } }
            : { id: msg.id, result: { userAgent: "fixture", platformOs: "macos" } };
          queueMicrotask(() => child.stdout.write(`${JSON.stringify(reply)}\n`));
        }
        done();
      },
    });
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    return child;
  };
  syncBuiltinESMExports();

  try {
    const { CodexAppServerClient } = await import(
      `${pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href}?t=${Date.now()}`
    );

    const first = new CodexAppServerClient({ codexBin: "codex", idleShutdownMs: 0 });
    await first.ensureConnected();
    const old = first.child;
    first.close();
    await first.ensureConnected();
    const replacement = first.child;
    old.emit("exit", 0, null);
    assert.equal(first.child, replacement);
    assert.ok(first.serverInfo);
    first.close();

    const second = new CodexAppServerClient({ codexBin: "codex", idleShutdownMs: 0 });
    rejectInit = true;
    await assert.rejects(second.ensureConnected(), /fixture init failure/);
    assert.equal(children.at(-1).killed, true);
    assert.equal(second.child, null);
  } finally {
    childProcess.spawn = origSpawn;
    syncBuiltinESMExports();
    for (const c of children) {
      c.stdout.end();
      c.stderr.end();
      c.stdin.end();
    }
  }
});

test("CUA readiness check, fail-fast on broken cua_repl, fork inheritance, and approval safety", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // Broken CUA catalog -> ready=false & fail-fast + unsubscribe
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let unsubscribedThread = null;
    client.ensureConnected = async () => ({ codexHome: "/nonexistent" });
    client.safeUnsubscribe = async (tid) => {
      unsubscribedThread = tid;
    };
    client.request = async (method) => {
      switch (method) {
        case "getAuthStatus":
          return {};
        case "plugin/list":
          return {
            marketplaces: [
              {
                name: "openai-bundled",
                plugins: [
                  {
                    id: "unified-computer-use@openai-bundled",
                    name: "unified-computer-use",
                    installed: true,
                    enabled: true,
                  },
                ],
              },
            ],
          };
        case "skills/list":
          return { data: [{ skills: [] }] };
        case "mcpServerStatus/list":
          return { data: [{ name: "cua_repl", tools: {}, toolsError: "startup failure" }] };
        case "threadSection/list":
          return { data: [] };
        case "thread/start":
          return { thread: { id: "thr_cua_fail" }, cwd: process.cwd(), disabledPluginIds: [] };
        default:
          throw new Error(method);
      }
    };

    const caps = await executeTool(client, "codex_capabilities", {});
    assert.equal(caps.computerUse.ready, false);

    await assert.rejects(
      executeTool(client, "codex_turn_send", { prompt: "click", useComputerUse: true }),
      /not ready.*startup failure/i
    );
    assert.equal(unsubscribedThread, "thr_cua_fail");
  }

  // Approval validation, policy lock & legacy ReviewDecision mapping
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "thr_1" } };
      if (method === "turn/start") return { turn: { id: "turn_1" } };
      throw new Error(method);
    };

    await client.runTurn({
      mode: "resume",
      threadId: "thr_1",
      prompt: "first",
      approvalHandling: "defer",
      waitTimeoutMs: 5,
    });
    await client.runTurn({
      mode: "resume",
      threadId: "thr_1",
      prompt: "steer",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 5,
    });

    client._handleServerRequest(client.activeConn, {
      id: 301,
      method: "item/commandExecution/requestApproval",
      params: { kind: "humanCommand", threadId: "thr_1", turnId: "turn_1", itemId: "it_1" },
    });

    const pending = client._getPendingApprovalsForScope("thr_1", "turn_1");
    assert.equal(pending.length, 1);

    await assert.rejects(
      executeTool(client, "codex_approval_respond", { approvalId: pending[0].approvalId }),
      /Missing required argument 'decision'/
    );

    await assert.rejects(
      executeTool(client, "codex_approval_respond", {
        approvalId: pending[0].approvalId,
        decision: "acceptForSession",
        waitTimeoutMs: 0,
      }),
      /humanCommand checkpoint only accepts one-time decisions/
    );

    await executeTool(client, "codex_approval_respond", {
      approvalId: pending[0].approvalId,
      decision: "accept",
      waitTimeoutMs: 0,
    });
    assert.equal(sent.at(-1).result.decision, "accept");

    await assert.rejects(
      executeTool(client, "codex_turn_status", {
        threadId: "unknown",
        turnId: "unknown",
        waitTimeoutMs: 500,
      }),
      /not active in this bridge process/
    );
  }
});

test("MCP protocol negotiation, split Content-Length framing, and CLI guardrails", async () => {
  const codexHome = mkdtempSync(path.join(os.tmpdir(), "codex-bridge-test-"));
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  function openMcp() {
    const child = spawn(process.execPath, [SERVER_ENTRY, "--mcp"], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    const closed = once(child, "close");
    return {
      child,
      async finish() {
        child.stdin.end();
        const [code] = await closed;
        assert.equal(code, 0, err);
        return out;
      },
    };
  }

  try {
    // Unknown version negotiates to 2025-03-26
    {
      const { child, finish } = openMcp();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        })}\n`
      );
      const res = JSON.parse((await finish()).trim());
      assert.equal(res.result.protocolVersion, "2025-03-26");
    }

    // Split Content-Length prefix
    {
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
      const frame = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      const { child, finish } = openMcp();
      await once(child, "spawn");
      child.stdin.write(frame.slice(0, 6));
      await delay(50);
      child.stdin.write(frame.slice(6));
      const raw = await finish();
      assert.match(raw, /^Content-Length: \d+\r\n\r\n\{/);
    }
  } finally {
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test("Windows spawn spec resolution, PATH precedence, .cmd quoting, and env preservation", async () => {
  const { resolveCodexSpawnSpec, buildChildEnv } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );

  // 1. PATH takes precedence over APPDATA\npm fallback (e.g. nvm/scoop/native codex.exe)
  {
    const existing = new Set([
      "C:\\Tools\\Codex\\codex.exe",
      "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    ]);
    const spec = resolveCodexSpawnSpec(null, [], {
      platform: "win32",
      env: {
        PATH: '"C:\\Tools\\Codex";C:\\Users\\Alice\\AppData\\Roaming\\npm',
        APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
      },
      existsSync: (p) => existing.has(p),
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    });
    assert.equal(spec.command, "C:\\Tools\\Codex\\codex.exe");
    assert.deepEqual(spec.args, ["app-server", "--stdio"]);
    assert.equal(spec.displayBin, "C:\\Tools\\Codex\\codex.exe");
    assert.equal(spec.windowsVerbatimArguments, undefined);
  }

  // 2. npm codex.cmd on PATH resolves sibling codex.js and runs via node execPath
  {
    const npmDir = "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm";
    const cmdPath = `${npmDir}\\codex.cmd`;
    const jsPath = `${npmDir}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const existing = new Set([cmdPath, jsPath]);
    const spec = resolveCodexSpawnSpec(null, [], {
      platform: "win32",
      env: { PATH: npmDir, APPDATA: "C:\\Users\\Alice Smith\\AppData\\Roaming" },
      existsSync: (p) => existing.has(p),
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    });
    assert.equal(spec.command, "C:\\Program Files\\nodejs\\node.exe");
    assert.deepEqual(spec.args, [jsPath, "app-server", "--stdio"]);
    assert.equal(spec.displayBin, jsPath);
  }

  // 3. Fallback to APPDATA\npm codex.js when PATH does not contain codex
  {
    const jsPath =
      "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
    const existing = new Set([jsPath]);
    const spec = resolveCodexSpawnSpec(null, [], {
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      existsSync: (p) => existing.has(p),
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    });
    assert.equal(spec.command, "C:\\Program Files\\nodejs\\node.exe");
    assert.deepEqual(spec.args, [jsPath, "app-server", "--stdio"]);
  }

  // 4. .cmd fallback with spaces in path and args uses outer-quoted /s /c + windowsVerbatimArguments
  {
    const cmdPath = "C:\\Program Files\\Custom Codex\\codex.cmd";
    const existing = new Set([cmdPath]);
    const spec = resolveCodexSpawnSpec(cmdPath, ["--profile", "my work"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      existsSync: (p) => existing.has(p),
    });
    assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(spec.args, [
      "/d",
      "/s",
      "/c",
      '""C:\\Program Files\\Custom Codex\\codex.cmd" app-server --stdio --profile "my work""',
    ]);
    assert.equal(spec.windowsVerbatimArguments, true);
    assert.equal(spec.displayBin, cmdPath);
  }

  // 5. Missing backslash CODEX_BIN throws immediately
  assert.throws(
    () =>
      resolveCodexSpawnSpec("C:\\Missing\\codex.exe", [], {
        platform: "win32",
        env: {},
        existsSync: () => false,
      }),
    /Configured CODEX_BIN path does not exist/
  );

  // 6. buildChildEnv preserves Windows PATH without ':' splitting
  {
    const winPath = "C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Roaming\\npm";
    const env = buildChildEnv(
      { EXTRA_FLAG: "1" },
      { platform: "win32", env: { PATH: winPath } }
    );
    assert.equal(env.PATH, winPath);
    assert.equal(env.EXTRA_FLAG, "1");
  }
});

test("resolveTurnSandboxPolicy matrix, inheritance, merging, and path validation", async () => {
  const { resolveTurnSandboxPolicy, validateSandboxOverrideInputs } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );

  const posix = { platform: "darwin" };
  const win32 = { platform: "win32" };

  const baselineBySandboxMode = {
    "read-only": { type: "readOnly", networkAccess: false },
    "workspace-write": {
      type: "workspaceWrite",
      writableRoots: ["/opt/base"],
      networkAccess: true,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: false,
    },
    "danger-full-access": { type: "dangerFullAccess" },
  };

  // Full matrix: mode x explicit sandbox x networkAccess
  for (const mode of ["new", "fork", "resume"]) {
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
      const threadSandbox = baselineBySandboxMode[sandbox];
      for (const networkAccess of [undefined, true, false]) {
        if (sandbox === "danger-full-access" && networkAccess === false) {
          assert.throws(
            () => resolveTurnSandboxPolicy({ mode, sandbox, networkAccess, threadSandbox }, posix),
            /danger-full-access/i
          );
          continue;
        }

        const policy = resolveTurnSandboxPolicy(
          { mode, sandbox, networkAccess, threadSandbox },
          posix
        );

        if (networkAccess === undefined) {
          assert.equal(policy, undefined, `${mode}/${sandbox}/omitted should omit sandboxPolicy`);
        } else if (sandbox === "read-only") {
          assert.deepEqual(policy, { type: "readOnly", networkAccess });
        } else if (sandbox === "workspace-write") {
          assert.deepEqual(policy, {
            type: "workspaceWrite",
            writableRoots: ["/opt/base"],
            networkAccess,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: false,
          });
        } else {
          // danger-full-access + networkAccess=true omits sandboxPolicy cleanly
          assert.equal(policy, undefined);
        }
      }
    }
  }

  // Inherited fork/resume (sandbox omitted)
  for (const mode of ["fork", "resume"]) {
    // readOnly baseline stays readOnly when only networkAccess is passed
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        { mode, networkAccess: true, threadSandbox: { type: "readOnly", networkAccess: false } },
        posix
      ),
      { type: "readOnly", networkAccess: true }
    );
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        { mode, networkAccess: false, threadSandbox: { type: "readOnly", networkAccess: true } },
        posix
      ),
      { type: "readOnly", networkAccess: false }
    );
    assert.equal(
      resolveTurnSandboxPolicy(
        { mode, writableRoots: [], threadSandbox: { type: "readOnly", networkAccess: false } },
        posix
      ),
      undefined
    );
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        {
          mode,
          networkAccess: true,
          writableRoots: [],
          threadSandbox: { type: "readOnly", networkAccess: false },
        },
        posix
      ),
      { type: "readOnly", networkAccess: true }
    );
    assert.throws(
      () =>
        resolveTurnSandboxPolicy(
          {
            mode,
            writableRoots: ["/var/cache/cli"],
            threadSandbox: { type: "readOnly", networkAccess: false },
          },
          posix
        ),
      /writableRoots.*workspace-write/i
    );

    // workspaceWrite baseline preserves networkAccess/exclude flags and merges/dedupes writableRoots
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        {
          mode,
          writableRoots: ["/opt/existing/", "/var/cache/cli/", "/var/cache/cli"],
          threadSandbox: {
            type: "workspaceWrite",
            writableRoots: ["/opt/existing/"],
            networkAccess: true,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: true,
          },
        },
        posix
      ),
      {
        type: "workspaceWrite",
        writableRoots: ["/opt/existing/", "/var/cache/cli"],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      }
    );

    // externalSandbox maps boolean to "enabled" | "restricted" and rejects writableRoots
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        {
          mode,
          networkAccess: true,
          threadSandbox: { type: "externalSandbox", networkAccess: "restricted" },
        },
        posix
      ),
      { type: "externalSandbox", networkAccess: "enabled" }
    );
    assert.deepEqual(
      resolveTurnSandboxPolicy(
        {
          mode,
          networkAccess: false,
          threadSandbox: { type: "externalSandbox", networkAccess: "enabled" },
        },
        posix
      ),
      { type: "externalSandbox", networkAccess: "restricted" }
    );
    assert.throws(
      () =>
        resolveTurnSandboxPolicy(
          {
            mode,
            writableRoots: ["/var/cache/cli"],
            threadSandbox: { type: "externalSandbox", networkAccess: "restricted" },
          },
          posix
        ),
      /writableRoots.*workspace-write/i
    );

    // dangerFullAccess inherited
    assert.equal(
      resolveTurnSandboxPolicy(
        { mode, networkAccess: true, threadSandbox: { type: "dangerFullAccess" } },
        posix
      ),
      undefined
    );
    assert.throws(
      () =>
        resolveTurnSandboxPolicy(
          { mode, networkAccess: false, threadSandbox: { type: "dangerFullAccess" } },
          posix
        ),
      /dangerFullAccess/i
    );
    assert.throws(
      () =>
        resolveTurnSandboxPolicy(
          { mode, writableRoots: ["/tmp/x"], threadSandbox: { type: "dangerFullAccess" } },
          posix
        ),
      /writableRoots.*workspace-write/i
    );

    // Missing or unknown baseline fails fast instead of silently defaulting to workspaceWrite
    assert.throws(
      () => resolveTurnSandboxPolicy({ mode, networkAccess: true, threadSandbox: undefined }, posix),
      /did not return a baseline/i
    );
    assert.throws(
      () =>
        resolveTurnSandboxPolicy(
          { mode, networkAccess: true, threadSandbox: { type: "futureSandbox" } },
          posix
        ),
      /unsupported baseline sandbox policy type/i
    );
  }

  // Mismatch between explicit sandbox and threadInfo.sandbox fails fast (no silent fallback)
  assert.throws(
    () =>
      resolveTurnSandboxPolicy(
        {
          mode: "resume",
          sandbox: "workspace-write",
          networkAccess: true,
          threadSandbox: { type: "readOnly", networkAccess: false },
        },
        posix
      ),
    /requested sandbox 'workspace-write'.*baseline sandbox is 'readOnly'/i
  );

  // Input type, traversal, prototype, and path validation (POSIX)
  for (const badNetwork of ["true", 1, null, {}]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ networkAccess: badNetwork }, posix),
      /Invalid 'networkAccess'/
    );
  }
  for (const badSandbox of ["constructor", "toString", "__proto__", ["read-only"]]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ effectiveSandbox: badSandbox }, posix),
      /Unsupported sandbox mode/
    );
  }
  for (const badRoots of ["/tmp", null, 42, [123], [""], ["   "], ["rel/dir"], ["./dir"], ["~/cache"], ["/tmp/a\0b"]]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ writableRoots: badRoots }, posix),
      /Invalid (?:'writableRoots'|writableRoots\[0\])/
    );
  }
  for (const traversalPath of ["/tmp/..", "/private/var/../cache", "/cache/.."]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ writableRoots: [traversalPath] }, posix),
      /must not contain '\.\.'/
    );
  }

  // Windows absolute path validation, forward-slash UNC, device namespace rejection, and case-insensitive dedupe
  assert.deepEqual(
    resolveTurnSandboxPolicy(
      {
        mode: "new",
        sandbox: "workspace-write",
        writableRoots: [
          "C:/Cache/CLI/",
          "c:\\cache\\cli",
          "\\\\server\\share\\dir\\",
          "//server/share/dir2/",
        ],
        threadSandbox: {
          type: "workspaceWrite",
          writableRoots: ["C:\\Cache\\CLI"],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      },
      win32
    ),
    {
      type: "workspaceWrite",
      writableRoots: ["C:\\Cache\\CLI", "\\\\server\\share\\dir", "\\\\server\\share\\dir2"],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    }
  );
  for (const badWinPath of [
    "\\work",
    "\\\\server",
    "\\\\server\\",
    "C:relative",
    "~/cache",
    "\\\\.\\pipe\\test",
    "\\\\?\\C:\\folder",
    "//?/C:/folder",
    "\\\\?\\C:relative\\cache",
    "\\\\?\\UNC\\host",
  ]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ writableRoots: [badWinPath] }, win32),
      /Invalid writableRoots\[0\]/
    );
  }
  for (const badWinTraversal of ["C:\\cache\\..\\escape", "\\\\server\\.."]) {
    assert.throws(
      () => validateSandboxOverrideInputs({ writableRoots: [badWinTraversal] }, win32),
      /must not contain '\.\.'/
    );
  }
});

test("codex_turn_send runTurn sandboxPolicy wiring, pre-flight fail-fast, and unsubscribe cleanup", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // 1. Pre-flight failures happen before ensureConnected / thread RPCs
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let connected = false;
    let rpcCalled = false;
    client.ensureConnected = async () => {
      connected = true;
      return {};
    };
    client.request = async () => {
      rpcCalled = true;
      throw new Error("should not be called");
    };

    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        prompt: "check",
        sandbox: "read-only",
        writableRoots: ["/var/cache/cli"],
      }),
      /writableRoots.*workspace-write/i
    );
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        prompt: "check",
        sandbox: "danger-full-access",
        networkAccess: false,
      }),
      /danger-full-access/i
    );
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        prompt: "check",
        writableRoots: ["./relative"],
      }),
      /Invalid writableRoots\[0\]/
    );
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        prompt: "check",
        networkAccess: "yes",
      }),
      /Invalid 'networkAccess'/
    );
    assert.equal(connected, false);
    assert.equal(rpcCalled, false);
  }

  // 2. Omitting networkAccess & writableRoots omits sandboxPolicy completely (backward compat)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    client.ensureConnected = async () => ({});
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/start") {
        return { thread: { id: "thr_compat" }, sandbox: { type: "readOnly", networkAccess: false } };
      }
      if (method === "turn/start") {
        queueMicrotask(() => {
          client._handleNotification({
            method: "turn/completed",
            params: { threadId: "thr_compat", turn: { id: "turn_compat", status: "completed", items: [] } },
          });
        });
        return { turn: { id: "turn_compat" } };
      }
      throw new Error(method);
    };

    const res = await executeTool(client, "codex_turn_send", {
      prompt: "hi",
      sandbox: "read-only",
    });
    assert.equal(res.status, "completed");
    const turnStart = calls.find((c) => c.method === "turn/start");
    assert.equal("sandboxPolicy" in turnStart.params, false);
    assert.equal("sandboxPolicy" in res, false);
  }

  // 3. mode='new' read-only + networkAccess=true passes readOnly sandboxPolicy
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    client.ensureConnected = async () => ({});
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/start") {
        return { thread: { id: "thr_ro_net" }, sandbox: { type: "readOnly", networkAccess: false } };
      }
      if (method === "turn/start") {
        queueMicrotask(() => {
          client._handleNotification({
            method: "turn/completed",
            params: { threadId: "thr_ro_net", turn: { id: "turn_ro_net", status: "completed", items: [] } },
          });
        });
        return { turn: { id: "turn_ro_net" } };
      }
      throw new Error(method);
    };

    const res = await executeTool(client, "codex_turn_send", {
      prompt: "check health",
      sandbox: "read-only",
      networkAccess: true,
      approvalPolicy: "never",
      approvalHandling: "decline",
    });
    assert.equal(res.status, "completed");
    const threadStart = calls.find((c) => c.method === "thread/start");
    assert.equal(threadStart.params.sandbox, "read-only");
    const turnStart = calls.find((c) => c.method === "turn/start");
    assert.deepEqual(turnStart.params.sandboxPolicy, { type: "readOnly", networkAccess: true });
  }

  // 4. mode='resume' on readOnly thread with only networkAccess=true keeps readOnly
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    client.ensureConnected = async () => ({});
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/resume") {
        return {
          thread: { id: "thr_ro_resume", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
        };
      }
      if (method === "turn/start") {
        queueMicrotask(() => {
          client._handleNotification({
            method: "turn/completed",
            params: { threadId: "thr_ro_resume", turn: { id: "turn_2", status: "completed", items: [] } },
          });
        });
        return { turn: { id: "turn_2" } };
      }
      throw new Error(method);
    };

    const res = await executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_ro_resume",
      prompt: "probe network",
      networkAccess: true,
    });
    assert.equal(res.status, "completed");
    const resumeCall = calls.find((c) => c.method === "thread/resume");
    assert.equal("sandbox" in resumeCall.params, false);
    const turnStart = calls.find((c) => c.method === "turn/start");
    assert.deepEqual(turnStart.params.sandboxPolicy, { type: "readOnly", networkAccess: true });
  }

  // 5. mode='fork' workspaceWrite merges writableRoots and preserves existing flags
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    client.ensureConnected = async () => ({});
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/fork") {
        return {
          thread: { id: "thr_forked" },
          sandbox: {
            type: "workspaceWrite",
            writableRoots: ["/opt/tool-cache"],
            networkAccess: true,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: false,
          },
        };
      }
      if (method === "turn/start") {
        queueMicrotask(() => {
          client._handleNotification({
            method: "turn/completed",
            params: { threadId: "thr_forked", turn: { id: "turn_f1", status: "completed", items: [] } },
          });
        });
        return { turn: { id: "turn_f1" } };
      }
      throw new Error(method);
    };

    const res = await executeTool(client, "codex_turn_send", {
      mode: "fork",
      threadId: "thr_src",
      prompt: "run cli",
      writableRoots: ["/var/cache/cli/", "/opt/tool-cache"],
    });
    assert.equal(res.status, "completed");
    const turnStart = calls.find((c) => c.method === "turn/start");
    assert.deepEqual(turnStart.params.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: ["/opt/tool-cache", "/var/cache/cli"],
      networkAccess: true,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: false,
    });
  }

  // 6. Post-threadInfo failure (readOnly + writableRoots on resume) fails before metadata RPCs and unsubscribes
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    let unsubscribed = null;
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubscribed = tid;
    };
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/resume") {
        return {
          thread: { id: "thr_ro_conflict", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    };

    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        mode: "resume",
        threadId: "thr_ro_conflict",
        prompt: "write",
        title: "should not rename",
        writableRoots: ["/var/cache/cli"],
      }),
      /writableRoots.*workspace-write/i
    );
    assert.deepEqual(calls.map((c) => c.method), ["thread/resume"]);
    assert.equal(unsubscribed, "thr_ro_conflict");
  }

  // 7. Reject sandbox overrides when resuming an active turn (local tracker or server status='active')
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const calls = [];
    let unsubscribed = null;
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubscribed = tid;
    };
    client.request = async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/resume") {
        return {
          thread: { id: "thr_remote_active", status: { type: "active", activeFlags: [] } },
          sandbox: { type: "readOnly", networkAccess: false },
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    };

    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        mode: "resume",
        threadId: "thr_remote_active",
        prompt: "override while busy",
        networkAccess: true,
      }),
      /has an active turn/i
    );
    assert.deepEqual(calls.map((c) => c.method), ["thread/resume"]);
    assert.equal(unsubscribed, "thr_remote_active");

    // Local active turn fails before even calling thread/resume
    calls.length = 0;
    client._getOrCreateTracker("thr_local_active", "turn_busy", "defer");
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        mode: "resume",
        threadId: "thr_local_active",
        prompt: "override while locally busy",
        networkAccess: true,
      }),
      /has an active turn/i
    );
    assert.equal(calls.length, 0);
  }

  // 8. Concurrent resume race: paused request A with sandbox override must fail before turn/start if B starts a turn
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const turnStarts = [];
    let unblockTitle;
    let markTitleEntered;
    const titleWait = new Promise((r) => (unblockTitle = r));
    const titleEntered = new Promise((r) => (markTitleEntered = r));
    let unsubscribedCount = 0;

    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async () => {
      unsubscribedCount++;
    };
    client.request = async (method, params) => {
      if (method === "thread/resume") {
        return {
          thread: { id: "thr_race", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: true },
        };
      }
      if (method === "thread/name/set") {
        markTitleEntered();
        await titleWait;
        return {};
      }
      if (method === "turn/start") {
        turnStarts.push(params);
        client._handleNotification({
          method: "turn/started",
          params: { threadId: "thr_race", turn: { id: "turn_b" } },
        });
        return { turn: { id: "turn_b" } };
      }
      throw new Error(`unexpected RPC: ${method}`);
    };

    const reqA = executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_race",
      title: "slow rename",
      prompt: "needs network blocked",
      networkAccess: false,
      waitTimeoutMs: 5,
    });
    await titleEntered;

    const resB = await executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_race",
      prompt: "starts first",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 5,
    });
    assert.equal(resB.status, "running_in_background");

    unblockTitle();
    await assert.rejects(reqA, /has an active turn/i);
    assert.equal(turnStarts.length, 1);
    assert.equal(turnStarts[0].sandboxPolicy, undefined);
    assert.equal(unsubscribedCount, 0);
  }

  // 9. Failed request B must not wipe request A's pendingTurnPolicyByThread or unsubscribe while A's turn/start is in flight
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let unblockTurnStart;
    let markTurnStartEntered;
    const turnStartWait = new Promise((r) => (unblockTurnStart = r));
    const turnStartEntered = new Promise((r) => (markTurnStartEntered = r));
    let unsubscribedCount = 0;

    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async () => {
      unsubscribedCount++;
    };
    client.request = async (method) => {
      if (method === "thread/resume") {
        return {
          thread: { id: "thr_owner", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
        };
      }
      if (method === "turn/start") {
        markTurnStartEntered();
        await turnStartWait;
        queueMicrotask(() => {
          client._handleNotification({
            method: "turn/completed",
            params: { threadId: "thr_owner", turn: { id: "turn_a", status: "completed", items: [] } },
          });
        });
        return { turn: { id: "turn_a" } };
      }
      throw new Error(`unexpected RPC: ${method}`);
    };

    const reqA = executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_owner",
      prompt: "primary turn",
      approvalHandling: "decline",
      waitTimeoutMs: 500,
    });
    await turnStartEntered;

    // Request B attempts a sandbox override while A is in flight -> fails fast without touching A's policy or subscription
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        mode: "resume",
        threadId: "thr_owner",
        prompt: "conflicting override",
        writableRoots: ["/var/cache/cli"],
      }),
      /has an active turn/i
    );
    assert.equal(client.pendingTurnPolicyByThread.get("thr_owner"), "decline");
    assert.equal(unsubscribedCount, 0);

    // Even a non-override request B that fails mid-flight (e.g. bad useComputerUse) must not clobber A
    client.resolveComputerUseCapability = async () => ({
      ready: false,
      mode: null,
      enabledPlugins: [],
      cuaServer: null,
      skill: null,
    });
    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        mode: "resume",
        threadId: "thr_owner",
        prompt: "broken cua",
        useComputerUse: true,
      }),
      /Computer Use requested/i
    );
    assert.equal(client.pendingTurnPolicyByThread.get("thr_owner"), "decline");
    assert.equal(unsubscribedCount, 0);

    unblockTurnStart();
    const resA = await reqA;
    assert.equal(resA.status, "completed");
    assert.equal(unsubscribedCount, 1);
  }

  // 10. turn/start RPC rejection cleans up pending policy and unsubscribes when no other turn is active
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let unsubscribed = null;
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubscribed = tid;
    };
    client.request = async (method) => {
      if (method === "thread/start") {
        return { thread: { id: "thr_rpc_err" }, sandbox: { type: "readOnly", networkAccess: false } };
      }
      if (method === "turn/start") {
        throw new Error("[turn/start] simulated failure");
      }
      throw new Error(method);
    };

    await assert.rejects(
      executeTool(client, "codex_turn_send", {
        prompt: "fail on start",
        sandbox: "read-only",
        networkAccess: true,
      }),
      /simulated failure/
    );
    assert.equal(client.pendingTurnPolicyByThread.has("thr_rpc_err"), false);
    assert.equal(client._hasInFlightTurnStartForThread("thr_rpc_err"), false);
    assert.equal(unsubscribed, "thr_rpc_err");
  }
});
