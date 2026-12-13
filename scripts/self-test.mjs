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
      waitTimeoutMs: 1000,
    });
    await titleEntered;

    const resB = await executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_race",
      prompt: "starts first",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 1000,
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
      waitTimeoutMs: 1000,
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

test("tokenUsage normalization, strict active telemetry routing, compaction semantics, and codex_thread_read", async () => {
  const { CodexAppServerClient, normalizeThreadTokenUsage } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // 1. Pure normalization & edge-case matrix
  assert.equal(normalizeThreadTokenUsage(null), null);
  assert.equal(normalizeThreadTokenUsage({}), null);
  assert.deepEqual(
    normalizeThreadTokenUsage({
      modelContextWindow: 258400,
      last: {
        inputTokens: 21710,
        cachedInputTokens: 5888,
        cacheWriteInputTokens: 0,
        outputTokens: 264,
        reasoningOutputTokens: 178,
        totalTokens: 21974,
      },
      total: {
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 120,
      },
    }),
    {
      contextWindow: 258400,
      contextTokens: 21974,
      contextUsageRatio: 0.085,
      lastCacheHitRate: 0.2712,
      totalCacheHitRate: 0,
      last: {
        inputTokens: 21710,
        cachedInputTokens: 5888,
        cacheWriteInputTokens: 0,
        outputTokens: 264,
        reasoningOutputTokens: 178,
        totalTokens: 21974,
      },
      total: {
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 120,
      },
    }
  );

  // Edge cases: ratio > 1 allowed; zero denominator, cached > input, negative/non-finite -> null
  {
    const overWindow = normalizeThreadTokenUsage({
      modelContextWindow: 200000,
      last: { inputTokens: 0, cachedInputTokens: 0, totalTokens: 250000 },
      total: { inputTokens: 100, cachedInputTokens: 150, totalTokens: 150 },
    });
    assert.equal(overWindow.contextUsageRatio, 1.25);
    assert.equal(overWindow.lastCacheHitRate, null);
    assert.equal(overWindow.totalCacheHitRate, null);

    const invalid = normalizeThreadTokenUsage({
      modelContextWindow: 0,
      last: {
        inputTokens: -5,
        cachedInputTokens: Number.NaN,
        outputTokens: Number.POSITIVE_INFINITY,
        totalTokens: "100",
      },
      total: {
        inputTokens: 50,
        cachedInputTokens: -1,
        totalTokens: 60,
      },
    });
    assert.equal(invalid.contextWindow, null);
    assert.equal(invalid.contextTokens, null);
    assert.equal(invalid.contextUsageRatio, null);
    assert.equal(invalid.last, null);
    assert.equal(invalid.totalCacheHitRate, null);
    assert.equal(invalid.total.inputTokens, 50);
    assert.equal(invalid.total.cachedInputTokens, null);
  }

  // 2. Full sequence: historical replay -> new turn -> 2 token updates -> background poll -> compaction completed -> terminal
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let unsubscribedCount = 0;
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async () => {
      unsubscribedCount++;
    };
    client.request = async (method) => {
      if (method === "thread/resume") {
        // Simulate cold resume replaying an older turn's tokenUsage before the new turn starts
        client._handleNotification({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thr_tel",
            turnId: "turn_old",
            tokenUsage: {
              modelContextWindow: 200000,
              last: { inputTokens: 90000, cachedInputTokens: 0, totalTokens: 95000 },
              total: { inputTokens: 90000, cachedInputTokens: 0, totalTokens: 95000 },
            },
          },
        });
        // Missing turnId / threadId notifications must also be ignored
        client._handleNotification({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thr_tel",
            tokenUsage: { modelContextWindow: 200000, last: { totalTokens: 99999 } },
          },
        });
        client._handleNotification({
          method: "thread/compacted",
          params: { threadId: "thr_tel", turnId: "turn_old" },
        });
        return { thread: { id: "thr_tel", status: { type: "idle" } } };
      }
      if (method === "turn/start") {
        client._handleNotification({
          method: "turn/started",
          params: { threadId: "thr_tel", turn: { id: "turn_new" } },
        });
        client._handleNotification({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thr_tel",
            turnId: "turn_new",
            tokenUsage: {
              modelContextWindow: 200000,
              last: { inputTokens: 40000, cachedInputTokens: 30000, outputTokens: 500, totalTokens: 40500 },
              total: { inputTokens: 130000, cachedInputTokens: 30000, outputTokens: 5500, totalTokens: 135500 },
            },
          },
        });
        // Missing turnId while turn_new is active must still be rejected by exact lookup
        client._handleNotification({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thr_tel",
            tokenUsage: {
              modelContextWindow: 200000,
              last: { inputTokens: 1, cachedInputTokens: 1, totalTokens: 1 },
            },
          },
        });
        return { turn: { id: "turn_new" } };
      }
      throw new Error(method);
    };

    const bgRes = await executeTool(client, "codex_turn_send", {
      mode: "resume",
      threadId: "thr_tel",
      prompt: "continue task",
      waitTimeoutMs: 1000,
    });
    assert.equal(bgRes.status, "running_in_background");
    assert.equal(client.turns.has("thr_tel:turn_old"), false);
    assert.equal(bgRes.tokenUsage.contextTokens, 40500);
    assert.equal(bgRes.tokenUsage.contextUsageRatio, 0.2025);
    assert.equal(bgRes.tokenUsage.lastCacheHitRate, 0.75);
    assert.equal(bgRes.contextCompacted, false);

    // Compaction started alone must NOT mark contextCompacted=true
    client._handleNotification({
      method: "item/started",
      params: { threadId: "thr_tel", turnId: "turn_new", item: { type: "contextCompaction", id: "cmp_1" } },
    });
    const midPoll = await executeTool(client, "codex_turn_status", {
      threadId: "thr_tel",
      turnId: "turn_new",
      waitTimeoutMs: 500,
    });
    assert.equal(midPoll.status, "running_in_background");
    assert.equal(midPoll.contextCompacted, false);

    // Second usage snapshot + completed compaction + turn completion
    queueMicrotask(() => {
      client._handleNotification({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thr_tel",
          turnId: "turn_new",
          tokenUsage: {
            modelContextWindow: 200000,
            last: { inputTokens: 50000, cachedInputTokens: 45000, outputTokens: 1000, totalTokens: 51000 },
            total: { inputTokens: 180000, cachedInputTokens: 75000, outputTokens: 6500, totalTokens: 186500 },
          },
        },
      });
      client._handleNotification({
        method: "item/completed",
        params: { threadId: "thr_tel", turnId: "turn_new", item: { type: "contextCompaction", id: "cmp_1" } },
      });
      client._handleNotification({
        method: "turn/completed",
        params: { threadId: "thr_tel", turn: { id: "turn_new", status: "completed", items: [] } },
      });
    });

    const finalRes = await executeTool(client, "codex_turn_status", {
      threadId: "thr_tel",
      turnId: "turn_new",
      waitTimeoutMs: 500,
    });
    assert.equal(finalRes.status, "completed");
    assert.equal(finalRes.tokenUsage.contextTokens, 51000);
    assert.equal(finalRes.tokenUsage.contextUsageRatio, 0.255);
    assert.equal(finalRes.tokenUsage.lastCacheHitRate, 0.9);
    assert.equal(finalRes.tokenUsage.totalCacheHitRate, 0.4167);
    assert.equal(finalRes.contextCompacted, true);
    assert.equal(unsubscribedCount, 1);

    // Post-terminal replay targeting completed turn_new must not mutate stored summary
    client._handleNotification({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thr_tel",
        turnId: "turn_new",
        tokenUsage: {
          modelContextWindow: 200000,
          last: { inputTokens: 1, cachedInputTokens: 0, totalTokens: 1 },
        },
      },
    });
    assert.equal(client.turns.get("thr_tel:turn_new").latestTokenUsage.contextTokens, 51000);
  }

  // 3. Compaction started then interrupted stays false; completed then interrupted stays true;
  //    legacy thread/compacted sets true; older server with no telemetry returns null / false
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({});
    let seq = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: `thr_c_${++seq}` } };
      if (method === "turn/start") return { turn: { id: `turn_c_${seq}` } };
      throw new Error(method);
    };

    // (a) Started compaction then interrupted -> contextCompacted === false
    const pAbort = client.runTurn({ prompt: "abort during compact", waitTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    client._handleNotification({
      method: "item/started",
      params: { threadId: "thr_c_1", turnId: "turn_c_1", item: { type: "contextCompaction", id: "cmp_a" } },
    });
    client._handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thr_c_1",
        turn: {
          id: "turn_c_1",
          status: "interrupted",
          items: [{ type: "contextCompaction", id: "cmp_a" }],
        },
      },
    });
    const rAbort = await pAbort;
    assert.equal(rAbort.status, "interrupted");
    assert.equal(rAbort.contextCompacted, false);
    assert.equal(rAbort.tokenUsage, null);

    // (b) Completed compaction then interrupted later in same turn -> contextCompacted stays true
    const pDoneThenAbort = client.runTurn({ prompt: "compact then abort", waitTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_c_2", turnId: "turn_c_2", item: { type: "contextCompaction", id: "cmp_b" } },
    });
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "thr_c_2", turn: { id: "turn_c_2", status: "interrupted", items: [] } },
    });
    const rDoneThenAbort = await pDoneThenAbort;
    assert.equal(rDoneThenAbort.status, "interrupted");
    assert.equal(rDoneThenAbort.contextCompacted, true);

    // (c) Legacy thread/compacted notification -> contextCompacted === true
    const pLegacy = client.runTurn({ prompt: "legacy compact", waitTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    client._handleNotification({
      method: "thread/compacted",
      params: { threadId: "thr_c_3", turnId: "turn_c_3" },
    });
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "thr_c_3", turn: { id: "turn_c_3", status: "completed", items: [] } },
    });
    const rLegacy = await pLegacy;
    assert.equal(rLegacy.status, "completed");
    assert.equal(rLegacy.contextCompacted, true);

    // (d) Terminal turn/completed carries completed contextCompaction item without prior item/completed
    const pTerminalItem = client.runTurn({ prompt: "terminal compact item", waitTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    client._handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thr_c_4",
        turn: {
          id: "turn_c_4",
          status: "completed",
          items: [{ type: "contextCompaction", id: "cmp_d" }],
        },
      },
    });
    const rTerminalItem = await pTerminalItem;
    assert.equal(rTerminalItem.contextCompacted, true);

    // (e) Older server with no telemetry or compaction
    const pPlain = client.runTurn({ prompt: "plain", waitTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "thr_c_5", turn: { id: "turn_c_5", status: "completed", items: [] } },
    });
    const rPlain = await pPlain;
    assert.equal(rPlain.tokenUsage, null);
    assert.equal(rPlain.contextCompacted, false);
  }

  // 4. Strict compaction item & terminal-replay guardrails + awaiting_approval telemetry snapshot
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let unsubscribedThreads = [];
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubscribedThreads.push(tid);
      client.subscribedThreads.delete(tid);
    };
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_strict" } };
      if (method === "turn/start") return { turn: { id: "turn_live" } };
      throw new Error(method);
    };

    const pLive = executeTool(client, "codex_turn_send", {
      prompt: "guarded turn",
      approvalHandling: "defer",
      waitTimeoutMs: 1000,
    });
    await new Promise((r) => setTimeout(r, 10));

    // (a) Orphan contextCompaction item/started and item/completed with old turnId must not create trackers or block unsubscribe
    client._handleNotification({
      method: "item/started",
      params: { threadId: "thr_strict", turnId: "turn_old", item: { type: "contextCompaction", id: "cmp_old1" } },
    });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_strict", turnId: "turn_old", item: { type: "contextCompaction", id: "cmp_old2" } },
    });
    assert.equal(client.turns.has("thr_strict:turn_old"), false);

    // (b) Missing turnId on contextCompaction item/completed must not flip active turn
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_strict", item: { type: "contextCompaction", id: "cmp_noid" } },
    });
    assert.equal(client.turns.get("thr_strict:turn_live").contextCompacted, false);

    // (c) awaiting_approval returns latest tokenUsage snapshot observed so far
    client._handleNotification({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thr_strict",
        turnId: "turn_live",
        tokenUsage: {
          modelContextWindow: 200000,
          last: { inputTokens: 60000, cachedInputTokens: 48000, outputTokens: 1000, totalTokens: 61000 },
          total: { inputTokens: 60000, cachedInputTokens: 48000, outputTokens: 1000, totalTokens: 61000 },
        },
      },
    });
    client._handleServerRequest(client.activeConn, {
      id: 901,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_strict", turnId: "turn_live", itemId: "cmd_1", command: "npm test" },
    });
    const approvalRes = await pLive;
    assert.equal(approvalRes.status, "awaiting_approval");
    assert.equal(approvalRes.tokenUsage.contextUsageRatio, 0.305);
    assert.equal(approvalRes.tokenUsage.lastCacheHitRate, 0.8);
    assert.equal(approvalRes.contextCompacted, false);

    // Clear pending approval so unsubscribe check works after completion
    client.pendingApprovals.clear();

    // (d) turn/completed missing turn.id must not flip active turn's compaction flag
    client._handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thr_strict",
        turn: { status: "completed", items: [{ type: "contextCompaction", id: "cmp_noturnid" }] },
      },
    });
    assert.equal(client.turns.get("thr_strict:turn_live").contextCompacted, false);
    assert.equal(unsubscribedThreads.includes("thr_strict"), true);

    // (e) Late item/completed(contextCompaction) and duplicate turn/completed after terminal must not flip flag
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_strict", turnId: "turn_live", item: { type: "contextCompaction", id: "cmp_late" } },
    });
    client._handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thr_strict",
        turn: { id: "turn_live", status: "completed", items: [{ type: "contextCompaction", id: "cmp_dup" }] },
      },
    });
    assert.equal(client.turns.get("thr_strict:turn_live").contextCompacted, false);
  }

  // 5. turn/completed with missing status does not confirm compaction, whereas early completed turn/completed before turn/start resolves does
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({});
    let step = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: `thr_tc_${++step}` } };
      if (method === "turn/start") {
        if (step === 1) {
          queueMicrotask(() => {
            client._handleNotification({
              method: "turn/completed",
              params: {
                threadId: "thr_tc_1",
                turn: { id: "turn_tc_1", items: [{ type: "contextCompaction", id: "cmp_nostatus" }] },
              },
            });
          });
          return { turn: { id: "turn_tc_1" } };
        }
        // Step 2: valid turn/completed arrives synchronously before turn/start resolves
        client._handleNotification({
          method: "turn/completed",
          params: {
            threadId: "thr_tc_2",
            turn: {
              id: "turn_tc_2",
              status: "completed",
              items: [{ type: "contextCompaction", id: "cmp_early" }],
            },
          },
        });
        return { turn: { id: "turn_tc_2" } };
      }
      throw new Error(method);
    };

    const resMissingStatus = await client.runTurn({ prompt: "missing status", waitTimeoutMs: 500 });
    assert.equal(resMissingStatus.status, "completed");
    assert.equal(resMissingStatus.contextCompacted, false);

    const resEarlyComplete = await client.runTurn({ prompt: "early complete", waitTimeoutMs: 500 });
    assert.equal(resEarlyComplete.status, "completed");
    assert.equal(resEarlyComplete.contextCompacted, true);
  }

  // 6. codex_thread_read surfaces contextCompacted across 'full' (including interrupted turn) and 'summary' views
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.request = async (method, params) => {
      if (method === "thread/read") {
        return { thread: { id: params.threadId, name: "Telemetry Thread" } };
      }
      if (method === "thread/turns/list") {
        if (params.itemsView === "summary") {
          return {
            data: [
              { id: "turn_3", status: "interrupted", items: [{ type: "agentMessage", text: "stopped" }] },
              { id: "turn_2", status: "completed", items: [{ type: "agentMessage", text: "done" }] },
              { id: "turn_1", status: "completed", items: [{ type: "agentMessage", text: "first" }] },
            ],
            nextCursor: null,
          };
        }
        return {
          data: [
            {
              id: "turn_3",
              status: "interrupted",
              items: [
                { type: "contextCompaction", id: "cmp_int" },
                { type: "agentMessage", text: "stopped" },
              ],
            },
            { id: "turn_2", status: "completed", items: [{ type: "agentMessage", text: "done" }] },
            {
              id: "turn_1",
              status: "completed",
              items: [
                { type: "contextCompaction", id: "cmp_hist" },
                { type: "agentMessage", text: "first" },
              ],
            },
          ],
          nextCursor: null,
        };
      }
      throw new Error(method);
    };

    const fullRead = await executeTool(client, "codex_thread_read", {
      threadId: "thr_read",
      itemsView: "full",
    });
    assert.equal(fullRead.turns[0].id, "turn_1");
    assert.equal(fullRead.turns[0].contextCompacted, true);
    assert.equal(fullRead.turns[1].id, "turn_2");
    assert.equal(fullRead.turns[1].contextCompacted, false);
    assert.equal(fullRead.turns[2].id, "turn_3");
    assert.equal(fullRead.turns[2].status, "interrupted");
    assert.equal(fullRead.turns[2].contextCompacted, true);

    const summaryRead = await executeTool(client, "codex_thread_read", {
      threadId: "thr_read",
      itemsView: "summary",
    });
    assert.equal(summaryRead.turns[0].contextCompacted, false);
    assert.equal(summaryRead.turns[1].contextCompacted, false);
    assert.equal(summaryRead.turns[2].contextCompacted, false);
  }
});

test("runReview reconciles orphan turn/started IDs, supports exitedReviewMode fallback, and allows clean resume", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // 1. Live 0.172.0 shape: enteredReviewMode(T1) + orphan turn/started(T2) + exitedReviewMode(T1) + agentMessage(T1) + turn/completed(T1)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({ codexBin: "mock" });
    const unsubscribed = [];
    client.safeUnsubscribe = async (threadId) => {
      unsubscribed.push(threadId);
      client.subscribedThreads.delete(threadId);
    };

    let resumeTurnSent = null;
    client.request = async (method, params) => {
      if (method === "thread/start") {
        return {
          thread: { id: "thr_rev_1", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
          model: "gpt-mock",
          cwd: params.cwd,
        };
      }
      if (method === "review/start") {
        queueMicrotask(() => {
          client._handleNotification({
            method: "item/completed",
            params: {
              threadId: "thr_rev_1",
              turnId: "turn_rev_1",
              item: { type: "enteredReviewMode", id: "item_enter", review: "changes" },
            },
          });
          client._handleNotification({
            method: "turn/started",
            params: {
              threadId: "thr_rev_1",
              turn: { id: "turn_orphan_internal", status: "inProgress" },
            },
          });
          client._handleNotification({
            method: "item/completed",
            params: {
              threadId: "thr_rev_1",
              turnId: "turn_rev_1",
              item: { type: "exitedReviewMode", id: "item_exit", review: "LGTM" },
            },
          });
          client._handleNotification({
            method: "item/completed",
            params: {
              threadId: "thr_rev_1",
              turnId: "turn_rev_1",
              item: { type: "agentMessage", id: "msg_final", text: "LGTM" },
            },
          });
          client._handleNotification({
            method: "turn/completed",
            params: {
              threadId: "thr_rev_1",
              turn: { id: "turn_rev_1", status: "completed", items: [] },
            },
          });
        });
        return { reviewThreadId: "thr_rev_1", turn: { id: "turn_rev_1" } };
      }
      if (method === "thread/resume") {
        return {
          thread: { id: params.threadId, status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
          model: "gpt-mock",
          cwd: "/tmp/repo",
        };
      }
      if (method === "turn/start") {
        resumeTurnSent = params;
        queueMicrotask(() => {
          client._handleNotification({
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId: "turn_recheck_2",
              item: { type: "agentMessage", id: "msg_recheck", text: "Recheck passed" },
            },
          });
          client._handleNotification({
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turn: { id: "turn_recheck_2", status: "completed", items: [] },
            },
          });
        });
        return { turn: { id: "turn_recheck_2" } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const rev = await client.runReview({ cwd: "/tmp/repo", waitTimeoutMs: 500 });
    assert.equal(rev.status, "completed");
    assert.equal(rev.assistantResponse, "LGTM"); // No duplication between exitedReviewMode and agentMessage
    assert.equal(client.turns.has("thr_rev_1:turn_orphan_internal"), false);
    assert.equal(client._hasActiveTurnForThread("thr_rev_1"), false);
    assert.deepEqual(unsubscribed, ["thr_rev_1"]);

    // Resuming the completed review thread with a sandbox override must not be blocked by an orphan turn
    const recheck = await client.runTurn({
      mode: "resume",
      threadId: rev.reviewThreadId,
      prompt: "Recheck fix delta only",
      networkAccess: true,
      approvalHandling: "decline",
      waitTimeoutMs: 500,
    });
    assert.equal(recheck.status, "completed");
    assert.equal(recheck.assistantResponse, "Recheck passed");
    assert.deepEqual(resumeTurnSent.sandboxPolicy, { type: "readOnly", networkAccess: true });
  }

  // 2. Race: orphan turn/started arrives BEFORE review/start resolves, and only exitedReviewMode carries verdict
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({ codexBin: "mock" });
    const unsubscribed = [];
    client.safeUnsubscribe = async (threadId) => {
      unsubscribed.push(threadId);
      client.subscribedThreads.delete(threadId);
    };

    client.request = async (method, params) => {
      if (method === "thread/start") {
        return {
          thread: { id: "thr_rev_2", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
          model: "gpt-mock",
          cwd: params.cwd,
        };
      }
      if (method === "review/start") {
        // Emit orphan turn/started AND early completion before review/start resolves
        client._handleNotification({
          method: "turn/started",
          params: {
            threadId: "thr_rev_2",
            turn: { id: "turn_early_orphan", status: "inProgress" },
          },
        });
        client._handleNotification({
          method: "item/completed",
          params: {
            threadId: "thr_rev_2",
            turnId: "turn_rev_2",
            item: { type: "exitedReviewMode", id: "item_exit_only", review: "Finding #1: null deref" },
          },
        });
        client._handleNotification({
          method: "turn/completed",
          params: {
            threadId: "thr_rev_2",
            turn: { id: "turn_rev_2", status: "completed", items: [] },
          },
        });
        return { reviewThreadId: "thr_rev_2", turn: { id: "turn_rev_2" } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const rev = await client.runReview({ cwd: "/tmp/repo", waitTimeoutMs: 500 });
    assert.equal(rev.status, "completed");
    assert.equal(rev.assistantResponse, "Finding #1: null deref");
    assert.equal(client.turns.has("thr_rev_2:turn_early_orphan"), false);
    assert.equal(client._hasActiveTurnForThread("thr_rev_2"), false);
    assert.deepEqual(unsubscribed, ["thr_rev_2"]);
  }

  // 3. codex_thread_read falls back to exitedReviewMode when no agentMessage exists, without duplicating when both exist
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.request = async (method, params) => {
      if (method === "thread/read") {
        return { thread: { id: params.threadId, name: "Review History" } };
      }
      if (method === "thread/turns/list") {
        return {
          data: [
            {
              id: "turn_both",
              status: "completed",
              items: [
                { type: "exitedReviewMode", review: "Same verdict" },
                { type: "agentMessage", text: "Same verdict" },
              ],
            },
            {
              id: "turn_exit_only",
              status: "completed",
              items: [{ type: "exitedReviewMode", review: "Only exit review verdict" }],
            },
          ],
          nextCursor: null,
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const readRes = await executeTool(client, "codex_thread_read", {
      threadId: "thr_hist_rev",
      itemsView: "full",
    });
    assert.deepEqual(readRes.turns[0].messages, [
      { role: "assistant", text: "Only exit review verdict" },
    ]);
    assert.deepEqual(readRes.turns[1].messages, [
      { role: "assistant", text: "Same verdict" },
    ]);
  }

  // 4. Orphan reconciliation preserves a notification-created tracker that already captured real turn activity
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client._handleNotification({
      method: "turn/started",
      params: {
        threadId: "thr_overlap",
        turn: { id: "turn_real_pending", status: "inProgress" },
      },
    });
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_overlap",
        turnId: "turn_real_pending",
        item: { type: "agentMessage", id: "msg_real", text: "Captured real output" },
      },
    });
    client._handleNotification({
      method: "turn/started",
      params: {
        threadId: "thr_overlap",
        turn: { id: "turn_empty_orphan", status: "inProgress" },
      },
    });
    client._getOrCreateTracker("thr_overlap", "turn_review", "decline", {
      isReviewTurn: true,
      fromNotificationOnly: false,
    });
    client._reconcileOrphanReviewTurnTrackers("thr_overlap", "turn_review");
    assert.equal(client.turns.has("thr_overlap:turn_empty_orphan"), false);
    assert.equal(client.turns.has("thr_overlap:turn_real_pending"), true);
    assert.equal(
      client.turns.get("thr_overlap:turn_real_pending").getAssistantText(),
      "Captured real output"
    );
  }
});

test("default waitTimeoutMs single source, env override bounds, argument validation, and compact running_in_background payload", async () => {
  const {
    BUILTIN_DEFAULT_WAIT_TIMEOUT_MS,
    CodexAppServerClient,
    DEFAULT_WAIT_TIMEOUTS,
    MAX_WAIT_TIMEOUT_MS,
    WAIT_TIMEOUT_ENV_VAR,
    WAIT_TIMEOUT_LIMITS,
    parseDefaultWaitTimeoutEnv,
    resolveDefaultWaitTimeoutMs,
  } = await import(pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href);
  const { TOOL_DEFINITIONS, executeTool, validateToolArgs } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // 1. Default single source (120_000) aligns across constants and schema definitions
  assert.equal(MAX_WAIT_TIMEOUT_MS, 120_000);
  assert.equal(BUILTIN_DEFAULT_WAIT_TIMEOUT_MS, 120_000);
  for (const toolName of [
    "codex_turn_send",
    "codex_turn_status",
    "codex_approval_respond",
    "codex_review_start",
  ]) {
    const def = TOOL_DEFINITIONS.find((t) => t.name === toolName);
    assert.ok(def, `Missing definition for ${toolName}`);
    const prop = def.inputSchema.properties.waitTimeoutMs;
    assert.equal(prop.minimum, WAIT_TIMEOUT_LIMITS[toolName].min);
    assert.equal(prop.maximum, WAIT_TIMEOUT_LIMITS[toolName].max);
    assert.equal(prop.default, DEFAULT_WAIT_TIMEOUTS[toolName]);
  }

  // 2. Env var parsing & per-tool floor/ceiling clamping matrix
  const matrix = [
    { raw: undefined, expected: [120_000, 120_000, 120_000, 120_000], warn: false },
    { raw: " 000500 ", expected: [1_000, 500, 500, 1_000], warn: false },
    { raw: "0", expected: [1_000, 500, 0, 1_000], warn: false },
    { raw: "499", expected: [1_000, 500, 499, 1_000], warn: false },
    { raw: "500", expected: [1_000, 500, 500, 1_000], warn: false },
    { raw: "999", expected: [1_000, 999, 999, 1_000], warn: false },
    { raw: "1000", expected: [1_000, 1_000, 1_000, 1_000], warn: false },
    { raw: "120000", expected: [120_000, 120_000, 120_000, 120_000], warn: false },
    { raw: "120001", expected: [120_000, 120_000, 120_000, 120_000], warn: false },
  ];
  const toolOrder = [
    "codex_turn_send",
    "codex_turn_status",
    "codex_approval_respond",
    "codex_review_start",
  ];
  for (const row of matrix) {
    const env = row.raw === undefined ? {} : { [WAIT_TIMEOUT_ENV_VAR]: row.raw };
    const warnings = [];
    const parsed = parseDefaultWaitTimeoutEnv(env, { warn: (w) => warnings.push(w) });
    assert.equal(warnings.length, row.warn ? 1 : 0);
    assert.equal(parsed.warning, null);
    assert.deepEqual(
      toolOrder.map((t) => resolveDefaultWaitTimeoutMs(t, env)),
      row.expected,
      `Mismatch for raw=${JSON.stringify(row.raw)}`
    );
  }

  for (const bad of ["", "   ", "-1", "+1", "1.5", "1e3", "0x10", "junk", "9007199254740992"]) {
    const warnings = [];
    const parsed = parseDefaultWaitTimeoutEnv(
      { [WAIT_TIMEOUT_ENV_VAR]: bad },
      { warn: (w) => warnings.push(w) }
    );
    assert.equal(parsed.value, 120_000, `Expected fallback for ${JSON.stringify(bad)}`);
    assert.equal(warnings.length, 1, `Expected 1 warning for ${JSON.stringify(bad)}`);
    assert.ok(parsed.warning, `Expected warning string for ${JSON.stringify(bad)}`);
  }

  // 3. Fresh subprocess startup respects CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS and keeps stdout clean JSON on invalid env
  const runToolsSubprocess = (envOverrides) =>
    new Promise((resolve, reject) => {
      const env = { ...process.env };
      delete env[WAIT_TIMEOUT_ENV_VAR];
      Object.assign(env, envOverrides);
      const child = spawn(process.execPath, [path.join(PLUGIN_DIR, "server", "index.mjs"), "tools"], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.stderr.on("data", (d) => (err += d.toString("utf8")));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, out, err }));
    });

  {
    const res = await runToolsSubprocess({ [WAIT_TIMEOUT_ENV_VAR]: "30000" });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.err.trim(), "");
    const defs = JSON.parse(res.out);
    for (const toolName of toolOrder) {
      const def = defs.find((t) => t.name === toolName);
      assert.equal(def.inputSchema.properties.waitTimeoutMs.default, 30_000);
    }
  }
  {
    const res = await runToolsSubprocess({ [WAIT_TIMEOUT_ENV_VAR]: "0" });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.err.trim(), "");
    const defs = JSON.parse(res.out);
    assert.deepEqual(
      toolOrder.map((t) => defs.find((d) => d.name === t).inputSchema.properties.waitTimeoutMs.default),
      [1_000, 500, 0, 1_000]
    );
  }
  {
    const res = await runToolsSubprocess({ [WAIT_TIMEOUT_ENV_VAR]: "not-a-number" });
    assert.equal(res.code, 0);
    assert.match(res.err, /Invalid CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS/);
    assert.equal(res.err.trim().split("\n").length, 1);
    const defs = JSON.parse(res.out);
    for (const toolName of toolOrder) {
      const def = defs.find((t) => t.name === toolName);
      assert.equal(def.inputSchema.properties.waitTimeoutMs.default, 120_000);
    }
  }

  // 4. Explicit waitTimeoutMs bounds validation before dispatch (including approval safety)
  const validPayloads = {
    codex_turn_send: { prompt: "hi" },
    codex_turn_status: { threadId: "t1", turnId: "u1" },
    codex_approval_respond: { approvalId: "apr_1", decision: "accept" },
    codex_review_start: { cwd: "/tmp" },
  };
  for (const toolName of toolOrder) {
    const { min, max } = WAIT_TIMEOUT_LIMITS[toolName];
    validateToolArgs(toolName, { ...validPayloads[toolName], waitTimeoutMs: min });
    validateToolArgs(toolName, { ...validPayloads[toolName], waitTimeoutMs: max });
    for (const badVal of [min - 1, max + 1, null, "1000", 1000.5, Number.NaN]) {
      assert.throws(
        () => validateToolArgs(toolName, { ...validPayloads[toolName], waitTimeoutMs: badVal }),
        /Invalid value.*waitTimeoutMs/,
        `${toolName} should reject waitTimeoutMs=${String(badVal)}`
      );
    }
  }

  // Omitted waitTimeoutMs on codex_turn_status forwards undefined (no hardcoded 45_000) and invalid approval wait does not consume approval
  {
    let seenStatusTimeout = "unset";
    let approvalCalled = false;
    const mockClient = {
      getTurnStatus: async (_tid, _uid, wt) => {
        seenStatusTimeout = wt;
        return { status: "running_in_background" };
      },
      respondToApproval: async () => {
        approvalCalled = true;
        return { resolved: true };
      },
    };
    await executeTool(mockClient, "codex_turn_status", { threadId: "t1", turnId: "u1" });
    assert.equal(seenStatusTimeout, undefined);
    await assert.rejects(
      executeTool(mockClient, "codex_approval_respond", {
        approvalId: "apr_1",
        decision: "accept",
        waitTimeoutMs: -1,
      }),
      /Invalid value.*waitTimeoutMs/
    );
    assert.equal(approvalCalled, false);
  }

  // 5. Compact running_in_background payload vs full terminal & awaiting_approval payloads
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({ codexBin: "mock" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    const writtenRpc = [];
    client._writeJsonOnConn = (_conn, payload) => writtenRpc.push(payload);
    client.request = async (method, params) => {
      if (method === "thread/start") {
        return {
          thread: { id: "thr_compact_1", status: { type: "idle" } },
          sandbox: { type: "readOnly", networkAccess: false },
          model: "gpt-mock",
          cwd: params.cwd,
        };
      }
      if (method === "turn/start") {
        return { turn: { id: "turn_compact_1" } };
      }
      if (method === "review/start") {
        return { reviewThreadId: "thr_compact_rev", turn: { id: "turn_compact_rev" } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const sendBg = await client.runTurn({
      prompt: "long task",
      cwd: "/tmp/repo",
      waitTimeoutMs: 5,
    });
    assert.equal(sendBg.status, "running_in_background");
    assert.equal(sendBg.threadId, "thr_compact_1");
    assert.equal(sendBg.turnId, "turn_compact_1");
    assert.equal(sendBg.mode, "new");
    assert.equal(typeof sendBg.elapsedMs, "number");
    assert.deepEqual(sendBg.progress, {
      commandCount: 0,
      fileChangeCount: 0,
      mcpToolCallCount: 0,
      assistantChars: 0,
    });
    assert.equal("assistantResponse" in sendBg, false);
    assert.equal("commands" in sendBg, false);
    assert.equal("fileChanges" in sendBg, false);
    assert.equal("diffPreview" in sendBg, false);
    assert.equal("mcpToolCalls" in sendBg, false);
    assert.equal("plan" in sendBg, false);

    // Seed heavy intermediate evidence into the active turn
    const bulkyOutput = "X".repeat(2000);
    for (let i = 0; i < 10; i++) {
      client._handleNotification({
        method: "item/completed",
        params: {
          threadId: "thr_compact_1",
          turnId: "turn_compact_1",
          item: {
            type: "commandExecution",
            id: `cmd_${i}`,
            command: `cmd ${i}`,
            cwd: "/tmp/repo",
            status: "completed",
            exitCode: 0,
            aggregatedOutput: bulkyOutput,
          },
        },
      });
    }
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_compact_1",
        turnId: "turn_compact_1",
        item: {
          type: "fileChange",
          id: "fc_1",
          status: "completed",
          changes: [{ path: "a.js", kind: "update", diff: "D".repeat(1000) }],
        },
      },
    });
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_compact_1",
        turnId: "turn_compact_1",
        item: {
          type: "mcpToolCall",
          id: "mcp_1",
          server: "srv",
          tool: "t",
          status: "completed",
          result: { big: "R".repeat(1200) },
        },
      },
    });
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_compact_1",
        turnId: "turn_compact_1",
        item: { type: "agentMessage", id: "msg_mid", text: "A".repeat(3000) },
      },
    });
    client._handleNotification({
      method: "turn/diff/updated",
      params: { threadId: "thr_compact_1", turnId: "turn_compact_1", diff: "Z".repeat(4000) },
    });
    client._handleNotification({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thr_compact_1",
        turnId: "turn_compact_1",
        tokenUsage: {
          modelContextWindow: 200_000,
          last: { inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 500, totalTokens: 10_500 },
        },
      },
    });
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_compact_1",
        turnId: "turn_compact_1",
        item: { type: "contextCompaction", id: "cmp_1" },
      },
    });
    for (let i = 0; i < 5; i++) {
      client._handleNotification({
        method: "warning",
        params: {
          threadId: "thr_compact_1",
          turnId: "turn_compact_1",
          message: `warn_${i}_` + "W".repeat(700),
        },
      });
    }

    const pollBg = await client.getTurnStatus("thr_compact_1", "turn_compact_1", 5);
    const serialized = JSON.stringify(pollBg);
    assert.equal(pollBg.status, "running_in_background");
    assert.deepEqual(Object.keys(pollBg).sort(), [
      "contextCompacted",
      "elapsedMs",
      "pendingApprovals",
      "progress",
      "status",
      "threadId",
      "tokenUsage",
      "turnId",
      "warnings",
    ]);
    assert.deepEqual(pollBg.progress, {
      commandCount: 10,
      fileChangeCount: 1,
      mcpToolCallCount: 1,
      assistantChars: 3000,
    });
    assert.equal(pollBg.contextCompacted, true);
    assert.equal(pollBg.tokenUsage.contextTokens, 10_500);
    assert.equal(pollBg.warnings.length, 3);
    assert.ok(pollBg.warnings[0].startsWith("warn_2_"));
    assert.ok(pollBg.warnings.every((w) => w.length <= 500));
    assert.ok(
      serialized.length < 2_500,
      `Expected compact background payload (<2500 bytes), got ${serialized.length}`
    );

    // Approval arrival returns full payload with pendingApprovals and full evidence intact
    client.pendingApprovals.set("apr_compact", {
      approvalId: "apr_compact",
      rpcId: 99,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_compact_1", turnId: "turn_compact_1", command: "npm test" },
      createdAt: Date.now(),
      conn: {},
    });
    const approvalPoll = await client.getTurnStatus("thr_compact_1", "turn_compact_1", 5);
    assert.equal(approvalPoll.status, "awaiting_approval");
    assert.equal(approvalPoll.pendingApprovals.length, 1);
    assert.equal(approvalPoll.commands.length, 10);
    assert.equal(approvalPoll.assistantResponse.length, 3000);

    // Responding to approval and timing out again returns compact running_in_background
    const postApprovalBg = await client.respondToApproval({
      approvalId: "apr_compact",
      decision: "accept",
      waitTimeoutMs: 5,
    });
    assert.equal(postApprovalBg.status, "running_in_background");
    assert.equal("commands" in postApprovalBg, false);
    assert.equal(postApprovalBg.progress.commandCount, 10);

    // Terminal completion still returns full evidence and all 5 warnings
    client._handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thr_compact_1",
        turn: { id: "turn_compact_1", status: "completed", items: [] },
      },
    });
    const finalRes = await client.getTurnStatus("thr_compact_1", "turn_compact_1", 5);
    assert.equal(finalRes.status, "completed");
    assert.equal(finalRes.commands.length, 10);
    assert.equal(finalRes.fileChanges.length, 1);
    assert.equal(finalRes.mcpToolCalls.length, 1);
    assert.equal(finalRes.assistantResponse.length, 3000);
    assert.equal(finalRes.warnings.length, 5);

    // runReview returning running_in_background omits bulky custom target instructions, keeps reviewThreadId
    const revBg = await client.runReview({
      cwd: "/tmp/repo",
      targetType: "custom",
      instructions: "I".repeat(5000),
      waitTimeoutMs: 5,
    });
    assert.equal(revBg.status, "running_in_background");
    assert.equal(revBg.reviewThreadId, "thr_compact_rev");
    assert.equal("target" in revBg, false);
    assert.equal("assistantResponse" in revBg, false);

    // One-shot CLI mode (compactBackgroundSummary: false) preserves captured partial output on timeout
    const cliClient = new CodexAppServerClient({
      idleShutdownMs: 0,
      compactBackgroundSummary: false,
    });
    cliClient.ensureConnected = async () => ({ codexBin: "mock" });
    cliClient.request = async (method, params) => {
      if (method === "thread/start") {
        return { thread: { id: "thr_cli_partial", status: { type: "idle" } }, cwd: params.cwd };
      }
      if (method === "turn/start") {
        queueMicrotask(() => {
          cliClient._handleNotification({
            method: "item/completed",
            params: {
              threadId: "thr_cli_partial",
              turnId: "turn_cli_partial",
              item: { type: "agentMessage", id: "msg_cli", text: "Partial CLI output" },
            },
          });
        });
        return { turn: { id: "turn_cli_partial" } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };
    const cliPartial = await cliClient.runTurn({
      prompt: "cli partial",
      cwd: "/tmp/repo",
      waitTimeoutMs: 20,
    });
    assert.equal(cliPartial.status, "running_in_background");
    assert.equal(cliPartial.assistantResponse, "Partial CLI output");
  }
});
