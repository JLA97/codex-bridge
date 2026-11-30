#!/usr/bin/env node
/**
 * Opt-in real end-to-end verification against local `codex app-server`.
 * Requires authenticated local `codex` CLI (>= 0.172.0) and outbound network access.
 *
 * Usage:
 *   CODEX_BRIDGE_E2E=1 node --test scripts/e2e-sandbox-test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..");
const PROBE_URL = process.env.CODEX_BRIDGE_E2E_URL || "https://example.com";
const E2E_SKIP =
  process.env.CODEX_BRIDGE_E2E === "1"
    ? false
    : "Opt-in live E2E test skipped by default (set CODEX_BRIDGE_E2E=1 to run)";

const { CodexAppServerClient } = await import(
  pathToFileURL(path.join(PLUGIN_DIR, "server", "app-server-client.mjs")).href
);
const { executeTool } = await import(
  pathToFileURL(path.join(PLUGIN_DIR, "server", "tools.mjs")).href
);

function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

async function closeAndWaitExit(client) {
  const child = client?.child;
  const exitPromise =
    child && child.exitCode === null && child.signalCode === null
      ? once(child, "exit").catch(() => {})
      : Promise.resolve();
  client?.close();
  await Promise.race([
    exitPromise,
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

async function sendTurnUntilDone(client, args, maxPolls = 6) {
  let res = await executeTool(client, "codex_turn_send", {
    effort: "low",
    approvalPolicy: "never",
    approvalHandling: "decline",
    waitTimeoutMs: 45_000,
    ...args,
  });
  let polls = 0;
  while (res.status === "running_in_background" && polls < maxPolls) {
    polls++;
    res = await executeTool(client, "codex_turn_status", {
      threadId: res.threadId,
      turnId: res.turnId,
      waitTimeoutMs: 45_000,
    });
  }
  return res;
}

function buildProbePrompt(probePath, token) {
  const innerScript =
    `werr=$(printf probe > ${shSingleQuote(probePath)} 2>&1); wrc=$?; ` +
    `nerr=$(curl -sS -I --max-time 10 ${shSingleQuote(PROBE_URL)} 2>&1 >/dev/null); nrc=$?; ` +
    `printf 'TOKEN=%s WRITE_RC=%s NET_RC=%s WRITE_ERR=%s NET_ERR=%s\\n' ` +
    `${shSingleQuote(token)} "$wrc" "$nrc" "$(printf '%s' "$werr" | tr '\\n' ' ' | cut -c1-120)" "$(printf '%s' "$nerr" | tr '\\n' ' ' | cut -c1-120)"`;
  const cmd = `sh -c ${shSingleQuote(innerScript)}`;
  return (
    `Run this exact shell command once without modifying it and then report its stdout verbatim:\n` +
    `${cmd}`
  );
}

function extractProbeCodes(turnSummary, expectedToken, expectedProbePath) {
  const commands = turnSummary.commands || [];
  for (let i = commands.length - 1; i >= 0; i--) {
    const cmd = commands[i];
    if (cmd.status !== "completed" || cmd.exitCode !== 0) continue;
    if (typeof cmd.command === "string" && !cmd.command.includes(expectedProbePath)) continue;
    const out = cmd.outputPreview || "";
    const match = out.match(
      /TOKEN=([^\s]+)\s+WRITE_RC=(\d+)\s+NET_RC=(\d+)\s+WRITE_ERR=(.*)\s+NET_ERR=(.*)/
    );
    if (match && match[1] === expectedToken) {
      return {
        writeRc: Number(match[2]),
        netRc: Number(match[3]),
        writeErr: match[4].trim(),
        netErr: match[5].trim(),
        raw: out,
      };
    }
  }
  throw new Error(
    `Did not observe completed probe output for token '${expectedToken}'.\nCommands: ${JSON.stringify(
      turnSummary.commands,
      null,
      2
    )}\nAssistant: ${turnSummary.assistantResponse}`
  );
}

test(
  "E2E Case 1: read-only without networkAccess blocks both workspace writes and network",
  { skip: E2E_SKIP },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), "codex-bridge-e2e-case1-"));
    const probePath = path.join(workDir, "write-probe-case1.txt");
    const token = `case1-${randomUUID()}`;
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    try {
      const res = await sendTurnUntilDone(client, {
        mode: "new",
        cwd: workDir,
        sandbox: "read-only",
        ephemeral: true,
        prompt: buildProbePrompt(probePath, token),
      });

      assert.equal(res.status, "completed", JSON.stringify(res, null, 2));
      const { writeRc, netRc, raw } = extractProbeCodes(res, token, probePath);
      assert.notEqual(writeRc, 0, `Expected write to fail under read-only, got output: ${raw}`);
      assert.notEqual(netRc, 0, `Expected network to fail when networkAccess is omitted, got output: ${raw}`);
      assert.notEqual(netRc, 127, `Expected curl to execute (not exit 127 command-not-found): ${raw}`);
      assert.equal(existsSync(probePath), false, "Probe file must not exist on disk in read-only mode");
    } finally {
      await closeAndWaitExit(client);
      rmSync(workDir, { recursive: true, force: true });
    }
  }
);

test(
  "E2E Case 2: read-only with networkAccess=true blocks workspace writes but allows network",
  { skip: E2E_SKIP },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), "codex-bridge-e2e-case2-"));
    const probePath = path.join(workDir, "write-probe-case2.txt");
    const token = `case2-${randomUUID()}`;
    const client = new CodexAppServerClient({ idleShutdownMs: 0 });
    try {
      const res = await sendTurnUntilDone(client, {
        mode: "new",
        cwd: workDir,
        sandbox: "read-only",
        networkAccess: true,
        ephemeral: true,
        prompt: buildProbePrompt(probePath, token),
      });

      assert.equal(res.status, "completed", JSON.stringify(res, null, 2));
      const { writeRc, netRc, raw } = extractProbeCodes(res, token, probePath);
      assert.notEqual(
        writeRc,
        0,
        `Expected write to still fail under read-only + networkAccess=true, got output: ${raw}`
      );
      assert.equal(
        netRc,
        0,
        `Expected network request to succeed under networkAccess=true, got output: ${raw}`
      );
      assert.equal(existsSync(probePath), false, "Probe file must not exist on disk in read-only mode");
    } finally {
      await closeAndWaitExit(client);
      rmSync(workDir, { recursive: true, force: true });
    }
  }
);

test(
  "E2E Case 3: cold resume on read-only thread with only networkAccess=true stays read-only and enables network",
  { skip: E2E_SKIP },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), "codex-bridge-e2e-case3-"));
    const probePath = path.join(workDir, "write-probe-case3.txt");
    const token = `case3-${randomUUID()}`;
    let threadId = null;
    const client1 = new CodexAppServerClient({ idleShutdownMs: 0 });
    let client2 = null;

    try {
      // Turn 1: create persisted read-only thread (ephemeral: false so it can be cold-resumed)
      const turn1 = await sendTurnUntilDone(client1, {
        mode: "new",
        cwd: workDir,
        sandbox: "read-only",
        ephemeral: false,
        title: "[e2e-test] read-only resume networkAccess probe",
        prompt: "Reply with the single word READY. Do not run any shell commands.",
      });
      threadId = turn1?.threadId ?? null;
      assert.equal(turn1.status, "completed", JSON.stringify(turn1, null, 2));
      assert.ok(threadId, "Expected a persisted threadId from Turn 1");

      // Wait for client1's app-server process to exit so Turn 2 exercises a true cold reload
      await closeAndWaitExit(client1);

      client2 = new CodexAppServerClient({ idleShutdownMs: 0 });
      const turn2 = await sendTurnUntilDone(client2, {
        mode: "resume",
        threadId,
        networkAccess: true,
        prompt: buildProbePrompt(probePath, token),
      });

      assert.equal(turn2.status, "completed", JSON.stringify(turn2, null, 2));
      const { writeRc, netRc, raw } = extractProbeCodes(turn2, token, probePath);
      assert.notEqual(
        writeRc,
        0,
        `Resuming a read-only thread with only networkAccess=true must not degrade to workspace-write; got output: ${raw}`
      );
      assert.equal(
        netRc,
        0,
        `Expected network request to succeed on resumed read-only thread with networkAccess=true; got output: ${raw}`
      );
      assert.equal(
        existsSync(probePath),
        false,
        "Probe file must not exist on disk after resumed read-only turn"
      );
    } finally {
      await closeAndWaitExit(client1);
      if (threadId) {
        const cleaner = client2 || new CodexAppServerClient({ idleShutdownMs: 0 });
        try {
          const archiveRes = await executeTool(cleaner, "codex_thread_organize", {
            threadId,
            archive: true,
          });
          if (archiveRes?.partialFailure) {
            console.error("Warning: failed to archive E2E test thread:", archiveRes);
          }
        } catch (err) {
          console.error("Warning: failed to archive E2E test thread:", err.message);
        } finally {
          if (cleaner !== client2) {
            await closeAndWaitExit(cleaner);
          }
        }
      }
      await closeAndWaitExit(client2);
      rmSync(workDir, { recursive: true, force: true });
    }
  }
);
