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

test("codex_turn_send describes independent advice and forwards follow-ups without copying prior prompts", async () => {
  const { executeTool, TOOL_DEFINITIONS } = await import("../server/tools.mjs");
  const tool = TOOL_DEFINITIONS.find(t => t.name === "codex_turn_send");
  assert.deepEqual(tool.inputSchema.required, ["prompt"]);
  assert.match(tool.description, /withhold your theory/i);
  assert.match(tool.description, /resume.*fork.*inherit/i);
  assert.match(tool.inputSchema.properties.prompt.description, /independent.*evidence/i);

  const { CodexAppServerClient } = await import("../server/app-server-client.mjs");
  const client = new CodexAppServerClient({ idleShutdownMs: 0 });
  const requests = [];
  client.ensureConnected = async () => ({});
  client.request = async (method, params) => {
    if (method === "thread/unsubscribe") return {};
    requests.push({ method, params });
    if (method === "thread/start" || method === "thread/resume") {
      return { thread: { id: "advisor" }, sandbox: { type: "readOnly" } };
    }
    assert.equal(method, "turn/start");
    const turn = { id: "turn-" + requests.length, status: "completed", items: [] };
    queueMicrotask(() => client._handleNotification({
      method: "turn/completed", params: { threadId: params.threadId, turn },
    }));
    return { turn };
  };
  const options = { sandbox: "read-only", approvalPolicy: "never", approvalHandling: "decline" };
  const question = "Independently assess how to handle retries without double charges.";
  const delta = "Evaluate Bluebird, which merges equal amounts within eight seconds.";
  const first = await executeTool(client, tool.name, { ...options, prompt: question });
  const next = await executeTool(client, tool.name, {
    ...options, mode: "resume", threadId: first.threadId, prompt: delta,
  });
  assert.equal(next.threadId, first.threadId);
  assert.deepEqual(requests.map(r => r.method), ["thread/start", "turn/start", "thread/resume", "turn/start"]);
  assert.equal(requests[2].params.threadId, first.threadId);
  for (const index of [0, 2]) {
    assert.equal(requests[index].params.sandbox, "read-only");
    assert.equal(requests[index].params.approvalPolicy, "never");
  }
  assert.deepEqual([requests[1], requests[3]].map(r => r.params.input.map(part => part.text)), [[question], [delta]]);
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


test("subagent approval routing, multi-level lineage, out-of-order reconciliation, and concurrency policy safety", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // A1-A4: Parent defer / accept_once / accept_for_session / decline inherited by subagent
  for (const modeSpec of [
    { policy: "defer", expectedAuto: null, expectedStatus: "awaiting_approval" },
    { policy: "accept_once", expectedAuto: "accept", expectedStatus: "running_in_background" },
    { policy: "accept_for_session", expectedAuto: "acceptForSession", expectedStatus: "running_in_background" },
    { policy: "decline", expectedAuto: "decline", expectedStatus: "running_in_background" },
  ]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_p" } };
      if (method === "turn/start") return { turn: { id: "turn_p" } };
      throw new Error(method);
    };

    const runPromise = client.runTurn({
      prompt: "delegate",
      approvalHandling: modeSpec.policy,
      waitTimeoutMs: 40,
    });

    setTimeout(() => {
      client._handleNotification({
        method: "item/started",
        params: {
          threadId: "thr_p",
          turnId: "turn_p",
          item: { type: "subAgentActivity", id: "sa_1", kind: "started", agentThreadId: "thr_c", agentPath: "/root/a" },
        },
      });
      // A10: duplicate item/completed for same relationship must be idempotent
      client._handleNotification({
        method: "item/completed",
        params: {
          threadId: "thr_p",
          turnId: "turn_p",
          item: { type: "subAgentActivity", id: "sa_1", kind: "started", agentThreadId: "thr_c", agentPath: "/root/a" },
        },
      });
      client._handleNotification({
        method: "turn/started",
        params: { threadId: "thr_c", turn: { id: "turn_c", status: "inProgress" } },
      });
      client._handleServerRequest(client.activeConn, {
        id: 1001,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_c",
          turnId: "turn_c",
          itemId: "cmd_1",
          command: "pytest",
          availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
        },
      });
    }, 5);

    const res = await runPromise;
    assert.equal(res.status, modeSpec.expectedStatus, `policy=${modeSpec.policy}`);
    if (modeSpec.expectedAuto === null) {
      assert.equal(sent.length, 0);
      assert.equal(res.threadId, "thr_p");
      assert.equal(res.turnId, "turn_p");
      assert.equal(res.pendingApprovals.length, 1);
      assert.equal(res.pendingApprovals[0].params.threadId, "thr_c");
      assert.equal(res.pendingApprovals[0].rootThreadId, "thr_p");
      assert.equal(res.pendingApprovals[0].rootTurnId, "turn_p");
    } else {
      assert.equal(sent.length, 1);
      assert.equal(sent[0].id, 1001);
      assert.equal(sent[0].result.decision, modeSpec.expectedAuto);
      assert.equal(client.pendingApprovals.size, 0);
    }
  }

  // A5 & A6: Grandchild P -> C -> G visibility + strict isolation from unrelated parent P2 -> C2
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client.ensureConnected = async () => ({});
    let seq = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: `thr_p${++seq}` } };
      if (method === "turn/start") return { turn: { id: `turn_p${seq}` } };
      throw new Error(method);
    };

    const p1 = await client.runTurn({ prompt: "p1", approvalHandling: "defer", waitTimeoutMs: 10 });
    const p2 = await client.runTurn({ prompt: "p2", approvalHandling: "accept_for_session", waitTimeoutMs: 10 });
    assert.equal(p1.status, "running_in_background");
    assert.equal(p2.status, "running_in_background");

    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_p1",
        turnId: "turn_p1",
        item: { type: "collabAgentToolCall", id: "col_1", tool: "spawnAgent", status: "completed", senderThreadId: "thr_p1", receiverThreadIds: ["thr_c1"] },
      },
    });
    client._handleNotification({
      method: "thread/started",
      params: { thread: { id: "thr_g1", parentThreadId: "thr_c1" } },
    });
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "thr_c1", turn: { id: "turn_c1", status: "inProgress" } },
    });
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "thr_g1", turn: { id: "turn_g1", status: "inProgress" } },
    });
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_p2",
        turnId: "turn_p2",
        item: { type: "subAgentActivity", id: "sa_2", kind: "started", agentThreadId: "thr_c2" },
      },
    });

    client._handleServerRequest(client.activeConn, {
      id: 2001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_g1", turnId: "turn_g1", itemId: "cmd_g", command: "make test" },
    });

    const p1List = (await executeTool(client, "codex_pending_approvals", { threadId: "thr_p1", turnId: "turn_p1" })).pendingApprovals;
    const c1List = (await executeTool(client, "codex_pending_approvals", { threadId: "thr_c1" })).pendingApprovals;
    const g1List = (await executeTool(client, "codex_pending_approvals", { threadId: "thr_g1", turnId: "turn_g1" })).pendingApprovals;
    const allList = (await executeTool(client, "codex_pending_approvals", {})).pendingApprovals;
    const p2List = (await executeTool(client, "codex_pending_approvals", { threadId: "thr_p2", turnId: "turn_p2" })).pendingApprovals;

    assert.equal(p1List.length, 1);
    assert.equal(c1List.length, 1);
    assert.equal(g1List.length, 1);
    assert.equal(allList.length, 1);
    assert.equal(p2List.length, 0);
    assert.equal(p1List[0].rootThreadId, "thr_p1");
    assert.equal(p1List[0].rootTurnId, "turn_p1");
  }

  // A7 & A8 & A9: Out-of-order child approval before relationship & before parent turn/start resolves
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    let resolveParentStart;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_ooo_p" } };
      if (method === "turn/start") {
        await new Promise((r) => (resolveParentStart = r));
        return { turn: { id: "turn_ooo_p" } };
      }
      throw new Error(method);
    };

    const runP = client.runTurn({
      prompt: "early child",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 40,
    });
    // Wait until turn/start is in flight
    while (!resolveParentStart) await new Promise((r) => setTimeout(r, 2));

    // Child approval arrives BEFORE relationship and BEFORE parent turn/start resolves
    client._handleServerRequest(client.activeConn, {
      id: 3001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_ooo_c", turnId: "turn_ooo_c", command: "npm test" },
    });
    assert.equal(sent.length, 0);
    assert.equal(client.pendingApprovals.size, 1);

    // Relationship arrives -> reconciles against unambiguous in-flight parent start!
    client._handleNotification({
      method: "item/started",
      params: {
        threadId: "thr_ooo_p",
        turnId: "turn_ooo_p",
        item: { type: "subAgentActivity", id: "sa_ooo", kind: "started", agentThreadId: "thr_ooo_c" },
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].result.decision, "acceptForSession");
    assert.equal(client.pendingApprovals.size, 0);

    resolveParentStart();
    const res = await runP;
    assert.equal(res.status, "running_in_background");
  }

  // A7 (manual surfaced safety): Once surfaced to caller, later lineage must NOT silently auto-accept
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_surf_p" } };
      if (method === "turn/start") return { turn: { id: "turn_surf_p" } };
      throw new Error(method);
    };

    await client.runTurn({ prompt: "p", approvalHandling: "accept_for_session", waitTimeoutMs: 10 });
    client._handleServerRequest(client.activeConn, {
      id: 3101,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_surf_c", turnId: "turn_surf_c", command: "rm -rf /tmp/x" },
    });
    // Caller inspects pending approvals -> marks surfacedForManual
    const listed = await executeTool(client, "codex_pending_approvals", {});
    assert.equal(listed.pendingApprovals.length, 1);

    // Now lineage arrives late -> must NOT silently auto-accept a surfaced request
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_surf_p",
        turnId: "turn_surf_p",
        item: { type: "subAgentActivity", id: "sa_surf", kind: "started", agentThreadId: "thr_surf_c" },
      },
    });
    assert.equal(sent.length, 0);
    assert.equal(client.pendingApprovals.size, 1);
  }

  // A11, A12, A13, A14: wait/forkedFromId do not grant authority; locked bridge-owned child keeps own policy; humanCommand & availableDecisions guards
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    let idx = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: idx++ === 0 ? "thr_auth_p" : "thr_own_c" } };
      if (method === "turn/start") return { turn: { id: idx === 1 ? "turn_auth_p" : "turn_own_c" } };
      throw new Error(method);
    };

    await client.runTurn({ prompt: "p", approvalHandling: "accept_for_session", waitTimeoutMs: 10 });

    // A11: collab wait and forkedFromId must NOT create parent approval inheritance
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_auth_p",
        turnId: "turn_auth_p",
        item: { type: "collabAgentToolCall", id: "w1", tool: "wait", status: "completed", senderThreadId: "thr_auth_p", receiverThreadIds: ["thr_unrelated"] },
      },
    });
    client._handleNotification({
      method: "thread/started",
      params: { thread: { id: "thr_forked", forkedFromId: "thr_auth_p", parentThreadId: null } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 4001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_unrelated", turnId: "turn_u", command: "echo 1" },
    });
    client._handleServerRequest(client.activeConn, {
      id: 4002,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_forked", turnId: "turn_f", command: "echo 2" },
    });
    assert.equal(sent.length, 0);

    // A12: bridge-owned child with locked defer cannot be overridden by parent accept_for_session
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_auth_p",
        turnId: "turn_auth_p",
        item: { type: "subAgentActivity", id: "sa_own", kind: "started", agentThreadId: "thr_own_c" },
      },
    });
    await client.runTurn({ prompt: "own", approvalHandling: "defer", waitTimeoutMs: 10 });
    client._handleServerRequest(client.activeConn, {
      id: 4003,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_own_c", turnId: "turn_own_c", command: "echo 3" },
    });
    assert.equal(sent.length, 0);

    // A13 & A14: humanCommand & availableDecisions guards on verified child
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_auth_p",
        turnId: "turn_auth_p",
        item: { type: "subAgentActivity", id: "sa_guard", kind: "started", agentThreadId: "thr_guard_c" },
      },
    });
    client._handleServerRequest(client.activeConn, {
      id: 4004,
      method: "item/commandExecution/requestApproval",
      params: { kind: "humanCommand", threadId: "thr_guard_c", turnId: "turn_gc", command: "sudo reboot" },
    });
    // No accept decision in availableDecisions -> must fall back to manual queue without invalid reply
    client._handleServerRequest(client.activeConn, {
      id: 4005,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thr_guard_c",
        turnId: "turn_gc",
        command: "curl https://example.com",
        availableDecisions: ["decline", "cancel"],
      },
    });
    assert.equal(sent.length, 0);
    const parentPending = client._getPendingApprovalsForScope("thr_auth_p", "turn_auth_p");
    assert.equal(parentPending.length, 2);

    // Real 0.177.4 shape: accept_for_session safely narrows to "accept" when only ["accept", {...}, "cancel"] are offered
    client._handleServerRequest(client.activeConn, {
      id: 4006,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thr_guard_c",
        turnId: "turn_gc",
        command: "echo ok",
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["echo", "ok"] } }, "cancel"],
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 4006);
    assert.equal(sent[0].result.decision, "accept");

    // accept_once must NEVER escalate to acceptForSession; decline safely falls back to "cancel"
    assert.equal(
      client._tryAutoRespond(
        "item/commandExecution/requestApproval",
        { availableDecisions: ["acceptForSession", "cancel"] },
        "accept_once"
      ),
      null
    );
    assert.deepEqual(
      client._tryAutoRespond(
        "item/commandExecution/requestApproval",
        { availableDecisions: ["accept", "cancel"] },
        "decline"
      ),
      { decision: "cancel" }
    );
  }

  // A15, A16, A17: Concurrent starts on same thread cannot cross-authorize; older completion preserves newer pending policy; terminal tracker never auto-accepts
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client.ensureConnected = async () => ({});
    const startResolvers = [];
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "thr_conc", status: { type: "idle" } } };
      if (method === "turn/start") {
        return new Promise((resolve) => startResolvers.push(resolve));
      }
      throw new Error(method);
    };

    const reqA = client.runTurn({ mode: "resume", threadId: "thr_conc", prompt: "A", approvalHandling: "accept_for_session", waitTimeoutMs: 40 });
    const reqB = client.runTurn({ mode: "resume", threadId: "thr_conc", prompt: "B", approvalHandling: "decline", waitTimeoutMs: 40 });
    while (startResolvers.length < 2) await new Promise((r) => setTimeout(r, 2));

    // B's turn/started + approval arrive BEFORE either turn/start resolves -> must NOT get A's acceptForSession!
    client._handleNotification({ method: "turn/started", params: { threadId: "thr_conc", turn: { id: "turn_b", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 5001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_conc", turnId: "turn_b", command: "rm -rf ." },
    });
    assert.equal(sent.length, 0);
    assert.equal(client.pendingApprovals.size, 1);

    // Resolve B -> B's locked "decline" reconciles and rejects 5001
    startResolvers[1]({ turn: { id: "turn_b" } });
    await reqB;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 5001);
    assert.equal(sent[0].result.decision, "decline");

    // A16: Completing B while A is still in flight must NOT wipe A's pending policy
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_conc", turn: { id: "turn_b", status: "completed", items: [] } } });
    assert.equal(client.pendingTurnPolicyByThread.get("thr_conc"), "accept_for_session");

    // Resolve A and complete A
    startResolvers[0]({ turn: { id: "turn_a" } });
    await reqA;
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_conc", turn: { id: "turn_a", status: "completed", items: [] } } });

    // A17: Late approval for already-completed auto-accept tracker turn_a must NOT auto-accept
    client._handleServerRequest(client.activeConn, {
      id: 5002,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_conc", turnId: "turn_a", command: "late cmd" },
    });
    assert.equal(sent.length, 1);
    assert.equal(client.pendingApprovals.size, 1);
  }
});

test("approval respond root-wait semantics, legacy conversationId, turn-only filtering, and stale-wake protection", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // Essential Round 2 test: child approval positive wait stays on root across child completion & sibling approval until parent completes
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client.ensureConnected = async () => ({});
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_root" } };
      if (method === "turn/start") return { turn: { id: "turn_root" } };
      throw new Error(method);
    };

    const runP = client.runTurn({ prompt: "big task", approvalHandling: "defer", waitTimeoutMs: 500 });
    setTimeout(() => {
      client._handleNotification({
        method: "item/completed",
        params: {
          threadId: "thr_root",
          turnId: "turn_root",
          item: { type: "subAgentActivity", id: "sa_r1", kind: "started", agentThreadId: "thr_sub1" },
        },
      });
      client._handleNotification({
        method: "turn/started",
        params: { threadId: "thr_sub1", turn: { id: "turn_sub1", status: "inProgress" } },
      });
      client._handleServerRequest(client.activeConn, {
        id: 6001,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_sub1", turnId: "turn_sub1", command: "pytest unit" },
      });
    }, 5);

    const paused1 = await runP;
    assert.equal(paused1.status, "awaiting_approval");
    assert.equal(paused1.threadId, "thr_root");
    assert.equal(paused1.pendingApprovals.length, 1);
    const apr1 = paused1.pendingApprovals[0].approvalId;

    // Approve child request with positive waitTimeoutMs -> child finishes, sibling asks approval -> must wake on root with sibling approval!
    let settledEarly = false;
    const respond1P = executeTool(client, "codex_approval_respond", {
      approvalId: apr1,
      decision: "accept",
      waitTimeoutMs: 500,
    }).then((r) => {
      settledEarly = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 15));
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_sub1", turnId: "turn_sub1", item: { type: "agentMessage", id: "m_c1", text: "CHILD_RESULT" } },
    });
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "thr_sub1", turn: { id: "turn_sub1", status: "completed", items: [] } },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settledEarly, false, "child completion must NOT prematurely settle parent approval wait");

    // Sibling child raises second approval -> wakes respond1P with parent context!
    client._handleNotification({
      method: "item/completed",
      params: {
        threadId: "thr_root",
        turnId: "turn_root",
        item: { type: "subAgentActivity", id: "sa_r2", kind: "started", agentThreadId: "thr_sub2" },
      },
    });
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "thr_sub2", turn: { id: "turn_sub2", status: "inProgress" } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 6002,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_sub2", turnId: "turn_sub2", command: "pytest integration" },
    });

    const paused2 = await respond1P;
    assert.equal(paused2.status, "awaiting_approval");
    assert.equal(paused2.threadId, "thr_root");
    assert.equal(paused2.turnId, "turn_root");
    assert.equal(paused2.pendingApprovals.length, 1);
    const apr2 = paused2.pendingApprovals[0].approvalId;

    // B5: zero-wait returns physical child ack + root IDs
    const ack2 = await executeTool(client, "codex_approval_respond", {
      approvalId: apr2,
      decision: "accept",
      waitTimeoutMs: 0,
    });
    assert.equal(ack2.resolved, true);
    assert.equal(ack2.threadId, "thr_sub2");
    assert.equal(ack2.turnId, "turn_sub2");
    assert.equal(ack2.rootThreadId, "thr_root");
    assert.equal(ack2.rootTurnId, "turn_root");

    // Parent finishes -> parent poll returns PARENT_RESULT
    const pollP = executeTool(client, "codex_turn_status", { threadId: "thr_root", turnId: "turn_root", waitTimeoutMs: 500 });
    setTimeout(() => {
      client._handleNotification({
        method: "item/completed",
        params: { threadId: "thr_root", turnId: "turn_root", item: { type: "agentMessage", id: "m_p", text: "PARENT_RESULT" } },
      });
      client._handleNotification({
        method: "turn/completed",
        params: { threadId: "thr_root", turn: { id: "turn_root", status: "completed", items: [] } },
      });
    }, 10);
    const finalParent = await pollP;
    assert.equal(finalParent.status, "completed");
    assert.equal(finalParent.threadId, "thr_root");
    assert.equal(finalParent.assistantResponse, "PARENT_RESULT");
  }

  // B1-B4: Legacy conversationId visibility, legacy decision encoding, multi-turn ambiguity, and turn-only filter isolation
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client.ensureConnected = async () => ({});
    let step = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: ++step === 1 ? "thr_leg_auto" : "thr_leg_defer" } };
      if (method === "turn/start") return { turn: { id: step === 1 ? "turn_leg_auto" : "turn_leg_defer" } };
      throw new Error(method);
    };

    // B2: Unambiguous active policy -> legacy execCommandApproval auto-responds with "approved"
    await client.runTurn({ prompt: "auto", approvalHandling: "accept_once", waitTimeoutMs: 10 });
    client._handleServerRequest(client.activeConn, {
      id: 7001,
      method: "execCommandApproval",
      params: { conversationId: "thr_leg_auto", callId: "call_1", command: ["ls"], cwd: "/tmp" },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].result.decision, "approved");

    // B1 & B4: Legacy applyPatchApproval with defer wakes thread, blocks unsubscribe, and is NOT returned by unrelated turn-only query
    const deferRunP = client.runTurn({ prompt: "defer", approvalHandling: "defer", waitTimeoutMs: 500 });
    setTimeout(() => {
      client._handleServerRequest(client.activeConn, {
        id: 7002,
        method: "applyPatchApproval",
        params: { conversationId: "thr_leg_defer", callId: "call_2", fileChanges: {} },
      });
    }, 5);
    const legPaused = await deferRunP;
    assert.equal(legPaused.status, "awaiting_approval");
    assert.equal(legPaused.pendingApprovals.length, 1);
    assert.equal(legPaused.pendingApprovals[0].scope, "thread");
    assert.equal(client._hasPendingApprovalsForThread("thr_leg_defer"), true);

    // B4: Turn-only query for unrelated turnId must NOT include thread-scoped legacy approval
    const unrelatedTurnOnly = await executeTool(client, "codex_pending_approvals", { turnId: "turn_other" });
    assert.equal(unrelatedTurnOnly.pendingApprovals.length, 0);

    const ack = await executeTool(client, "codex_approval_respond", {
      approvalId: legPaused.pendingApprovals[0].approvalId,
      decision: "decline",
      waitTimeoutMs: 0,
    });
    assert.equal(ack.threadId, "thr_leg_defer");
    assert.equal(ack.turnId, null);
    assert.equal(ack.scope, "thread");
    assert.deepEqual(sent.at(-1).result.decision, { denied: { rejection: "Declined by caller" } });

    // B3: Multiple active turns on same thread -> legacy request with no turnId must NOT guess auto-accept
    client._getOrCreateTracker("thr_multi", "turn_m1", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("thr_multi", "turn_m2", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    const beforeCount = sent.length;
    client._handleServerRequest(client.activeConn, {
      id: 7003,
      method: "execCommandApproval",
      params: { conversationId: "thr_multi", callId: "call_3", command: ["whoami"], cwd: "/tmp" },
    });
    assert.equal(sent.length, beforeCount);
    assert.equal(client.pendingApprovals.size, 1);
  }

  // B7-B10: Two simultaneous approvals, serverRequest/resolved thread isolation, write throw fallback, and stale-wake protection
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    let failWrite = true;
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {
      if (failWrite) throw new Error("transient stdin error");
    };
    client.ensureConnected = async () => ({});
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_resil" } };
      if (method === "turn/start") return { turn: { id: "turn_resil" } };
      throw new Error(method);
    };

    // B9: Auto-reply write failure falls back to manual queue cleanly
    await client.runTurn({ prompt: "write fail", approvalHandling: "accept_once", waitTimeoutMs: 10 });
    client._handleServerRequest(client.activeConn, {
      id: 8001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_resil", turnId: "turn_resil", command: "echo hi" },
    });
    assert.equal(client.pendingApprovals.size, 1);
    const aprWriteFail = Array.from(client.pendingApprovals.keys())[0];

    // serverRequest/resolved with wrong threadId must NOT delete aprWriteFail
    client._handleNotification({
      method: "serverRequest/resolved",
      params: { threadId: "thr_different", requestId: 8001 },
    });
    assert.equal(client.pendingApprovals.size, 1);

    // Exact match removes it; subsequent manual respond gives already-resolved error
    client._handleNotification({
      method: "serverRequest/resolved",
      params: { threadId: "thr_resil", requestId: 8001 },
    });
    assert.equal(client.pendingApprovals.size, 0);
    await assert.rejects(
      executeTool(client, "codex_approval_respond", { approvalId: aprWriteFail, decision: "accept", waitTimeoutMs: 0 }),
      /already resolved/i
    );

    // B10: Request arrives and is immediately server-resolved -> waiter must keep waiting until deadline (not return early)
    failWrite = false;
    const tStart = Date.now();
    const waitP = client.getTurnStatus("thr_resil", "turn_resil", 120);
    setTimeout(() => {
      // Simulate a non-auto-handled request that gets resolved synchronously before microtask resumes
      client._handleServerRequest(client.activeConn, {
        id: 8002,
        method: "item/commandExecution/requestApproval",
        params: { kind: "humanCommand", threadId: "thr_resil", turnId: "turn_resil", command: "check" },
      });
      client._handleNotification({
        method: "serverRequest/resolved",
        params: { threadId: "thr_resil", requestId: 8002 },
      });
    }, 10);
    const res = await waitP;
    const elapsed = Date.now() - tStart;
    assert.equal(res.status, "running_in_background");
    assert.ok(elapsed >= 95, `Expected wait to continue to deadline (>=95ms), elapsed=${elapsed}ms`);
  }
});

test("lifecycle hardening: idempotent terminal transitions, unexpected thread/closed, child detachment, interruptTurn guards, and zero-RPC polling", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );

  // C5, C6, C7, C8, C9: Missing-ID ambiguity, mismatched turnId, explicit inProgress, duplicate immutability, thread/status/changed advisory
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };

    const t1 = client._getOrCreateTracker("thr_lc", "turn_1", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    const t2 = client._getOrCreateTracker("thr_lc", "turn_2", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_lc");

    // C5: ID-less completion with 2 active trackers must NOT arbitrarily complete either
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { status: "completed", items: [] } } });
    assert.equal(t1.status, "running");
    assert.equal(t2.status, "running");

    // C6: Completion with different explicit turnId must NOT touch turn_1 or turn_2
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { id: "turn_other", status: "completed", items: [] } } });
    assert.equal(t1.status, "running");
    assert.equal(t2.status, "running");

    // C9: thread/status/changed (idle / notLoaded / systemError) does not prematurely settle, records systemError diagnostic
    client._handleNotification({ method: "thread/status/changed", params: { threadId: "thr_lc", status: { type: "idle" } } });
    client._handleNotification({ method: "thread/status/changed", params: { threadId: "thr_lc", status: { type: "notLoaded" } } });
    client._handleNotification({ method: "thread/status/changed", params: { threadId: "thr_lc", status: { type: "systemError" } } });
    assert.equal(t1.status, "running");
    assert.ok(t1.errors.some((e) => /systemError/i.test(e)));

    // C7: Explicit non-terminal status "inProgress" in turn/completed settles as "failed" with diagnostic (never stays non-terminal)
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { id: "turn_1", status: "inProgress", items: [] } } });
    assert.equal(t1.status, "failed");
    assert.equal(t1.isTerminal(), true);
    assert.match(t1.turnError.message, /non-terminal status/i);

    // C8: Complete turn_2 validly, then inject conflicting "inProgress" & "failed" completions -> must remain immutable "completed"
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { id: "turn_2", status: "completed", items: [{ type: "agentMessage", id: "m2", text: "OK" }] } } });
    const completedAt = t2.completedAtWallMs;
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { id: "turn_2", status: "inProgress", items: [] } } });
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_lc", turn: { id: "turn_2", status: "failed", error: { message: "late" }, items: [] } } });
    assert.equal(t2.status, "completed");
    assert.equal(t2.turnError, null);
    assert.equal(t2.completedAtWallMs, completedAt);
  }

  // C10, C11, C12: Unexpected thread/closed fails active turn & clears work; expected & delayed post-unsubscribe thread/closed preserve resumed turn
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._rawRequestOnConn = async (_conn, method) => {
      if (method === "thread/unsubscribe") return { status: "unsubscribed" };
      throw new Error(method);
    };
    client.ensureConnected = async () => ({});
    let turnSeq = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "thr_close_unexp" } };
      if (method === "thread/resume") return { thread: { id: "thr_close_delay", status: { type: "idle" } } };
      if (method === "turn/start") return { turn: { id: `turn_cl_${++turnSeq}` } };
      throw new Error(method);
    };

    // C10: Unexpected active-thread closure fails tracker, wakes waiter, retires approval, clears active work
    const runUnexp = client.runTurn({ prompt: "unexp", waitTimeoutMs: 500 });
    setTimeout(() => {
      client._handleNotification({ method: "thread/closed", params: { threadId: "thr_close_unexp" } });
    }, 10);
    const unexpRes = await runUnexp;
    assert.equal(unexpRes.status, "failed");
    assert.match(unexpRes.turnError.message, /closed unexpectedly/i);
    assert.equal(client.hasActiveWork(), false);

    // C11 & C12: Turn 1 completes -> safeUnsubscribe records expected close -> Turn 2 resumes -> delayed thread/closed from Turn 1 must NOT fail Turn 2!
    const tDelay1 = client._getOrCreateTracker("thr_close_delay", "turn_d1", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_close_delay");
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_close_delay", turn: { id: "turn_d1", status: "completed", items: [] } } });
    assert.equal(tDelay1.status, "completed");
    await new Promise((r) => setTimeout(r, 5)); // allow safeUnsubscribe promise to settle
    assert.equal(client.expectedThreadCloses.get("thr_close_delay"), 1);

    const runDelay2 = client.runTurn({ mode: "resume", threadId: "thr_close_delay", prompt: "turn 2", waitTimeoutMs: 40 });
    setTimeout(() => {
      client._handleNotification({ method: "thread/closed", params: { threadId: "thr_close_delay" } });
    }, 10);
    const resDelay2 = await runDelay2;
    assert.equal(resDelay2.status, "running_in_background", "delayed old thread/closed must NOT fail newly resumed turn");
    assert.equal(client.subscribedThreads.has("thr_close_delay"), true);
  }

  // C13 & C14: Parent settlement detaches internal child (no orphan hasActiveWork), interrupted parent retires/declines abandoned child approvals & unsubscribes child
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const sent = [];
    const rawRpcs = [];
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => sent.push(msg);
    client._rawRequestOnConn = async (_conn, method, params) => {
      rawRpcs.push({ method, params });
      return { status: "unsubscribed" };
    };
    client.ensureConnected = async () => ({});
    let seq = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: `thr_det_p${++seq}` } };
      if (method === "turn/start") return { turn: { id: `turn_det_p${seq}` } };
      if (method === "turn/interrupt") return {};
      throw new Error(method);
    };

    // Case 1: Parent completes normally while child is still active (no pending approvals) -> child detached, hasActiveWork() false, child later receives genuine completion
    await client.runTurn({ prompt: "p1", approvalHandling: "defer", waitTimeoutMs: 10 });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_det_p1", turnId: "turn_det_p1", item: { type: "subAgentActivity", id: "sa_d1", kind: "started", agentThreadId: "thr_det_c1" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "thr_det_c1", turn: { id: "turn_det_c1", status: "inProgress" } } });
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_det_p1", turn: { id: "turn_det_p1", status: "completed", items: [] } } });

    const c1Tracker = client.turns.get("thr_det_c1:turn_det_c1");
    assert.equal(c1Tracker.status, "running"); // never fabricated
    assert.equal(c1Tracker.detached, true);
    assert.equal(client.hasActiveWork(), false);

    // Genuine child completion still accepted
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_det_c1", turn: { id: "turn_det_c1", status: "completed", items: [] } } });
    assert.equal(c1Tracker.status, "completed");
    assert.equal(c1Tracker.detached, false);

    // Case 2: Parent interrupted while child has pending approval -> child detached, approval declined & retired, child unsubscribed, hasActiveWork() false!
    await client.runTurn({ prompt: "p2", approvalHandling: "defer", waitTimeoutMs: 10 });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "thr_det_p2", turnId: "turn_det_p2", item: { type: "subAgentActivity", id: "sa_d2", kind: "started", agentThreadId: "thr_det_c2" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "thr_det_c2", turn: { id: "turn_det_c2", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 9001,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_det_c2", turnId: "turn_det_c2", command: "long_cmd" },
    });
    assert.equal(client.pendingApprovals.size, 1);

    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_det_p2", turn: { id: "turn_det_p2", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(sent.some((m) => m.id === 9001 && m.result?.decision === "decline"), true);
    assert.equal(client.hasActiveWork(), false);
    assert.equal(rawRpcs.some((r) => r.method === "thread/unsubscribe" && r.params.threadId === "thr_det_c2"), true);
  }

  // C15, C16, C17: interruptTurn terminal-only settlement & guarded unsubscribe
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const unsubCalls = [];
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubCalls.push(tid);
      client.subscribedThreads.delete(tid);
    };
    client.request = async (method) => {
      if (method === "turn/interrupt") return { ok: true };
      throw new Error(method);
    };

    // C15: Interrupt times out before terminal event (even with pending approval present!) -> keeps subscription & returns status="running"
    client._getOrCreateTracker("thr_int1", "turn_int1", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_int1");
    client.pendingApprovals.set("apr_int", {
      approvalId: "apr_int",
      rpcId: 9100,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_int1", turnId: "turn_int1", command: "sleep 99" },
      originThreadId: "thr_int1",
      originTurnId: "turn_int1",
      createdAt: Date.now(),
      conn: {},
    });
    const t0 = Date.now();
    const res1 = await client.interruptTurn("thr_int1", "turn_int1", 40);
    assert.ok(Date.now() - t0 >= 30, "interruptTurn must wait for terminal settlement, not return early on pending approval");
    assert.equal(res1.status, "running");
    assert.equal(unsubCalls.length, 0);
    assert.equal(client.subscribedThreads.has("thr_int1"), true);

    // C16: Terminal notification arrives BEFORE turn/interrupt RPC returns -> exactly ONE unsubscribe
    client._getOrCreateTracker("thr_int2", "turn_int2", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_int2");
    client.request = async (method) => {
      if (method === "turn/interrupt") {
        client._handleNotification({ method: "turn/completed", params: { threadId: "thr_int2", turn: { id: "turn_int2", status: "interrupted", items: [] } } });
        return { ok: true };
      }
      throw new Error(method);
    };
    const res2 = await client.interruptTurn("thr_int2", "turn_int2", 40);
    assert.equal(res2.status, "interrupted");
    assert.deepEqual(unsubCalls.filter((t) => t === "thr_int2"), ["thr_int2"]);

    // C17: Interrupting turn_a while turn_b is still active on same thread -> NO premature unsubscribe
    client._getOrCreateTracker("thr_int3", "turn_a", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("thr_int3", "turn_b", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_int3");
    client.request = async (method) => {
      if (method === "turn/interrupt") {
        client._handleNotification({ method: "turn/completed", params: { threadId: "thr_int3", turn: { id: "turn_a", status: "interrupted", items: [] } } });
        return { ok: true };
      }
      throw new Error(method);
    };
    await client.interruptTurn("thr_int3", "turn_a", 40);
    assert.equal(unsubCalls.includes("thr_int3"), false);
    assert.equal(client.subscribedThreads.has("thr_int3"), true);
  }

  // C18, C19, Detached review cleanup, & Zero-RPC polling invariant (including ephemeral)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const unsubCalls = [];
    const rpcLog = [];
    client.ensureConnected = async () => ({});
    client.safeUnsubscribe = async (tid) => {
      unsubCalls.push(tid);
      client.subscribedThreads.delete(tid);
    };

    // C18: Previous turn completes while concurrent resume is in flight, then resume fails -> idle thread gets unsubscribed
    client._getOrCreateTracker("thr_fail_res", "turn_prev", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("thr_fail_res");
    client.request = async (method) => {
      rpcLog.push(method);
      if (method === "thread/resume") {
        client._handleNotification({ method: "turn/completed", params: { threadId: "thr_fail_res", turn: { id: "turn_prev", status: "completed", items: [] } } });
        assert.equal(unsubCalls.includes("thr_fail_res"), false);
        throw new Error("simulated resume failure");
      }
      throw new Error(method);
    };
    await assert.rejects(
      client.runTurn({ mode: "resume", threadId: "thr_fail_res", prompt: "next", waitTimeoutMs: 10 }),
      /simulated resume failure/
    );
    assert.deepEqual(unsubCalls, ["thr_fail_res"]);

    // Detached reviewThreadId releases original thread policy & subscription immediately
    client.request = async (method) => {
      rpcLog.push(method);
      if (method === "thread/start") return { thread: { id: "thr_rev_src" } };
      if (method === "review/start") return { reviewThreadId: "thr_rev_detached", turn: { id: "turn_rev_det" } };
      throw new Error(method);
    };
    const revBg = await client.runReview({ cwd: "/tmp/repo", waitTimeoutMs: 15 });
    assert.equal(revBg.status, "running_in_background");
    assert.equal(client.pendingTurnPolicyByThread.has("thr_rev_src"), false);
    assert.equal(unsubCalls.includes("thr_rev_src"), true);
    assert.equal(client.subscribedThreads.has("thr_rev_detached"), true);

    // C19: Terminal event retires exact stale approvals while preserving unrelated approvals
    client.pendingApprovals.set("apr_stale", {
      approvalId: "apr_stale",
      rpcId: 9201,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_rev_detached", turnId: "turn_rev_det", command: "x" },
      originThreadId: "thr_rev_detached",
      originTurnId: "turn_rev_det",
      createdAt: Date.now(),
      conn: {},
    });
    client.pendingApprovals.set("apr_keep", {
      approvalId: "apr_keep",
      rpcId: 9202,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_other", turnId: "turn_other", command: "y" },
      originThreadId: "thr_other",
      originTurnId: "turn_other",
      createdAt: Date.now(),
      conn: {},
    });
    client._handleNotification({ method: "turn/completed", params: { threadId: "thr_rev_detached", turn: { id: "turn_rev_det", status: "completed", items: [] } } });
    assert.equal(client.pendingApprovals.has("apr_stale"), false);
    assert.equal(client.pendingApprovals.has("apr_keep"), true);

    // Zero-RPC polling invariant (including ephemeral threads)
    client.request = async (method) => {
      rpcLog.push(method);
      if (method === "thread/start") return { thread: { id: "thr_eph", ephemeral: true } };
      if (method === "turn/start") return { turn: { id: "turn_eph" } };
      throw new Error(`Unexpected RPC during polling: ${method}`);
    };
    const ephBg = await client.runTurn({ prompt: "eph", ephemeral: true, waitTimeoutMs: 10 });
    assert.equal(ephBg.status, "running_in_background");
    const rpcsBeforePoll = rpcLog.length;
    const poll1 = await client.getTurnStatus("thr_eph", "turn_eph", 15);
    const poll2 = await client.getTurnStatus("thr_eph", "turn_eph", 15);
    assert.equal(poll1.status, "running_in_background");
    assert.equal(poll2.status, "running_in_background");
    assert.equal(rpcLog.length, rpcsBeforePoll, "normal getTurnStatus polling must issue zero app-server RPCs");
  }

  // C20: Retired connection teardown after replacement must NOT clobber replacement lineage, policies, or subscriptions
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const oldConn = { closed: false, pendingRequests: new Map() };
    const newConn = { closed: false, pendingRequests: new Map() };
    client.activeConn = newConn;
    client.subscribedThreads.add("thr_new");
    client._linkChildThread("thr_new_child", "thr_new", "turn_new", "subAgentActivity");
    client._setInFlightStartPolicy("thr_new", Symbol("newStart"), "accept_once");
    client.expectedThreadCloses.set("thr_old_unsub", 1);

    client._teardownConnection(oldConn, new Error("retired conn exited late"));
    assert.equal(client.activeConn, newConn);
    assert.equal(client.subscribedThreads.has("thr_new"), true);
    assert.equal(client.parentByChildThread.has("thr_new_child"), true);
    assert.equal(client.inFlightStartPoliciesByThread.has("thr_new"), true);
    assert.equal(client.expectedThreadCloses.get("thr_old_unsub"), 1);
  }
});


test("adversarial review regressions: concurrent turn isolation, reused children, legacy ownership, empty availableDecisions, multi-level ordering, sync close, and bounded history", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  // Finding 1: Explicit unresolved turnId B must NEVER borrow turn A's accept_for_session across ALL 120 event permutations (both direct and child with rootTurnId=B)
  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const rest = arr.slice(0, i).concat(arr.slice(i + 1));
      for (const p of permutations(rest)) out.push([arr[i], ...p]);
    }
    return out;
  }

  for (const variant of ["direct", "child_rootTurnId"]) {
    const events = ["resolveA", "resolveB", "startedA", "startedB", "reqB"];
    for (const order of permutations(events)) {
      const client = new CodexAppServerClient({ idleShutdownMs: 0 });
      const replies = [];
      const starts = [];
      client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
      client._writeJsonOnConn = (_conn, msg) => {
        if (msg.method === undefined) replies.push(msg);
      };
      client.safeUnsubscribe = async (tid) => {
        client.subscribedThreads.delete(tid);
      };
      client.request = async (method) => {
        if (method === "thread/resume") return { thread: { id: "P", status: { type: "idle" } } };
        if (method === "turn/start") return new Promise((r) => starts.push(r));
        throw new Error(method);
      };

      const pA = client.runTurn({ mode: "resume", threadId: "P", prompt: "A", approvalHandling: "accept_for_session", waitTimeoutMs: 0 });
      const pB = client.runTurn({ mode: "resume", threadId: "P", prompt: "B", approvalHandling: "decline", waitTimeoutMs: 0 });
      while (starts.length < 2) await new Promise((r) => setImmediate(r));

      if (variant === "child_rootTurnId") {
        client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });
        client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "CX", rootTurnId: "B", status: "inProgress" } } });
      }

      for (const ev of order) {
        if (ev === "resolveA") {
          starts[0]({ turn: { id: "A" } });
          await pA;
        } else if (ev === "resolveB") {
          starts[1]({ turn: { id: "B" } });
          await pB;
        } else if (ev === "startedA") {
          client._handleNotification({ method: "turn/started", params: { threadId: "P", turn: { id: "A", status: "inProgress" } } });
        } else if (ev === "startedB") {
          client._handleNotification({ method: "turn/started", params: { threadId: "P", turn: { id: "B", status: "inProgress" } } });
        } else if (ev === "reqB") {
          client._handleServerRequest(client.activeConn, {
            id: 7,
            method: "item/commandExecution/requestApproval",
            params:
              variant === "direct"
                ? { threadId: "P", turnId: "B", availableDecisions: ["accept", "cancel"] }
                : { threadId: "C", turnId: "CX", availableDecisions: ["accept", "cancel"] },
          });
        }
      }

      assert.equal(replies.length, 1, `${variant} order=${order.join(",")} should emit 1 reply`);
      assert.equal(
        replies[0].result.decision,
        "cancel",
        `${variant} order=${order.join(",")} leaked decision=${replies[0].result.decision}`
      );
    }
  }

  // Finding 2: Reused child thread C switching from rootTurnId A (accept_for_session) to rootTurnId B (decline) respects B and survives A's interruption
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const unsubRaw = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async (_conn, method, params) => {
      if (method === "thread/unsubscribe") unsubRaw.push(params.threadId);
      return { status: "unsubscribed" };
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("P", "B", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");

    client._handleNotification({
      method: "item/completed",
      params: { threadId: "P", turnId: "A", item: { type: "subAgentActivity", id: "sa_x", kind: "started", agentThreadId: "C" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "completed", items: [] } } });

    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Y", rootTurnId: "B", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 21,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");

    // Interrupting A must NOT detach Y or unsubscribe C while B owns Y
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("C:Y").detached, false);
    assert.equal(unsubRaw.includes("C"), false);
  }

  // Finding 3: Legacy conversationId on independently bridge-managed child thread C never inherits P's accept_for_session
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client._getOrCreateTracker("P", "PA", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._linkChildThread("C", "P", "PA", "subAgentActivity");
    // Independently bridge-owned turns on C (defer & decline)
    client._getOrCreateTracker("C", "C1", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("C", "C2", "decline", { fromNotificationOnly: false, bridgeOwned: true });

    client._handleServerRequest(client.activeConn, {
      id: 31,
      method: "execCommandApproval",
      params: { conversationId: "C", callId: "call_leg", command: ["ls"], cwd: "/tmp" },
    });
    assert.equal(replies.length, 0, "ambiguous independently bridge-owned child must never inherit parent accept_for_session");
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "P", turnId: "PA" })).pendingApprovals.length, 0);
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "C" })).pendingApprovals.length, 1);
  }

  // Finding 4: Empty availableDecisions: [] blocks auto-replies and manual replies for both command and fileChange
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
      for (const policy of ["accept_once", "accept_for_session", "decline"]) {
        assert.equal(client._tryAutoRespond(method, { availableDecisions: [] }, policy), null);
      }
      assert.equal(
        client._tryAutoRespond(method, { availableDecisions: ["decline", "cancel"] }, "accept_for_session"),
        null
      );
      assert.deepEqual(
        client._tryAutoRespond(method, { availableDecisions: ["accept", "cancel"] }, "decline"),
        { decision: "cancel" }
      );
    }
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client.pendingApprovals.set("apr_empty_cmd", {
      approvalId: "apr_empty_cmd",
      rpcId: 41,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "T", turnId: "U", availableDecisions: [] },
      originThreadId: "T",
      originTurnId: "U",
      createdAt: Date.now(),
      conn: client.activeConn,
    });
    client.pendingApprovals.set("apr_fc_restricted", {
      approvalId: "apr_fc_restricted",
      rpcId: 42,
      method: "item/fileChange/requestApproval",
      params: { threadId: "T", turnId: "U", availableDecisions: ["decline", "cancel"] },
      originThreadId: "T",
      originTurnId: "U",
      createdAt: Date.now(),
      conn: client.activeConn,
    });
    await assert.rejects(
      client.respondToApproval({ approvalId: "apr_empty_cmd", decision: "accept", waitTimeoutMs: 0 }),
      /not in availableDecisions/i
    );
    await assert.rejects(
      client.respondToApproval({ approvalId: "apr_fc_restricted", decision: "acceptForSession", waitTimeoutMs: 0 }),
      /not in availableDecisions/i
    );
  }

  // Finding 5: Listing, zero-wait ack, and positive wait always agree on the verified owner B (never stale provisional A)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveB;
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "P", status: { type: "idle" } } };
      if (method === "turn/start") return new Promise((r) => (resolveB = r));
      throw new Error(method);
    };
    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");

    const runB = client.runTurn({ mode: "resume", threadId: "P", prompt: "B", approvalHandling: "defer", waitTimeoutMs: 500 });
    while (!resolveB) await new Promise((r) => setImmediate(r));

    client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "B", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 51,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", command: "pytest" },
    });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "P", turnId: "B", item: { type: "subAgentActivity", id: "sa_b", kind: "started", agentThreadId: "C" } },
    });
    resolveB({ turn: { id: "B" } });
    const pausedB = await runB;
    assert.equal(pausedB.status, "awaiting_approval");
    assert.equal(pausedB.turnId, "B");
    const aprId = pausedB.pendingApprovals[0].approvalId;
    assert.equal(pausedB.pendingApprovals[0].rootTurnId, "B");

    const listedB = (await executeTool(client, "codex_pending_approvals", { threadId: "P", turnId: "B" })).pendingApprovals;
    assert.equal(listedB.length, 1);
    assert.equal(listedB[0].rootTurnId, "B");

    const ack = await executeTool(client, "codex_approval_respond", { approvalId: aprId, decision: "accept", waitTimeoutMs: 0 });
    assert.equal(ack.rootThreadId, "P");
    assert.equal(ack.rootTurnId, "B");
  }

  // Finding 6: Out-of-order rootTurnId before parent turn/start resolves -> interrupting parent cleans up child & approval completely
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const unsubRaw = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client._rawRequestOnConn = async (_conn, method, params) => {
      if (method === "thread/unsubscribe") unsubRaw.push(params.threadId);
      return { status: "unsubscribed" };
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
      unsubRaw.push(tid);
    };
    let resolveP;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "P" } };
      if (method === "turn/start") return new Promise((r) => (resolveP = r));
      throw new Error(method);
    };

    const runP = client.runTurn({ prompt: "P", approvalHandling: "defer", waitTimeoutMs: 50 });
    while (!resolveP) await new Promise((r) => setImmediate(r));
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 61,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", command: "ls" },
    });
    resolveP({ turn: { id: "A" } });
    const paused = await runP;
    assert.equal(paused.status, "awaiting_approval");

    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(client.turns.get("C:X").detached, true);
    assert.equal(client.hasActiveWork(), false);
    assert.equal(unsubRaw.includes("C"), true);
  }

  // Finding 7: Early G turn/started(rootTurnId: A) followed by direct parentThreadId: C & subAgentActivity preserves P -> C -> G
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });

    // G arrives with rootTurnId: A BEFORE direct parentage to C arrives
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({ method: "thread/started", params: { thread: { id: "G", parentThreadId: "C" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_g", kind: "started", agentThreadId: "G" } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 71,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", command: "make" },
    });

    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "P", turnId: "A" })).pendingApprovals.length, 1);
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "C", turnId: "X" })).pendingApprovals.length, 1);

    // Interrupting C must retire G's approval and detach G
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(client.turns.get("G:Y").detached, true);
  }

  // Finding 8: Synchronous thread/closed right after turn/start RPC response fails tracker immediately & prevents late auto-accept
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "T_SYNC" } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          // Deliver turn/start response AND thread/closed back-to-back synchronously before runTurn resumes
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "U_SYNC" } } }));
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "T_SYNC" } }));
        });
      }
    };

    const res = await client.runTurn({ prompt: "sync close", approvalHandling: "accept_once", waitTimeoutMs: 50 });
    assert.equal(res.status, "failed");
    assert.match(res.turnError.message, /closed unexpectedly/i);
    assert.equal(client.hasActiveWork(), false);

    // Subsequent approval on closed turn must NOT auto-accept
    client._handleServerRequest(conn, {
      id: 81,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "T_SYNC", turnId: "U_SYNC", command: "echo nope" },
    });
    assert.equal(replies.length, 0);
  }

  // Finding 9: serverRequest/resolved enforces strict RPC ID equality (numeric 7 !== string "7")
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client._handleServerRequest(client.activeConn, {
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "P", turnId: "U", command: "num 7" },
    });
    client._handleServerRequest(client.activeConn, {
      id: "7",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "P", turnId: "U", command: "str 7" },
    });
    assert.equal(client.pendingApprovals.size, 2);
    client._handleNotification({ method: "serverRequest/resolved", params: { threadId: "P", requestId: 7 } });
    assert.equal(client.pendingApprovals.size, 1);
    assert.equal(Array.from(client.pendingApprovals.values())[0].rpcId, "7");
  }

  // Finding 10: Detached review cleanup (source auxiliary turn linked to reviewThreadId + malformed review/start missing turn.id)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const unsub = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.safeUnsubscribe = async (tid) => {
      unsub.push(tid);
      client.subscribedThreads.delete(tid);
    };
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "SRC" } };
      if (method === "review/start") {
        client._handleNotification({ method: "turn/started", params: { threadId: "SRC", turn: { id: "AUX", status: "inProgress" } } });
        client._handleNotification({ method: "thread/started", params: { thread: { id: "DET", parentThreadId: "SRC" } } });
        return { reviewThreadId: "DET", turn: { id: "REV_T" } };
      }
      throw new Error(method);
    };
    await client.runReview({ cwd: "/tmp", waitTimeoutMs: 10 });
    client._handleNotification({ method: "turn/completed", params: { threadId: "DET", turn: { id: "REV_T", status: "completed", items: [] } } });
    assert.equal(client.subscribedThreads.size, 0);
    assert.equal(client.hasActiveWork(), false);
    assert.equal(unsub.includes("SRC"), true);
    assert.equal(unsub.includes("DET"), true);

    // Malformed review/start returning reviewThreadId without turn.id must unsubscribe both SRC and D
    const unsub2 = [];
    client.safeUnsubscribe = async (tid) => {
      unsub2.push(tid);
      client.subscribedThreads.delete(tid);
    };
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "SRC2" } };
      if (method === "review/start") return { reviewThreadId: "D_BAD", turn: {} };
      throw new Error(method);
    };
    await assert.rejects(client.runReview({ cwd: "/tmp", waitTimeoutMs: 10 }), /did not return a turn\.id/i);
    assert.equal(client.subscribedThreads.has("SRC2"), false);
    assert.equal(client.subscribedThreads.has("D_BAD"), false);
    assert.equal(unsub2.includes("SRC2"), true);
    assert.equal(unsub2.includes("D_BAD"), true);
  }

  // P3: resolvedApprovalHistory is bounded (does not grow without limit)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    for (let i = 0; i < 300; i++) {
      client._recordResolvedApproval(`apr_hist_${i}`, { resolvedAt: Date.now(), method: "m", resolvedBy: "server" });
    }
    assert.ok(client.resolvedApprovalHistory.size <= 200, `Expected <=200 history entries, got ${client.resolvedApprovalHistory.size}`);
    assert.equal(client.resolvedApprovalHistory.has("apr_hist_0"), false);
    assert.equal(client.resolvedApprovalHistory.has("apr_hist_299"), true);
  }
});

test("round 2 adversarial regressions: 720-permutation child ordering, provisional isolation, sync close races, multi-level without intermediate edge, pre-bind agreement, and bounded close tracking", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );
  const { executeTool } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
  );

  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const rest = arr.slice(0, i).concat(arr.slice(i + 1));
      for (const p of permutations(rest)) out.push([arr[i], ...p]);
    }
    return out;
  }

  // P1-A (720-permutation sweeps): Child turn/started independently ordered for BOTH thread-only child AND reused child with stale link.parentTurnId=A
  for (const variant of ["thread_only_child", "reused_child_stale_link"]) {
    const events = ["resolveA", "resolveB", "startedA", "startedB", "startedChild", "reqChild"];
    const allOrders = permutations(events);
    assert.equal(allOrders.length, 720);
    for (const order of allOrders) {
      const client = new CodexAppServerClient({ idleShutdownMs: 0 });
      const replies = [];
      const starts = [];
      client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
      client._writeJsonOnConn = (_conn, msg) => {
        if (msg.method === undefined) replies.push(msg);
      };
      client.safeUnsubscribe = async (tid) => {
        client.subscribedThreads.delete(tid);
      };
      client.request = async (method) => {
        if (method === "thread/resume") return { thread: { id: "P", status: { type: "idle" } } };
        if (method === "turn/start") return new Promise((r) => starts.push(r));
        throw new Error(method);
      };

      const pA = client.runTurn({
        mode: "resume",
        threadId: "P",
        prompt: "A",
        approvalHandling: "accept_for_session",
        waitTimeoutMs: 0,
      });
      const pB = client.runTurn({
        mode: "resume",
        threadId: "P",
        prompt: "B",
        approvalHandling: "decline",
        waitTimeoutMs: 0,
      });
      while (starts.length < 2) await new Promise((r) => setImmediate(r));

      if (variant === "thread_only_child") {
        client._handleNotification({
          method: "thread/started",
          params: { thread: { id: "C", parentThreadId: "P" } },
        });
      } else {
        // Reused child with stale thread-level link pointing to A
        client._linkChildThread("C", "P", "A", "subAgentActivity");
      }

      for (const ev of order) {
        if (ev === "resolveA") {
          starts[0]({ turn: { id: "A" } });
          await pA;
        } else if (ev === "resolveB") {
          starts[1]({ turn: { id: "B" } });
          await pB;
        } else if (ev === "startedA") {
          client._handleNotification({
            method: "turn/started",
            params: { threadId: "P", turn: { id: "A", status: "inProgress" } },
          });
        } else if (ev === "startedB") {
          client._handleNotification({
            method: "turn/started",
            params: { threadId: "P", turn: { id: "B", status: "inProgress" } },
          });
        } else if (ev === "startedChild") {
          client._handleNotification({
            method: "turn/started",
            params: { threadId: "C", turn: { id: "CY", rootTurnId: "B", status: "inProgress" } },
          });
        } else if (ev === "reqChild") {
          client._handleServerRequest(client.activeConn, {
            id: 707,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "C", turnId: "CY", availableDecisions: ["accept", "cancel"] },
          });
        }
      }

      assert.equal(replies.length, 1, `${variant} order=${order.join(",")} should emit 1 reply`);
      assert.equal(
        replies[0].result.decision,
        "cancel",
        `${variant} order=${order.join(",")} leaked decision=${replies[0].result.decision}`
      );
    }
  }

  // P1-A (legacy callback on reused internal child): sole active child turn with rootTurnId=B overrides stale link.parentTurnId=A
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._getOrCreateTracker("P", "A", "accept_for_session", {
      fromNotificationOnly: false,
      bridgeOwned: true,
    });
    client._getOrCreateTracker("P", "B", "decline", {
      fromNotificationOnly: false,
      bridgeOwned: true,
    });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "C", turn: { id: "CY", rootTurnId: "B", status: "inProgress" } },
    });

    client._handleServerRequest(client.activeConn, {
      id: 708,
      method: "execCommandApproval",
      params: { conversationId: "C", callId: "call_reused_leg", command: ["rm", "-rf", "/tmp/x"], cwd: "/tmp" },
    });
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].result.decision, { denied: { rejection: "Declined by caller" } });
  }

  // P1-B: Provisional ownership under A must NEVER migrate to unrelated later start B (and interrupting A detaches C/X & retires its approval)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const unsubRaw = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async (_conn, method, params) => {
      if (method === "thread/unsubscribe") unsubRaw.push(params.threadId);
      return { status: "unsubscribed" };
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveB;
    let turnStartCall = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "P" } };
      if (method === "thread/resume") return { thread: { id: "P", status: { type: "active" } } };
      if (method === "turn/start") {
        turnStartCall++;
        if (turnStartCall === 1) return { turn: { id: "A" } };
        return new Promise((r) => (resolveB = r));
      }
      throw new Error(method);
    };

    const resA = await client.runTurn({ prompt: "A", approvalHandling: "defer", waitTimeoutMs: 0 });
    assert.equal(resA.turnId, "A");
    client._handleNotification({
      method: "thread/started",
      params: { thread: { id: "C", parentThreadId: "P" } },
    });
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "C", turn: { id: "CX", status: "inProgress" } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 709,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "CX", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(client.pendingApprovals.size, 1);

    const runB = client.runTurn({
      mode: "resume",
      threadId: "P",
      prompt: "B",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 0,
    });
    while (!resolveB) await new Promise((r) => setImmediate(r));

    // Interrupt A before B's turn/start resolves -> must decline/retire C/X's provisional approval and detach C/X
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } },
    });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
    assert.equal(client.turns.get("C:CX").detached, true);

    // Resolving B afterwards must NOT auto-accept anything
    resolveB({ turn: { id: "B" } });
    await runB;
    assert.equal(replies.length, 1);
  }

  // P1-C: Unexpected thread/closed sync JSON-RPC races (two concurrent resumes + single start with immediate approval)
  {
    // Race 1: Two concurrent resumes followed synchronously by thread/closed -> BOTH fail, neither can auto-accept
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    const turnStartIds = [];
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(
            conn,
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "P_CONC_CLOSE", status: { type: "idle" } } } })
          );
        });
      } else if (msg.method === "turn/start") {
        turnStartIds.push(msg.id);
        if (turnStartIds.length === 2) {
          queueMicrotask(() => {
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: turnStartIds[0], result: { turn: { id: "U1" } } }));
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: turnStartIds[1], result: { turn: { id: "U2" } } }));
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "P_CONC_CLOSE" } }));
          });
        }
      }
    };

    const [r1, r2] = await Promise.all([
      client.runTurn({ mode: "resume", threadId: "P_CONC_CLOSE", prompt: "1", approvalHandling: "accept_for_session", waitTimeoutMs: 50 }),
      client.runTurn({ mode: "resume", threadId: "P_CONC_CLOSE", prompt: "2", approvalHandling: "accept_for_session", waitTimeoutMs: 50 }),
    ]);
    assert.equal(r1.status, "failed");
    assert.equal(r2.status, "failed");
    assert.equal(client.hasActiveWork(), false);

    client._handleServerRequest(conn, {
      id: 710,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "P_CONC_CLOSE", turnId: "U1", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 0);

    // Race 2: Single start response + thread/closed + requestApproval all delivered synchronously before continuation resumes
    const client2 = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies2 = [];
    const conn2 = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client2.activeConn = conn2;
    client2._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies2.push(msg);
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "P_SYNC_APR" } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "U_SYNC_APR" } } }));
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "P_SYNC_APR" } }));
          client2._handleStdoutLine(
            conn2,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 711,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "P_SYNC_APR", turnId: "U_SYNC_APR", availableDecisions: ["accept", "cancel"] },
            })
          );
        });
      }
    };

    const res2 = await client2.runTurn({ prompt: "sync apr", approvalHandling: "accept_for_session", waitTimeoutMs: 50 });
    assert.equal(res2.status, "failed");
    assert.equal(replies2.length, 0, "post-closure approval arriving synchronously must never auto-accept");
    assert.equal(client2.pendingApprovals.size, 0);
    assert.equal(client2.hasActiveWork(), false);
  }

  // P2-A: Multi-level lineage P/A -> C/X (rootTurnId: A, no direct C->P link) -> G/Y (rootTurnId: A, explicit C/X->G) preserves C:X -> P:A
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    // Note: NO direct C -> P link in parentByChildThread! Only C/X turn with rootTurnId: A.
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } },
    });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_cx_g", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 712,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });

    const lineage = client._resolveApprovalLineage("G", "Y");
    assert.deepEqual(
      lineage.ancestors.map((a) => `${a.threadId}:${a.turnId}`),
      ["C:X", "P:A"]
    );
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "C", turnId: "X" })).pendingApprovals.length, 1);
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "P", turnId: "A" })).pendingApprovals.length, 1);

    // Interrupting C/X must detach G/Y and decline/retire G/Y's approval
    client._handleNotification({
      method: "turn/completed",
      params: { threadId: "C", turn: { id: "X", status: "interrupted", items: [] } },
    });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
    assert.equal(client.turns.get("G:Y").detached, true);
  }

  // P2-B: Listing, zero-wait ack, and positive-wait respond ALL agree on B BEFORE B's turn/start binds (never fall back to stale provisional A)
  for (const waitMode of [0, 50]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = () => {};
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveB;
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "P", status: { type: "active" } } };
      if (method === "turn/start") return new Promise((r) => (resolveB = r));
      throw new Error(method);
    };

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({
      method: "thread/started",
      params: { thread: { id: "C", parentThreadId: "P" } },
    });
    client._handleServerRequest(client.activeConn, {
      id: 713,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", command: "pytest" },
    });

    // Start B (do NOT resolve B yet), then establish explicit B lineage
    const runB = client.runTurn({
      mode: "resume",
      threadId: "P",
      prompt: "B",
      approvalHandling: "defer",
      waitTimeoutMs: 0,
    });
    while (!resolveB) await new Promise((r) => setImmediate(r));

    client._handleNotification({
      method: "turn/started",
      params: { threadId: "C", turn: { id: "X", rootTurnId: "B", status: "inProgress" } },
    });

    const listedAll = (await executeTool(client, "codex_pending_approvals", {})).pendingApprovals;
    assert.equal(listedAll.length, 1);
    assert.equal(listedAll[0].rootThreadId, "P");
    assert.equal(listedAll[0].rootTurnId, "B");
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "P", turnId: "A" })).pendingApprovals.length, 0);

    const resp = await executeTool(client, "codex_approval_respond", {
      approvalId: listedAll[0].approvalId,
      decision: "accept",
      waitTimeoutMs: waitMode,
    });
    assert.equal(resp.resolved, true);
    assert.equal(resp.rootThreadId, "P");
    assert.equal(resp.rootTurnId, "B");

    resolveB({ turn: { id: "B" } });
    await runB;
  }

  // P2-C: Detached review sync thread/closed settles immediately; expected close on unsubscribed internal child retires newly arrived approval
  {
    // Subcase 1: Detached review/start + synchronous thread/closed on detached thread D
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "SRC_REV" } } }));
        });
      } else if (msg.method === "review/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(
            conn,
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { reviewThreadId: "DET_REV_CLOSED", turn: { id: "REV_T1" } } })
          );
          client._handleStdoutLine(
            conn,
            JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "DET_REV_CLOSED" } })
          );
        });
      }
    };

    const revRes = await client.runReview({ cwd: "/tmp", waitTimeoutMs: 50 });
    assert.equal(revRes.status, "failed");
    assert.match(revRes.turnError.message, /closed unexpectedly/i);
    assert.equal(client.subscribedThreads.size, 0);
    assert.equal(client.hasActiveWork(), false);

    // Subcase 2: Expected close on unsubscribed internal child detaches late tracker AND retires newly arrived approval
    const client2 = new CodexAppServerClient({ idleShutdownMs: 0 });
    client2.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client2._writeJsonOnConn = () => {};
    client2.expectedThreadCloses.set("C_EXP", 1);
    client2.internalChildThreads.add("C_EXP");
    client2._handleNotification({
      method: "turn/started",
      params: { threadId: "C_EXP", turn: { id: "CX_LATE", status: "inProgress" } },
    });
    client2._handleServerRequest(client2.activeConn, {
      id: 714,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C_EXP", turnId: "CX_LATE", command: "ls" },
    });
    assert.equal(client2.hasActiveWork(), true);

    client2._handleNotification({ method: "thread/closed", params: { threadId: "C_EXP" } });
    assert.equal(client2.turns.get("C_EXP:CX_LATE").detached, true);
    assert.equal(client2.pendingApprovals.size, 0);
    assert.equal(client2.hasActiveWork(), false);
  }

  // P3: Close tracking retains zero unbounded state after 300 completed/unsubscribed/closed threads or 300 unexpected closes
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
      client.expectedThreadCloses.set(tid, 1);
    };
    for (let i = 0; i < 300; i++) {
      const tid = `thr_bound_${i}`;
      client._markThreadSubscribed(tid);
      client._getOrCreateTracker(tid, `turn_${i}`, "defer", { fromNotificationOnly: false, bridgeOwned: true });
      client._handleNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: `turn_${i}`, status: "completed", items: [] } } });
      client._handleNotification({ method: "thread/closed", params: { threadId: tid } });
    }
    assert.equal(client.inFlightTurnStartsByThread.size, 0);
    assert.equal(client.inFlightReviewStarts.size, 0);
    assert.ok(client.turns.size <= 50, `Expected <=50 retained terminal turns, got ${client.turns.size}`);

    for (let i = 0; i < 300; i++) {
      client._handleNotification({ method: "thread/closed", params: { threadId: `thr_unexp_bound_${i}` } });
    }
    assert.equal(client.inFlightTurnStartsByThread.size, 0);
    assert.equal(client.inFlightReviewStarts.size, 0);
  }
});

test("round 3 structural regressions: latched ambiguity across sibling exit, provisional pin vs subsequent delegation, reused grandchild root attribution, closed resumed child isolation, 60 unrelated closes eviction immunity, and pre-terminal late approval retirement", async () => {
  const { CodexAppServerClient } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
  );

  // R3-1: Ambiguous child approval queued while A (accept) and B (decline) coexist must NOT acquire A's policy after B exits
  for (const variant of ["thread_only", "stale_link"]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("P", "B", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");

    if (variant === "thread_only") {
      client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });
    } else {
      client._linkChildThread("C", "P", "A", "subAgentActivity");
    }

    client._handleServerRequest(client.activeConn, {
      id: 801,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "CX", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 0);

    // Interrupt B so only A remains active, then deliver delayed turn/started(A) before C/X(rootTurnId: B)
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "B", status: "interrupted", items: [] } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "P", turn: { id: "A", status: "inProgress" } } });
    assert.equal(replies.length, 0, `${variant}: ambiguous approval must not adopt surviving A's accept policy`);

    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "CX", rootTurnId: "B", status: "inProgress" } } });
    assert.equal(replies.length, 0, `${variant}: terminal B must never authorize auto-accept`);
  }

  // R3-2: Provisional approval under P:A must NOT migrate when P:B later delegates to C via subAgentActivity
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveB;
    let turnStartSeq = 0;
    client.request = async (method) => {
      if (method === "thread/start") return { thread: { id: "P" } };
      if (method === "thread/resume") return { thread: { id: "P", status: { type: "active" } } };
      if (method === "turn/start") {
        if (++turnStartSeq === 1) return { turn: { id: "A" } };
        return new Promise((r) => (resolveB = r));
      }
      throw new Error(method);
    };

    await client.runTurn({ prompt: "A", approvalHandling: "defer", waitTimeoutMs: 0 });
    client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "CX", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 802,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "CX", availableDecisions: ["accept", "cancel"] },
    });

    const runB = client.runTurn({ mode: "resume", threadId: "P", prompt: "B", approvalHandling: "accept_for_session", waitTimeoutMs: 0 });
    while (!resolveB) await new Promise((r) => setImmediate(r));

    // B delegates to C for a distinct task C/Y while C/X is still provisionally owned by A
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "P", turnId: "B", item: { type: "subAgentActivity", id: "sa_b_re", kind: "started", agentThreadId: "C" } },
    });

    // Interrupt A -> must retire/decline C/X and detach C/X
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
    assert.equal(client.turns.get("C:CX").detached, true);

    resolveB({ turn: { id: "B" } });
    await runB;
    assert.equal(replies.length, 1);
  }

  // R3-3: Reused grandchild G with explicit rootTurnId=B resolves through C:Z -> P:B (never stale C:X -> P:A) even without direct C -> P edge
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("P", "B", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");

    // No direct C -> P edge; C has both C/X (root A) and C/Z (root B); G has stale link G -> C/X
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", rootTurnId: "B", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_cx_g", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "B", status: "inProgress" } } });

    const lineage = client._resolveApprovalLineage("G", "Y");
    assert.deepEqual(
      lineage.ancestors.map((a) => `${a.threadId}:${a.turnId}`),
      ["C:Z", "P:B"]
    );

    client._handleServerRequest(client.activeConn, {
      id: 803,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
  }

  // R3-4: Closed independently resumed child C (decline) must NEVER inherit parent P/A's accept_for_session
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "C", status: { type: "idle" } } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "C_TURN" } } }));
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "C" } }));
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 804,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "C", turnId: "C_TURN", availableDecisions: ["accept", "cancel"] },
            })
          );
        });
      }
    };

    const res = await client.runTurn({ mode: "resume", threadId: "C", prompt: "child", approvalHandling: "decline", waitTimeoutMs: 50 });
    assert.equal(res.status, "failed");
    assert.equal(replies.length, 0, "closed resumed child must never inherit parent accept_for_session");
    assert.equal(client.pendingApprovals.size, 0);
  }

  // R3-5: 60 unrelated unexpected thread/closed events before runTurn resumes must NOT evict P's unexpected closure
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "P_NO_EVICT" } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "U_NO_EVICT" } } }));
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "P_NO_EVICT" } }));
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 805,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "P_NO_EVICT", turnId: "U_NO_EVICT", availableDecisions: ["accept", "cancel"] },
            })
          );
          for (let i = 0; i < 60; i++) {
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: `UNREL_${i}` } }));
          }
        });
      }
    };

    const res = await client.runTurn({ prompt: "no evict", approvalHandling: "accept_for_session", waitTimeoutMs: 50 });
    assert.equal(res.status, "failed");
    assert.equal(replies.length, 0);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(client.hasActiveWork(), false);
  }

  // R3-6: Earlier turn/started before synchronous response/close/approval still retires late approval for BOTH runTurn and detached runReview
  {
    // Ordinary turn
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "P_PRE_TERM" } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "P_PRE_TERM", turn: { id: "U_PRE_TERM", status: "inProgress" } } }));
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "U_PRE_TERM" } } }));
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "P_PRE_TERM" } }));
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 806,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "P_PRE_TERM", turnId: "U_PRE_TERM", availableDecisions: ["accept", "cancel"] },
            })
          );
        });
      }
    };

    const res = await client.runTurn({ prompt: "pre-term", approvalHandling: "accept_for_session", waitTimeoutMs: 50 });
    assert.equal(res.status, "failed");
    assert.equal(replies.length, 0);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(client.hasActiveWork(), false);

    // Detached review
    const client2 = new CodexAppServerClient({ idleShutdownMs: 0 });
    const conn2 = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client2.activeConn = conn2;
    client2.safeUnsubscribe = async (tid) => {
      client2.subscribedThreads.delete(tid);
    };
    client2._writeJsonOnConn = (_c, msg) => {
      if (msg.method === "thread/start") {
        queueMicrotask(() => {
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "SRC_PRE_TERM" } } }));
        });
      } else if (msg.method === "review/start") {
        queueMicrotask(() => {
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "DET_PRE_TERM", turn: { id: "REV_PRE_TERM", status: "inProgress" } } }));
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { reviewThreadId: "DET_PRE_TERM", turn: { id: "REV_PRE_TERM" } } }));
          client2._handleStdoutLine(conn2, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "DET_PRE_TERM" } }));
          client2._handleStdoutLine(
            conn2,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 807,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "DET_PRE_TERM", turnId: "REV_PRE_TERM", availableDecisions: ["accept", "cancel"] },
            })
          );
        });
      }
    };

    const revRes = await client2.runReview({ cwd: "/tmp", waitTimeoutMs: 50 });
    assert.equal(revRes.status, "failed");
    assert.equal(client2.pendingApprovals.size, 0);
    assert.equal(client2.subscribedThreads.size, 0);
    assert.equal(client2.hasActiveWork(), false);
  }

  // R4-1: Concurrent resume of child C (accept_for_session) must NOT hide existing C/X(root:A) from A's cleanup or auto-accept C/X
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveChildResume;
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "C", status: { type: "active" } } };
      if (method === "turn/start") return new Promise((r) => (resolveChildResume = r));
      throw new Error(method);
    };

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 808,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(client.pendingApprovals.size, 1);

    // Independently resume C with accept_for_session while C/X is still pending under P/A
    const runC = client.runTurn({ mode: "resume", threadId: "C", prompt: "own", approvalHandling: "accept_for_session", waitTimeoutMs: 0 });
    while (!resolveChildResume) await new Promise((r) => setImmediate(r));

    // Even before A is interrupted, turn/started(C/Y) must NEVER let C's in-flight accept_for_session accept C/X!
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Y", status: "inProgress" } } });
    assert.equal(replies.length, 0);

    // Interrupting A must still detach C/X and decline/retire C/X's approval (without breaking C's resume)
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
    assert.equal(client.turns.get("C:X").detached, true);

    resolveChildResume({ turn: { id: "Y" } });
    await runC;
    assert.equal(replies.length, 1);
  }

  // R4-2: Completed intermediate C/X(root:A) must NOT displace live explicit delegation C/Z(root:null) -> G for G/Y(root:A)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    const { executeTool } = await import(
      pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
    );

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "completed", items: [] } } });

    // Live C/Z without rootTurnId explicitly delegates to G
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "Z", item: { type: "subAgentActivity", id: "sa_cz_g", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 809,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });

    const lineage = client._resolveApprovalLineage("G", "Y");
    assert.deepEqual(
      lineage.ancestors.map((a) => `${a.threadId}:${a.turnId}`),
      ["C:Z", "P:A"]
    );
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "C", turnId: "Z" })).pendingApprovals.length, 1);

    // Interrupting C/Z must detach G/Y and decline/retire G/Y's approval
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "Z", status: "interrupted", items: [] } } });
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
    assert.equal(client.turns.get("G:Y").detached, true);
  }

  // R4-3: Provisional C/X tracker & approval stay jointly pinned to P:A when P:B delegates to C for C/Y(root:B) and B is interrupted
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 810,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", availableDecisions: ["accept", "cancel"] },
    });

    // B delegates to C for distinct C/Y(root:B), then B is interrupted
    client._getOrCreateTracker("P", "B", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "P", turnId: "B", item: { type: "subAgentActivity", id: "sa_pb_c", kind: "started", agentThreadId: "C" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Y", rootTurnId: "B", status: "inProgress" } } });

    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "B", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("C:Y").detached, true, "B's child C/Y must be detached when B is interrupted");
    assert.equal(client.turns.get("C:X").detached, false, "A's provisional child C/X must remain attached when B is interrupted");
    assert.equal(client.pendingApprovals.size, 1, "A's provisional approval must remain pending when B is interrupted");
    assert.equal(replies.length, 0);

    // Now interrupting A detaches C/X and declines/retires C/X's approval
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("C:X").detached, true);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
  }

  // R5-1: Child message delta after B exits must NOT stamp a tracker pin that bypasses latched requiresExactOwner ambiguity
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client._getOrCreateTracker("P", "B", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({ method: "thread/started", params: { thread: { id: "C", parentThreadId: "P" } } });

    // Queue C/X while A and B coexist -> latches requiresExactOwner=true
    client._handleServerRequest(client.activeConn, {
      id: 811,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "CX", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 0);

    // Interrupt B, then deliver message delta creating C:CX before turn/started(C:CX, root:B)
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "B", status: "interrupted", items: [] } } });
    client._handleNotification({ method: "item/agentMessage/delta", params: { threadId: "C", turnId: "CX", itemId: "m1", delta: "hi" } });
    client._handleNotification({ method: "turn/started", params: { threadId: "P", turn: { id: "A", status: "inProgress" } } });
    assert.equal(replies.length, 0, "newly created tracker must not pin surviving A and bypass requiresExactOwner");

    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "CX", rootTurnId: "B", status: "inProgress" } } });
    assert.equal(replies.length, 0);
  }

  // R5-2: Independently resumed child C (decline) receiving synchronous turn/started(C/Y, rootTurnId:A) + approval (with or without close) must NEVER inherit P/A's accept
  for (const withClose of [false, true]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "C", status: { type: "idle" } } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "Y" } } }));
          if (withClose) {
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "C" } }));
          }
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "C", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } }));
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 812,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "C", turnId: "Y", availableDecisions: ["accept", "cancel"] },
            })
          );
        });
      }
    };

    const res = await client.runTurn({ mode: "resume", threadId: "C", prompt: "own", approvalHandling: "decline", waitTimeoutMs: 20 });
    if (withClose) {
      assert.equal(res.status, "failed");
      assert.equal(replies.length, 0);
      assert.equal(client.pendingApprovals.size, 0);
    } else {
      assert.equal(replies.length, 1);
      assert.equal(replies[0].result.decision, "cancel", "resumed child with decline must apply decline, never parent accept");
    }
  }

  // R5-3: Stale terminal intermediate C/X (ownerTurnKey:P:A, no rootTurnId) must NOT override live C/Z(root:B) for G/Y(root:B)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    // C/X starts under P:A with no rootTurnId (gets exact ownerTurnKey: "P:A") and spawns G
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_cx_g2", kind: "started", agentThreadId: "G" } },
    });

    // B starts on P, C/Z runs under B and delegates to G before C/X completes, then C/X completes
    client._getOrCreateTracker("P", "B", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", rootTurnId: "B", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "Z", item: { type: "subAgentActivity", id: "sa_cz_g2", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "completed", items: [] } } });

    // G/Y arrives with rootTurnId: B -> must resolve C:Z -> P:B (never terminal C:X -> P:B)
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "B", status: "inProgress" } } });
    const lineage = client._resolveApprovalLineage("G", "Y");
    assert.deepEqual(
      lineage.ancestors.map((a) => `${a.threadId}:${a.turnId}`),
      ["C:Z", "P:B"]
    );

    client._handleServerRequest(client.activeConn, {
      id: 813,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");

    // Interrupting C/Z detaches G/Y
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "Z", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("G:Y").detached, true);
  }

  // R6-1: Delayed turn/started(C/X, root:A) arriving during concurrent resume of C (accept_for_session) must NOT hijack C/X's existing P:A approval
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveChildResume;
    client.request = async (method) => {
      if (method === "thread/resume") return { thread: { id: "C", status: { type: "active" } } };
      if (method === "turn/start") return new Promise((r) => (resolveChildResume = r));
      throw new Error(method);
    };

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    // Queue C/X approval BEFORE C/X tracker exists
    client._handleServerRequest(client.activeConn, {
      id: 814,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "C", turnId: "X", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(client.pendingApprovals.size, 1);

    // Independently resume C with accept_for_session, then deliver delayed turn/started(C/X, root:A)
    const runC = client.runTurn({ mode: "resume", threadId: "C", prompt: "own", approvalHandling: "accept_for_session", waitTimeoutMs: 0 });
    while (!resolveChildResume) await new Promise((r) => setImmediate(r));

    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    assert.equal(replies.length, 0, "delayed turn/started for existing P:A-owned approval must not auto-accept under C's resume");

    // Interrupting A must detach C/X and decline/retire C/X's approval
    client._handleNotification({ method: "turn/completed", params: { threadId: "P", turn: { id: "A", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("C:X").detached, true);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");

    resolveChildResume({ turn: { id: "Y" } });
    await runC;
  }

  // R6-2: Legacy conversationId-only callback on resumed child C (decline) after turn/started(C/Y, root:A) (with and without sync close) must NEVER inherit P/A's accept
  for (const withClose of [false, true]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) replies.push(msg);
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "C", status: { type: "idle" } } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "Y" } } }));
          if (withClose) {
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "C" } }));
          }
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "C", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } }));
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 815,
              method: "execCommandApproval",
              params: { conversationId: "C", callId: "call_leg_r6", command: ["ls"], cwd: "/tmp" },
            })
          );
        });
      }
    };

    const res = await client.runTurn({ mode: "resume", threadId: "C", prompt: "own", approvalHandling: "decline", waitTimeoutMs: 20 });
    if (withClose) {
      assert.equal(res.status, "failed");
      assert.equal(replies.length, 0);
      assert.equal(client.pendingApprovals.size, 0);
    } else {
      assert.equal(replies.length, 1);
      assert.deepEqual(replies[0].result.decision, { denied: { rejection: "Declined by caller" } });
    }
  }

  // R6-3: Same-root sibling C/Z(root:A) must NOT steal interrupted C/X(root:A)'s explicitly delegated grandchild G/Y(root:A)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });

    client._getOrCreateTracker("P", "A", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_cx_g3", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 816,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });

    // Interrupt C/X while same-root sibling C/Z is still active -> G/Y must be detached and its approval cancelled
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("G:Y").detached, true);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
  }

  // R7-1: C/X(root:A) arriving during thread/resume (before turn/start) must NOT be stamped startedDuringBridgeStart or let legacy callback accept under C's resume
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client.safeUnsubscribe = async (tid) => {
      client.subscribedThreads.delete(tid);
    };
    let resolveResume;
    let resolveTurnStart;
    client.request = async (method) => {
      if (method === "thread/resume") return new Promise((r) => (resolveResume = r));
      if (method === "turn/start") return new Promise((r) => (resolveTurnStart = r));
      throw new Error(method);
    };

    client._getOrCreateTracker("P", "A", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    // Begin independent resume on C with accept_for_session (awaiting thread/resume, BEFORE turn/start!)
    const runC = client.runTurn({
      mode: "resume",
      threadId: "C",
      prompt: "own",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 0,
    });
    while (!resolveResume) await new Promise((r) => setImmediate(r));

    // Deliver C/X(root:A) during thread/resume (before turn/start is sent!)
    client._handleNotification({
      method: "turn/started",
      params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } },
    });
    assert.equal(client.turns.get("C:X").startedDuringBridgeStart, false);

    // Finish thread/resume so turn/start is now in flight with accept_for_session
    resolveResume({ thread: { id: "C", status: { type: "active" } } });
    while (!resolveTurnStart) await new Promise((r) => setImmediate(r));

    // Legacy conversationId-only callback arrives -> must respect P/A's decline, NEVER C's accept_for_session!
    client._handleServerRequest(client.activeConn, {
      id: 817,
      method: "execCommandApproval",
      params: { conversationId: "C", callId: "call_r7_1", command: ["ls"], cwd: "/tmp" },
    });
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].result.decision, { denied: { rejection: "Declined by caller" } });

    resolveTurnStart({ turn: { id: "Y" } });
    await runC;
  }

  // R7-2: Same-root C/Z explicitly delegating to G before C/X completes -> G/Y(root:A) routes through live C:Z -> P:A (not stale terminal C:X)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });
    const { executeTool } = await import(
      pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
    );

    client._getOrCreateTracker("P", "A", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_r7_x", kind: "started", agentThreadId: "G" } },
    });
    // C/Z under same root A explicitly delegates to G BEFORE C/X completes
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "Z", item: { type: "subAgentActivity", id: "sa_r7_z", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "completed", items: [] } } });

    // Now G/Y(root:A) arrives -> must resolve C:Z -> P:A and auto-cancel under P/A's decline
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } });
    const lineage = client._resolveApprovalLineage("G", "Y");
    assert.deepEqual(
      lineage.ancestors.map((a) => `${a.threadId}:${a.turnId}`),
      ["C:Z", "P:A"]
    );
    client._handleServerRequest(client.activeConn, {
      id: 818,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");

    // Also verify humanCommand (manual pending) appears under C:Z scope
    client._handleServerRequest(client.activeConn, {
      id: 819,
      method: "item/commandExecution/requestApproval",
      params: { kind: "humanCommand", threadId: "G", turnId: "Y", availableDecisions: ["accept"] },
    });
    assert.equal((await executeTool(client, "codex_pending_approvals", { threadId: "C", turnId: "Z" })).pendingApprovals.length, 1);
  }

  // R8-1: Later same-root delegation C/Z -> G must NOT retroactively re-authorize G/Y already pinned to bridge-owned C/X (defer)
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    client.activeConn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client._writeJsonOnConn = (_conn, msg) => {
      if (msg.method === undefined) replies.push(msg);
    };
    client._rawRequestOnConn = async () => ({ status: "unsubscribed" });

    client._getOrCreateTracker("P", "A", "accept_for_session", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");
    // Independently bridge-owned C/X with defer delegates to G
    client._getOrCreateTracker("C", "X", "defer", { fromNotificationOnly: false, bridgeOwned: true });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "X", item: { type: "subAgentActivity", id: "sa_r8_x", kind: "started", agentThreadId: "G" } },
    });
    client._handleNotification({ method: "turn/started", params: { threadId: "G", turn: { id: "Y", rootTurnId: "A", status: "inProgress" } } });
    client._handleServerRequest(client.activeConn, {
      id: 820,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "G", turnId: "Y", availableDecisions: ["accept", "cancel"] },
    });
    assert.equal(replies.length, 0);
    assert.equal(client.pendingApprovals.size, 1);

    // Same-root non-bridgeOwned C/Z delegates to G later -> must NOT move existing G/Y approval to C:Z -> P:A!
    client._handleNotification({ method: "turn/started", params: { threadId: "C", turn: { id: "Z", rootTurnId: "A", status: "inProgress" } } });
    client._handleNotification({
      method: "item/completed",
      params: { threadId: "C", turnId: "Z", item: { type: "subAgentActivity", id: "sa_r8_z", kind: "started", agentThreadId: "G" } },
    });
    assert.equal(replies.length, 0, "later C/Z delegation must not retroactively accept G/Y pinned to C:X");
    assert.equal(client.pendingApprovals.size, 1);

    // Interrupting C/X must still detach G/Y and cancel its approval
    client._handleNotification({ method: "turn/completed", params: { threadId: "C", turn: { id: "X", status: "interrupted", items: [] } } });
    assert.equal(client.turns.get("G:Y").detached, true);
    assert.equal(client.pendingApprovals.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.decision, "cancel");
  }

  // R8-2: Microtask-delivered C/X(root:A) between request("turn/start") entry and actual wire write must NOT be stamped startedDuringBridgeStart
  {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const wireOrder = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._getOrCreateTracker("P", "A", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    let turnStartId = null;
    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) {
        replies.push(msg);
        return;
      }
      wireOrder.push(msg.method);
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "C", status: { type: "idle" } } } }));
          // Deliver C/X(root:A) in the microtask between thread/resume resolution and turn/start wire write
          queueMicrotask(() => {
            wireOrder.push("X");
            client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } } }));
          });
        });
      } else if (msg.method === "turn/start") {
        turnStartId = msg.id;
        queueMicrotask(() => {
          client._handleStdoutLine(
            conn,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 821,
              method: "execCommandApproval",
              params: { conversationId: "C", callId: "call_r8_2", command: ["ls"], cwd: "/tmp" },
            })
          );
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: turnStartId, result: { turn: { id: "Y" } } }));
        });
      }
    };

    await client.runTurn({
      mode: "resume",
      threadId: "C",
      prompt: "own",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 10,
    });
    assert.deepEqual(wireOrder, ["thread/resume", "X", "turn/start"]);
    assert.equal(client.turns.get("C:X").startedDuringBridgeStart, false);
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].result.decision, { denied: { rejection: "Declined by caller" } });
  }

  // R9-1: Both command and legacy approvals arriving in the readyForTurnStart=true, turnStartSent=false interval must NEVER receive pre-dispatch accept
  for (const legacy of [false, true]) {
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    const replies = [];
    const conn = { closed: false, serverInfo: {}, pendingRequests: new Map() };
    client.activeConn = conn;
    client._getOrCreateTracker("P", "A", "decline", { fromNotificationOnly: false, bridgeOwned: true });
    client.subscribedThreads.add("P");
    client._linkChildThread("C", "P", "A", "subAgentActivity");

    let injectedPreDispatch = false;
    const origEnsure = client.ensureConnected.bind(client);
    client.ensureConnected = async () => {
      const res = await origEnsure();
      const states = client.inFlightTurnStartsByThread.get("C");
      const activeState = states ? states.values().next().value : null;
      if (!injectedPreDispatch && activeState?.readyForTurnStart && !activeState.turnStartSent) {
        injectedPreDispatch = true;
        // Approval arrives BEFORE turn/started(C/X, root:A) and BEFORE turn/start is written to the wire
        client._handleStdoutLine(
          conn,
          JSON.stringify(
            legacy
              ? {
                  jsonrpc: "2.0",
                  id: 822,
                  method: "execCommandApproval",
                  params: { conversationId: "C", callId: "call_r9_leg", command: ["ls"], cwd: "/tmp" },
                }
              : {
                  jsonrpc: "2.0",
                  id: 822,
                  method: "item/commandExecution/requestApproval",
                  params: { threadId: "C", turnId: "X", availableDecisions: ["accept", "cancel"] },
                }
          )
        );
        assert.equal(replies.length, 0, `legacy=${legacy}: must not emit pre-dispatch accept before turn/start hits the wire`);
        client._handleStdoutLine(
          conn,
          JSON.stringify({
            jsonrpc: "2.0",
            method: "turn/started",
            params: { threadId: "C", turn: { id: "X", rootTurnId: "A", status: "inProgress" } },
          })
        );
      }
      return res;
    };

    client._writeJsonOnConn = (_c, msg) => {
      if (msg.method === undefined) {
        replies.push(msg);
        return;
      }
      if (msg.method === "thread/resume") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "C", status: { type: "idle" } } } }));
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          client._handleStdoutLine(conn, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "Y" } } }));
        });
      }
    };

    await client.runTurn({
      mode: "resume",
      threadId: "C",
      prompt: "own",
      approvalHandling: "accept_for_session",
      waitTimeoutMs: 10,
    });
    assert.equal(injectedPreDispatch, true);
    assert.equal(replies.length, 1);
    if (legacy) {
      assert.deepEqual(replies[0].result.decision, { denied: { rejection: "Declined by caller" } });
    } else {
      assert.equal(replies[0].result.decision, "cancel");
    }
  }
});
