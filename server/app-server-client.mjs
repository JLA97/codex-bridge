import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const MAX_RETAINED_TERMINAL_TURNS = 50;
const MAX_RETAINED_APPROVAL_HISTORY = 200;
const TERMINAL_TURN_TTL_MS = 30 * 60 * 1000;
export const MAX_WAIT_TIMEOUT_MS = 120_000;
export const BUILTIN_DEFAULT_WAIT_TIMEOUT_MS = MAX_WAIT_TIMEOUT_MS;
export const WAIT_TIMEOUT_ENV_VAR = "CODEX_BRIDGE_DEFAULT_WAIT_TIMEOUT_MS";
export const WAIT_TIMEOUT_LIMITS = Object.freeze({
  codex_turn_send: Object.freeze({ min: 1_000, max: MAX_WAIT_TIMEOUT_MS }),
  codex_turn_status: Object.freeze({ min: 500, max: MAX_WAIT_TIMEOUT_MS }),
  codex_approval_respond: Object.freeze({ min: 0, max: MAX_WAIT_TIMEOUT_MS }),
  codex_review_start: Object.freeze({ min: 1_000, max: MAX_WAIT_TIMEOUT_MS }),
});

export function parseDefaultWaitTimeoutEnv(env = process.env, { warn = null } = {}) {
  const raw = env?.[WAIT_TIMEOUT_ENV_VAR];
  if (raw === undefined) {
    return { value: BUILTIN_DEFAULT_WAIT_TIMEOUT_MS, warning: null };
  }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(trimmed)) {
    const warning = `Invalid ${WAIT_TIMEOUT_ENV_VAR}=${JSON.stringify(raw)}; expected a non-negative integer in ms (max ${MAX_WAIT_TIMEOUT_MS}). Falling back to ${BUILTIN_DEFAULT_WAIT_TIMEOUT_MS}ms.`;
    warn?.(warning);
    return { value: BUILTIN_DEFAULT_WAIT_TIMEOUT_MS, warning };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    const warning = `Invalid ${WAIT_TIMEOUT_ENV_VAR}=${JSON.stringify(raw)}; exceeds safe integer range. Falling back to ${BUILTIN_DEFAULT_WAIT_TIMEOUT_MS}ms.`;
    warn?.(warning);
    return { value: BUILTIN_DEFAULT_WAIT_TIMEOUT_MS, warning };
  }
  return { value: Math.min(parsed, MAX_WAIT_TIMEOUT_MS), warning: null };
}

export function resolveDefaultWaitTimeoutMs(toolName, env = process.env, { warn = null } = {}) {
  const limits = WAIT_TIMEOUT_LIMITS[toolName];
  if (!limits) {
    throw new Error(`Unknown waitTimeoutMs tool '${toolName}'.`);
  }
  const { value } = parseDefaultWaitTimeoutEnv(env, { warn });
  return Math.max(limits.min, Math.min(value, limits.max));
}

const STARTUP_WAIT_TIMEOUT = parseDefaultWaitTimeoutEnv(process.env, {
  warn: (msg) => console.error(`[codex-bridge] ${msg}`),
});
export const DEFAULT_WAIT_TIMEOUT_MS = STARTUP_WAIT_TIMEOUT.value;
export const DEFAULT_WAIT_TIMEOUTS = Object.freeze({
  codex_turn_send: Math.max(
    WAIT_TIMEOUT_LIMITS.codex_turn_send.min,
    Math.min(DEFAULT_WAIT_TIMEOUT_MS, WAIT_TIMEOUT_LIMITS.codex_turn_send.max)
  ),
  codex_turn_status: Math.max(
    WAIT_TIMEOUT_LIMITS.codex_turn_status.min,
    Math.min(DEFAULT_WAIT_TIMEOUT_MS, WAIT_TIMEOUT_LIMITS.codex_turn_status.max)
  ),
  codex_approval_respond: Math.max(
    WAIT_TIMEOUT_LIMITS.codex_approval_respond.min,
    Math.min(DEFAULT_WAIT_TIMEOUT_MS, WAIT_TIMEOUT_LIMITS.codex_approval_respond.max)
  ),
  codex_review_start: Math.max(
    WAIT_TIMEOUT_LIMITS.codex_review_start.min,
    Math.min(DEFAULT_WAIT_TIMEOUT_MS, WAIT_TIMEOUT_LIMITS.codex_review_start.max)
  ),
});

const VALID_DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const HUMAN_COMMAND_DECISIONS = new Set(["accept", "decline", "cancel"]);
const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted"]);
const SANDBOX_MODE_TO_POLICY_TYPE = Object.freeze(
  Object.assign(Object.create(null), {
    "read-only": "readOnly",
    "workspace-write": "workspaceWrite",
    "danger-full-access": "dangerFullAccess",
  })
);

function hasParentTraversalSegment(p, platform) {
  const segments = platform === "win32" ? p.split(/[\\/]/) : p.split("/");
  return segments.includes("..");
}

function isValidAbsolutePath(p, platform) {
  if (typeof p !== "string" || p.length === 0 || !p.trim() || p.includes("\0")) {
    return false;
  }
  if (hasParentTraversalSegment(p, platform)) {
    return false;
  }
  if (platform === "win32") {
    // Accept standard drive-letter paths (C:\... or C:/...) or standard UNC paths (\\host\share... or //host/share...).
    // Reject drive-relative roots ("\work"), bare servers ("\\server"), and device/verbatim namespaces ("\\.\...", "\\?\...").
    const isDrive = /^[a-zA-Z]:[\\/]/.test(p);
    const isUnc = /^(?:\\\\|\/\/)(?![.?](?:[\\/]|$))[^\\/]+[\\/][^\\/]+/.test(p);
    return isDrive || isUnc;
  }
  return path.posix.isAbsolute(p);
}

function normalizeAbsolutePath(p, platform) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  return pathMod.resolve(p);
}

function dedupeKeyForPath(p, platform) {
  const normalized = isValidAbsolutePath(p, platform) ? normalizeAbsolutePath(p, platform) : p;
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function validateSandboxOverrideInputs(
  { networkAccess, writableRoots, effectiveSandbox } = {},
  runtime = {}
) {
  const platform = runtime.platform ?? process.platform;

  if (networkAccess !== undefined && typeof networkAccess !== "boolean") {
    throw new Error(
      `Invalid 'networkAccess' value: expected a boolean, got ${
        networkAccess === null ? "null" : typeof networkAccess
      }.`
    );
  }

  const normalizedWritableRoots = [];
  if (writableRoots !== undefined) {
    if (!Array.isArray(writableRoots)) {
      throw new Error(
        `Invalid 'writableRoots' value: expected an array of absolute directory paths, got ${
          writableRoots === null ? "null" : typeof writableRoots
        }.`
      );
    }
    const seen = new Set();
    for (let i = 0; i < writableRoots.length; i++) {
      const raw = writableRoots[i];
      if (typeof raw === "string" && hasParentTraversalSegment(raw, platform)) {
        throw new Error(
          `Invalid writableRoots[${i}] (${JSON.stringify(raw)}): path must not contain '..' segments.`
        );
      }
      if (!isValidAbsolutePath(raw, platform)) {
        throw new Error(
          `Invalid writableRoots[${i}] (${JSON.stringify(raw)}): expected a non-empty absolute path.`
        );
      }
      const normalized = normalizeAbsolutePath(raw, platform);
      const key = dedupeKeyForPath(normalized, platform);
      if (!seen.has(key)) {
        seen.add(key);
        normalizedWritableRoots.push(normalized);
      }
    }
  }

  const hasNetworkOverride = networkAccess !== undefined;
  const hasWritableRoots = normalizedWritableRoots.length > 0;

  if (effectiveSandbox !== undefined) {
    if (
      typeof effectiveSandbox !== "string" ||
      !Object.hasOwn(SANDBOX_MODE_TO_POLICY_TYPE, effectiveSandbox)
    ) {
      throw new Error(
        `Unsupported sandbox mode '${String(effectiveSandbox)}'. Allowed: ${Object.keys(SANDBOX_MODE_TO_POLICY_TYPE).join(", ")}.`
      );
    }
    if (hasWritableRoots && effectiveSandbox !== "workspace-write") {
      throw new Error(
        `'writableRoots' is only supported in 'workspace-write' sandbox mode (got '${effectiveSandbox}').`
      );
    }
    if (effectiveSandbox === "danger-full-access" && networkAccess === false) {
      throw new Error(
        "Cannot set networkAccess=false when sandbox is 'danger-full-access' (danger-full-access cannot disable network access separately)."
      );
    }
  }

  return {
    hasNetworkOverride,
    hasWritableRoots,
    hasSandboxOverride: hasNetworkOverride || hasWritableRoots,
    normalizedWritableRoots,
  };
}

export function resolveTurnSandboxPolicy(
  { sandbox, mode = "new", networkAccess, writableRoots, threadSandbox } = {},
  runtime = {}
) {
  const platform = runtime.platform ?? process.platform;
  const effectiveSandbox = sandbox ?? (mode === "new" ? "workspace-write" : undefined);
  const { hasNetworkOverride, hasWritableRoots, hasSandboxOverride, normalizedWritableRoots } =
    validateSandboxOverrideInputs(
      { networkAccess, writableRoots, effectiveSandbox },
      runtime
    );

  if (!hasSandboxOverride) {
    return undefined;
  }

  if (
    !threadSandbox ||
    typeof threadSandbox !== "object" ||
    typeof threadSandbox.type !== "string"
  ) {
    throw new Error(
      "Cannot apply 'networkAccess'/'writableRoots' override: codex app-server did not return a baseline 'sandbox' policy on threadInfo."
    );
  }

  if (effectiveSandbox !== undefined) {
    const expectedType = SANDBOX_MODE_TO_POLICY_TYPE[effectiveSandbox];
    if (threadSandbox.type !== expectedType) {
      throw new Error(
        `Cannot apply 'networkAccess'/'writableRoots' override: requested sandbox '${effectiveSandbox}' ('${expectedType}'), but thread baseline sandbox is '${threadSandbox.type}'.`
      );
    }
  }

  switch (threadSandbox.type) {
    case "readOnly": {
      if (hasWritableRoots) {
        throw new Error(
          "'writableRoots' is only supported in 'workspace-write' sandbox mode (current thread baseline is 'readOnly')."
        );
      }
      return {
        ...threadSandbox,
        type: "readOnly",
        networkAccess,
      };
    }

    case "workspaceWrite": {
      let mergedWritableRoots;
      if (hasWritableRoots) {
        const baseRoots = Array.isArray(threadSandbox.writableRoots)
          ? threadSandbox.writableRoots
          : [];
        const seen = new Set();
        mergedWritableRoots = [];
        for (const existing of baseRoots) {
          if (typeof existing !== "string" || !existing) continue;
          const key = dedupeKeyForPath(existing, platform);
          if (!seen.has(key)) {
            seen.add(key);
            mergedWritableRoots.push(existing);
          }
        }
        for (const added of normalizedWritableRoots) {
          const key = dedupeKeyForPath(added, platform);
          if (!seen.has(key)) {
            seen.add(key);
            mergedWritableRoots.push(added);
          }
        }
      }
      return {
        ...threadSandbox,
        type: "workspaceWrite",
        ...(hasNetworkOverride ? { networkAccess } : {}),
        ...(hasWritableRoots ? { writableRoots: mergedWritableRoots } : {}),
      };
    }

    case "externalSandbox": {
      if (hasWritableRoots) {
        throw new Error(
          "'writableRoots' is only supported in 'workspace-write' sandbox mode (current thread baseline is 'externalSandbox')."
        );
      }
      return {
        ...threadSandbox,
        type: "externalSandbox",
        networkAccess: networkAccess ? "enabled" : "restricted",
      };
    }

    case "dangerFullAccess": {
      if (hasWritableRoots) {
        throw new Error(
          "'writableRoots' is only supported in 'workspace-write' sandbox mode (current thread baseline is 'dangerFullAccess')."
        );
      }
      if (networkAccess === false) {
        throw new Error(
          "Cannot set networkAccess=false when thread baseline sandbox is 'dangerFullAccess' (danger-full-access cannot disable network access separately)."
        );
      }
      // Network access is already unrestricted in dangerFullAccess; omit sandboxPolicy to avoid rebuilding profile.
      return undefined;
    }

    default:
      throw new Error(
        `Cannot apply 'networkAccess'/'writableRoots' override: unsupported baseline sandbox policy type '${threadSandbox.type}'.`
      );
  }
}

function findWindowsCodexFromPath(env = process.env, fileExists = existsSync) {
  const rawPath = env.PATH ?? env.Path ?? "";
  const pathDirs = rawPath.split(path.win32.delimiter);
  for (const rawDir of pathDirs) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const exePath = path.win32.join(dir, "codex.exe");
    if (fileExists(exePath)) {
      return exePath;
    }
    const cmdPath = path.win32.join(dir, "codex.cmd");
    if (fileExists(cmdPath)) {
      const siblingJs = path.win32.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      return fileExists(siblingJs) ? siblingJs : cmdPath;
    }
  }
  return null;
}

function quoteWindowsCmdArg(arg) {
  const str = String(arg);
  if (str.length > 0 && /^[a-zA-Z0-9_./:\\-]+$/.test(str)) {
    return str;
  }
  const escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export function resolveCodexSpawnSpec(explicitBin, extraArgs = [], runtime = {}) {
  const platform = runtime.platform ?? process.platform;
  const env = runtime.env ?? process.env;
  const fileExists = runtime.existsSync ?? existsSync;
  const execPath = runtime.execPath ?? process.execPath;
  const envBin = explicitBin || env.CODEX_BIN;
  const appServerArgs = ["app-server", "--stdio", ...extraArgs];
  let bin = null;

  if (envBin) {
    if (/[\\/]/.test(envBin) && !fileExists(envBin)) {
      throw new Error(`Configured CODEX_BIN path does not exist: ${envBin}`);
    }
    bin = envBin;
  } else if (platform === "win32") {
    const fromPath = findWindowsCodexFromPath(env, fileExists);
    if (fromPath) {
      bin = fromPath;
    } else {
      const appData = env.APPDATA ?? env.AppData;
      const npmCodexJs = appData
        ? path.win32.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
        : null;
      bin = npmCodexJs && fileExists(npmCodexJs) ? npmCodexJs : "codex";
    }
  } else {
    for (const candidate of ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"]) {
      if (fileExists(candidate)) {
        bin = candidate;
        break;
      }
    }
    if (!bin) bin = "codex";
  }

  if (platform === "win32") {
    const lower = bin.toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return {
        command: execPath,
        args: [bin, ...appServerArgs],
        displayBin: bin,
      };
    }
    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      const commandLine = [bin, ...appServerArgs].map(quoteWindowsCmdArg).join(" ");
      return {
        command: env.ComSpec || env.COMSPEC || "cmd.exe",
        args: ["/d", "/s", "/c", `"${commandLine}"`],
        displayBin: bin,
        windowsVerbatimArguments: true,
      };
    }
  }

  return {
    command: bin,
    args: appServerArgs,
    displayBin: bin,
  };
}

export function buildChildEnv(extraEnv = {}, runtime = {}) {
  const platform = runtime.platform ?? process.platform;
  const baseEnv = runtime.env ?? process.env;
  const env = { ...baseEnv, ...extraEnv };
  if (platform === "win32") {
    return env;
  }
  const extraPaths = ["/opt/homebrew/bin", "/usr/local/bin"];
  const currentParts = (env.PATH || "").split(":").filter(Boolean);
  for (const p of extraPaths.reverse()) {
    if (!currentParts.includes(p)) {
      currentParts.unshift(p);
    }
  }
  env.PATH = currentParts.join(":");
  return env;
}

function truncateText(text, maxChars = 2500) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text ?? null;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function truncateToBudget(text, maxChars = 500) {
  const str = typeof text === "string" ? text : String(text ?? "");
  if (str.length <= maxChars) return str;
  const suffix = "... [truncated]";
  if (maxChars <= suffix.length) return str.slice(0, maxChars);
  return `${str.slice(0, maxChars - suffix.length)}${suffix}`;
}

function compactJson(val, maxChars = 1200) {
  if (val === undefined || val === null) return null;
  try {
    const str = JSON.stringify(val);
    if (str.length <= maxChars) return val;
    return { _truncatedPreview: truncateText(str, maxChars) };
  } catch {
    return { _truncatedPreview: truncateText(String(val), maxChars) };
  }
}

function mapLegacyReviewDecision(decision) {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "approved_for_session";
    case "cancel":
      return "abort";
    case "decline":
    default:
      return { denied: { rejection: "Declined by caller" } };
  }
}

function toNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function toPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function roundRatio(numerator, denominator) {
  if (numerator === null || denominator === null || denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

function normalizeUsageBreakdown(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = toNonNegativeNumber(raw.inputTokens);
  const cachedInputTokens = toNonNegativeNumber(raw.cachedInputTokens);
  const cacheWriteInputTokens = toNonNegativeNumber(raw.cacheWriteInputTokens);
  const outputTokens = toNonNegativeNumber(raw.outputTokens);
  const reasoningOutputTokens = toNonNegativeNumber(raw.reasoningOutputTokens);
  const totalTokens = toNonNegativeNumber(raw.totalTokens);
  if (
    inputTokens === null &&
    cachedInputTokens === null &&
    cacheWriteInputTokens === null &&
    outputTokens === null &&
    reasoningOutputTokens === null &&
    totalTokens === null
  ) {
    return null;
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function computeCacheHitRate(breakdown) {
  if (!breakdown) return null;
  const { inputTokens, cachedInputTokens } = breakdown;
  if (inputTokens === null || cachedInputTokens === null || inputTokens <= 0) {
    return null;
  }
  if (cachedInputTokens > inputTokens) {
    return null;
  }
  return roundRatio(cachedInputTokens, inputTokens);
}

export function normalizeThreadTokenUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const last = normalizeUsageBreakdown(raw.last);
  const total = normalizeUsageBreakdown(raw.total);
  const contextWindow = toPositiveNumber(raw.modelContextWindow);
  if (!last && !total && contextWindow === null) {
    return null;
  }
  const contextTokens = last?.totalTokens ?? null;
  const contextUsageRatio = roundRatio(contextTokens, contextWindow);
  return {
    contextWindow,
    contextTokens,
    contextUsageRatio,
    lastCacheHitRate: computeCacheHitRate(last),
    totalCacheHitRate: computeCacheHitRate(total),
    last,
    total,
  };
}

function normalizeThreadIdFromParams(params) {
  if (!params || typeof params !== "object") return null;
  if (typeof params.threadId === "string" && params.threadId) return params.threadId;
  if (typeof params.conversationId === "string" && params.conversationId) {
    return params.conversationId;
  }
  return null;
}

function normalizeTurnIdFromParams(params) {
  if (!params || typeof params !== "object") return null;
  if (typeof params.turnId === "string" && params.turnId) return params.turnId;
  return null;
}

class TurnTracker {
  constructor({
    threadId,
    turnId,
    approvalHandling = "defer",
    isReviewTurn = false,
    fromNotificationOnly = false,
    bridgeOwned = false,
    rootTurnId = null,
    ephemeral = false,
    conn = null,
  }) {
    this.threadId = threadId;
    this.turnId = turnId;
    this.approvalHandling = approvalHandling;
    this.isReviewTurn = Boolean(isReviewTurn);
    this.hasReviewMode = false;
    this.linkedChildThreads = new Set();
    this.fromNotificationOnly = Boolean(fromNotificationOnly);
    this.bridgeOwned = Boolean(bridgeOwned);
    this.policyLocked = false;
    this.rootTurnId = typeof rootTurnId === "string" && rootTurnId ? rootTurnId : null;
    this.ownerTurnKey = null;
    this.ownerExact = false;
    this.startedDuringBridgeStart = false;
    this.ephemeral = Boolean(ephemeral);
    this.detached = false;
    this.detachedAtWallMs = null;
    this.conn = conn;
    this.status = "running"; // running | completed | failed | interrupted
    this.turnError = null;
    this.durationMs = null;
    this.startedAtWallMs = Date.now();
    this.completedAtWallMs = null;

    this.deltasByItemId = new Map();
    this.completedMessagesById = new Map();
    this.messageOrder = [];
    this.reviewExitText = null;

    this.latestPlan = null;
    this.latestDiff = null;
    this.commandsById = new Map();
    this.fileChangesById = new Map();
    this.mcpCallsById = new Map();
    this.guardianReviews = [];
    this.autoApprovedEvents = [];
    this.warnings = [];
    this.errors = [];
    this.latestTokenUsage = null;
    this.contextCompacted = false;

    this.waiters = new Set();
    this.terminalWaiters = new Set();
  }

  recordTokenUsage(rawTokenUsage) {
    const normalized = normalizeThreadTokenUsage(rawTokenUsage);
    if (normalized) {
      this.latestTokenUsage = normalized;
    }
  }

  recordContextCompaction() {
    this.contextCompacted = true;
  }

  recordMessageDelta(itemId, delta) {
    if (!itemId || typeof delta !== "string") return;
    if (!this.messageOrder.includes(itemId)) {
      this.messageOrder.push(itemId);
    }
    this.deltasByItemId.set(itemId, (this.deltasByItemId.get(itemId) || "") + delta);
  }

  recordItem(item, { completed = false } = {}) {
    if (!item || typeof item !== "object") return;
    switch (item.type) {
      case "agentMessage": {
        if (!this.messageOrder.includes(item.id)) {
          this.messageOrder.push(item.id);
        }
        if (typeof item.text === "string") {
          this.completedMessagesById.set(item.id, item.text);
          this.deltasByItemId.delete(item.id);
        }
        break;
      }
      case "plan": {
        if (typeof item.text === "string" && item.text.trim()) {
          this.latestPlan = truncateText(item.text, 4000);
        }
        break;
      }
      case "commandExecution": {
        this.commandsById.set(item.id, {
          id: item.id,
          command: truncateText(item.command, 1000),
          cwd: item.cwd,
          status: item.status,
          exitCode: item.exitCode ?? null,
          durationMs: item.durationMs ?? null,
          outputPreview: truncateText(item.aggregatedOutput, 2000),
        });
        break;
      }
      case "fileChange": {
        const changes = Array.isArray(item.changes)
          ? item.changes.slice(0, 50).map((ch) => ({
              path: ch.path ?? null,
              kind: ch.kind ?? null,
              diffPreview: ch.diff ? truncateText(ch.diff, 1000) : undefined,
            }))
          : [];
        this.fileChangesById.set(item.id, {
          id: item.id,
          status: item.status,
          changes,
        });
        break;
      }
      case "mcpToolCall": {
        this.mcpCallsById.set(item.id, {
          id: item.id,
          server: item.server,
          pluginId: item.pluginId ?? null,
          tool: item.tool,
          status: item.status,
          durationMs: item.durationMs ?? null,
          arguments: compactJson(item.arguments, 1000),
          error: item.error ?? null,
          resultPreview: item.result ? truncateText(JSON.stringify(item.result), 1200) : null,
        });
        break;
      }
      case "contextCompaction": {
        if (completed) {
          this.recordContextCompaction();
        }
        break;
      }
      case "enteredReviewMode": {
        this.hasReviewMode = true;
        break;
      }
      case "exitedReviewMode": {
        this.hasReviewMode = true;
        if (typeof item.review === "string" && item.review.trim()) {
          this.reviewExitText = item.review;
        }
        break;
      }
      default:
        break;
    }
  }

  getAssistantText() {
    const parts = [];
    for (const id of this.messageOrder) {
      if (this.completedMessagesById.has(id)) {
        parts.push(this.completedMessagesById.get(id));
      } else if (this.deltasByItemId.has(id)) {
        parts.push(this.deltasByItemId.get(id));
      }
    }
    const text = parts.join("\n\n").trim();
    if (text) return text;
    return typeof this.reviewExitText === "string" ? this.reviewExitText.trim() : "";
  }

  hasCapturedActivity() {
    return (
      this.messageOrder.length > 0 ||
      this.commandsById.size > 0 ||
      this.fileChangesById.size > 0 ||
      this.mcpCallsById.size > 0 ||
      this.latestPlan !== null ||
      this.latestDiff !== null ||
      this.reviewExitText !== null ||
      this.hasReviewMode ||
      this.linkedChildThreads.size > 0
    );
  }

  isTerminal() {
    return TERMINAL_TURN_STATUSES.has(this.status);
  }

  markTerminal(status, turnError = null, durationMs = null) {
    if (this.isTerminal()) return false;
    this.status = TERMINAL_TURN_STATUSES.has(status) ? status : "failed";
    this.turnError = turnError;
    this.durationMs = durationMs;
    this.completedAtWallMs = Date.now();
    this.detached = false;
    this.detachedAtWallMs = null;
    return true;
  }

  markDetached() {
    if (this.isTerminal() || this.detached) return false;
    this.detached = true;
    this.detachedAtWallMs = Date.now();
    return true;
  }

  notifyWaiters(outcome) {
    const callbacks = Array.from(this.waiters);
    this.waiters.clear();
    for (const resolve of callbacks) {
      resolve(outcome);
    }
  }

  notifyTerminalWaiters(outcome) {
    const callbacks = Array.from(this.terminalWaiters);
    this.terminalWaiters.clear();
    for (const resolve of callbacks) {
      resolve(outcome);
    }
  }

  toSummary(pendingApprovals = []) {
    return {
      threadId: this.threadId,
      turnId: this.turnId,
      status:
        pendingApprovals.length > 0 && !this.isTerminal()
          ? "awaiting_approval"
          : this.status,
      assistantResponse: this.getAssistantText(),
      plan: this.latestPlan,
      commands: Array.from(this.commandsById.values()),
      fileChanges: Array.from(this.fileChangesById.values()),
      diffPreview: truncateText(this.latestDiff, 4000),
      mcpToolCalls: Array.from(this.mcpCallsById.values()),
      guardianReviews: this.guardianReviews,
      autoApprovedEvents: this.autoApprovedEvents,
      pendingApprovals,
      turnError: this.turnError,
      warnings: this.warnings,
      errors: this.errors,
      durationMs: this.durationMs,
      tokenUsage: this.latestTokenUsage,
      contextCompacted: this.contextCompacted,
    };
  }

  toBackgroundSummary() {
    return {
      threadId: this.threadId,
      turnId: this.turnId,
      status: "running_in_background",
      elapsedMs: Math.max(0, Date.now() - this.startedAtWallMs),
      progress: {
        commandCount: this.commandsById.size,
        fileChangeCount: this.fileChangesById.size,
        mcpToolCallCount: this.mcpCallsById.size,
        assistantChars: this.getAssistantText().length,
      },
      pendingApprovals: [],
      warnings: this.warnings.slice(-3).map((w) => truncateToBudget(w, 500)),
      tokenUsage: this.latestTokenUsage,
      contextCompacted: this.contextCompacted,
    };
  }
}

export class CodexAppServerClient {
  constructor(options = {}) {
    this.explicitCodexBin = options.codexBin || null;
    this.extraArgs = options.extraArgs || [];
    this.extraEnv = options.extraEnv || {};
    this.idleShutdownMs = options.idleShutdownMs ?? 90_000;
    this.compactBackgroundSummary = options.compactBackgroundSummary ?? true;

    // Active connection state (scoped per spawned child via activeConn)
    this.activeConn = null;
    this.connectPromise = null;
    this.nextRpcId = 1;
    this.nextApprovalSeq = 1;

    this.turns = new Map(); // `${threadId}:${turnId}` -> TurnTracker
    this.latestTurnByThread = new Map(); // threadId -> TurnTracker
    this.pendingTurnPolicyByThread = new Map(); // threadId -> policy for a turn currently starting
    this.pendingTurnPolicyOwnerByThread = new Map(); // threadId -> Symbol owner for pendingTurnPolicyByThread
    this.inFlightTurnStartsByThread = new Map(); // threadId -> Map<Symbol, { subscribed: boolean, closedUnexpectedly: boolean }>
    this.inFlightReviewStarts = new Set(); // Set<{ closedThreads: Set<string> }> active only while awaiting review/start
    this.inFlightStartPoliciesByThread = new Map(); // threadId -> Map<Symbol, string> of start token -> requested approvalHandling
    this.subscribedThreads = new Set(); // threadIds explicitly subscribed on activeConn
    this.internalChildThreads = new Set(); // verified internal subagent child threadIds observed on activeConn
    this.parentByChildThread = new Map(); // childThreadId -> { parentThreadId, parentTurnId, conn, source }
    this.expectedThreadCloses = new Map(); // threadId -> pending expected thread/closed count from safeUnsubscribe
    this.pendingApprovals = new Map(); // approvalId -> ApprovalEntry
    this.resolvedApprovalHistory = new Map(); // approvalId -> { resolvedAt, method, decision | resolvedBy }
    this.idleTimer = null;
  }

  get child() {
    return this.activeConn?.child ?? null;
  }

  get serverInfo() {
    return this.activeConn?.serverInfo ?? null;
  }

  touchIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this._pruneCompletedTurns();
    if (this.idleShutdownMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.hasActiveWork()) {
        this.touchIdleTimer();
        return;
      }
      this.close();
    }, this.idleShutdownMs);
    this.idleTimer.unref?.();
  }

  _pruneCompletedTurns() {
    const now = Date.now();
    const prunableEntries = [];
    for (const [key, tracker] of this.turns.entries()) {
      if (!tracker.isTerminal() && !tracker.detached) continue;
      const stampedAt = tracker.completedAtWallMs || tracker.detachedAtWallMs || 0;
      if (stampedAt && now - stampedAt > TERMINAL_TURN_TTL_MS) {
        this._evictTurnEntry(key, tracker);
      } else {
        prunableEntries.push([key, tracker, stampedAt]);
      }
    }
    if (prunableEntries.length > MAX_RETAINED_TERMINAL_TURNS) {
      prunableEntries.sort((a, b) => a[2] - b[2]);
      const excess = prunableEntries.length - MAX_RETAINED_TERMINAL_TURNS;
      for (let i = 0; i < excess; i++) {
        const [key, tracker] = prunableEntries[i];
        this._evictTurnEntry(key, tracker);
      }
    }
    this._pruneOrphanLineage();
  }

  _evictTurnEntry(key, tracker) {
    this.turns.delete(key);
    if (this.latestTurnByThread.get(tracker.threadId) === tracker) {
      this.latestTurnByThread.delete(tracker.threadId);
    }
  }

  hasActiveWork() {
    if (this.activeConn && this.activeConn.pendingRequests.size > 0) {
      return true;
    }
    if (this.pendingApprovals.size > 0) {
      return true;
    }
    for (const owners of this.inFlightTurnStartsByThread.values()) {
      if (owners.size > 0) return true;
    }
    for (const tracker of this.turns.values()) {
      if (!tracker.isTerminal() && !tracker.detached) return true;
    }
    return false;
  }

  async ensureConnected() {
    if (this.activeConn && !this.activeConn.closed && this.activeConn.serverInfo) {
      this.touchIdleTimer();
      return this.activeConn.serverInfo;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._spawnAndInitialize();
    try {
      const info = await this.connectPromise;
      this.touchIdleTimer();
      return info;
    } finally {
      this.connectPromise = null;
    }
  }

  async _spawnAndInitialize() {
    const spec = resolveCodexSpawnSpec(this.explicitCodexBin, this.extraArgs);
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildChildEnv(this.extraEnv),
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const conn = {
      child,
      codexBin: spec.displayBin,
      closed: false,
      serverInfo: null,
      pendingRequests: new Map(),
      stderrRing: [],
      rlOut: null,
      rlErr: null,
    };
    this.activeConn = conn;
    this.subscribedThreads.clear();
    this.internalChildThreads.clear();
    this.parentByChildThread.clear();
    this.expectedThreadCloses.clear();
    this.inFlightReviewStarts.clear();
    this.inFlightStartPoliciesByThread.clear();

    conn.rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    conn.rlOut.on("line", (line) => {
      if (this.activeConn !== conn || conn.closed) return;
      this._handleStdoutLine(conn, line);
    });

    conn.rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    conn.rlErr.on("line", (line) => {
      if (!line.trim()) return;
      conn.stderrRing.push(line);
      if (conn.stderrRing.length > 40) {
        conn.stderrRing.shift();
      }
    });

    child.stdin?.on("error", (err) => {
      if (this.activeConn !== conn || conn.closed) return;
      this._teardownConnection(conn, new Error(`codex app-server stdin error: ${err.message}`));
    });

    child.on("error", (err) => {
      this._teardownConnection(
        conn,
        new Error(`Failed to spawn ${spec.displayBin}: ${err.message}`)
      );
    });

    child.on("exit", (code, signal) => {
      const tail = conn.stderrRing.slice(-8).join("\n");
      this._teardownConnection(
        conn,
        new Error(
          `codex app-server exited (code=${code}, signal=${signal})${tail ? `:\n${tail}` : ""}`
        )
      );
    });

    try {
      const initResult = await this._rawRequestOnConn(
        conn,
        "initialize",
        {
          clientInfo: {
            name: "antigravity-codex-bridge",
            title: "Antigravity Codex Bridge",
            version: "0.2.4",
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            requiredHumanApproval: true,
            extensions: {
              "openai/form": {},
            },
          },
        },
        15_000
      );

      this._writeJsonOnConn(conn, { jsonrpc: "2.0", method: "initialized" });
      conn.serverInfo = { ...initResult, resolvedCodexBin: spec.displayBin };
      return conn.serverInfo;
    } catch (initErr) {
      this._killConnProcess(conn);
      this._teardownConnection(conn, initErr);
      throw initErr;
    }
  }

  _killConnProcess(conn) {
    if (!conn || conn.closed) return;
    conn.closed = true;
    try {
      conn.rlOut?.close();
      conn.rlErr?.close();
    } catch {}
    if (conn.child && !conn.child.killed) {
      try {
        conn.child.stdin?.end();
      } catch {}
      try {
        conn.child.kill("SIGTERM");
      } catch {}
    }
  }

  _teardownConnection(conn, error) {
    if (!conn) return;
    conn.closed = true;

    for (const [, pending] of conn.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    conn.pendingRequests.clear();

    if (this.activeConn !== conn) {
      // Retired connection exiting late: never clobber the replacement connection!
      return;
    }

    this.activeConn = null;
    this.subscribedThreads.clear();
    this.internalChildThreads.clear();
    this.parentByChildThread.clear();
    this.expectedThreadCloses.clear();
    this.inFlightReviewStarts.clear();
    this.inFlightStartPoliciesByThread.clear();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    for (const [aprId, entry] of this.pendingApprovals.entries()) {
      if (entry.conn === conn) {
        this.pendingApprovals.delete(aprId);
      }
    }

    for (const tracker of this.turns.values()) {
      if (!tracker.isTerminal() && (!tracker.conn || tracker.conn === conn)) {
        tracker.markTerminal("failed", { message: error.message });
        tracker.notifyWaiters({ outcome: "disconnected", error });
        tracker.notifyTerminalWaiters({ outcome: "disconnected", error });
      }
    }
  }

  _writeJsonOnConn(conn, payload) {
    if (!conn || conn.closed || !conn.child?.stdin || conn.child.stdin.destroyed) {
      throw new Error("codex app-server stdin is not writable");
    }
    conn.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _rawRequestOnConn(conn, method, params, timeoutMs = 30_000) {
    if (!conn || conn.closed) {
      return Promise.reject(new Error("codex app-server connection is closed"));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pendingRequests.delete(String(id));
        reject(new Error(`Timed out waiting for codex app-server method '${method}' (${timeoutMs}ms)`));
      }, timeoutMs);

      conn.pendingRequests.set(String(id), { resolve, reject, timer, method });
      try {
        const msg = { jsonrpc: "2.0", id, method };
        if (params !== undefined) {
          msg.params = params;
        }
        if ((method === "turn/start" || method === "review/start") && params?.threadId) {
          this._markTurnStartRpcDispatched(params.threadId);
        }
        this._writeJsonOnConn(conn, msg);
      } catch (err) {
        clearTimeout(timer);
        conn.pendingRequests.delete(String(id));
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = 30_000) {
    await this.ensureConnected();
    this.touchIdleTimer();
    return this._rawRequestOnConn(this.activeConn, method, params, timeoutMs);
  }

  _handleStdoutLine(conn, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const pending = conn.pendingRequests.get(key);
      if (!pending) return;
      clearTimeout(pending.timer);
      conn.pendingRequests.delete(key);
      if (msg.error) {
        const errMsg = msg.error.message || JSON.stringify(msg.error);
        const err = new Error(`[${pending.method}] ${errMsg}`);
        err.rpcError = msg.error;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      this._handleServerRequest(conn, msg);
      return;
    }

    if (typeof msg.method === "string") {
      this._handleNotification(msg);
    }
  }

  _getOrCreateTracker(threadId, turnId, requestedPolicy, options = {}) {
    if (!threadId || !turnId) return null;
    const key = `${threadId}:${turnId}`;
    const explicitBridgeOwned =
      options.bridgeOwned !== undefined
        ? Boolean(options.bridgeOwned)
        : options.fromNotificationOnly === false;
    const fromNotificationOnly =
      options.fromNotificationOnly !== undefined
        ? Boolean(options.fromNotificationOnly)
        : !explicitBridgeOwned;
    let tracker = this.turns.get(key);
    if (!tracker) {
      const initialPolicy = requestedPolicy || "defer";
      tracker = new TurnTracker({
        threadId,
        turnId,
        approvalHandling: initialPolicy,
        isReviewTurn: Boolean(options.isReviewTurn),
        fromNotificationOnly,
        bridgeOwned: explicitBridgeOwned,
        rootTurnId: options.rootTurnId ?? null,
        ephemeral: Boolean(options.ephemeral),
        conn: options.conn !== undefined ? options.conn : this.activeConn,
      });
      if (requestedPolicy) {
        tracker.policyLocked = true;
      }
      let hasLatchedAmbiguousApproval = false;
      let hasForeignOwnedPendingApproval = false;
      if (!explicitBridgeOwned) {
        for (const entry of this.pendingApprovals.values()) {
          const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
          const entryTurn = entry.originTurnId ?? normalizeTurnIdFromParams(entry.params);
          if (entryThread === threadId && entryTurn === turnId) {
            if (entry.requiresExactOwner) {
              hasLatchedAmbiguousApproval = true;
            }
            const sep = typeof entry.ownerTurnKey === "string" ? entry.ownerTurnKey.indexOf(":") : -1;
            if (sep > 0 && entry.ownerTurnKey.slice(0, sep) !== threadId) {
              hasForeignOwnedPendingApproval = true;
            }
          }
        }
        if (
          !hasForeignOwnedPendingApproval &&
          !hasLatchedAmbiguousApproval &&
          this._hasActiveTurnStartRpcForThread(threadId)
        ) {
          tracker.startedDuringBridgeStart = true;
        }
      }
      this.turns.set(key, tracker);
      if (
        !explicitBridgeOwned &&
        !tracker.startedDuringBridgeStart &&
        !hasLatchedAmbiguousApproval
      ) {
        const lineage = this._resolveApprovalLineage(threadId, turnId);
        const { rootThreadId, rootTurnId, rootTracker, rootExact } =
          this._extractRootInfoFromLineage(lineage, threadId);
        if (
          rootThreadId &&
          rootTurnId &&
          (rootExact || (rootTracker?.bridgeOwned && !rootTracker.isTerminal()))
        ) {
          if (!tracker.rootTurnId || (rootExact && rootTracker?.bridgeOwned)) {
            tracker.ownerTurnKey = `${rootThreadId}:${rootTurnId}`;
            tracker.ownerExact = Boolean(rootExact);
          }
        }
      }
    } else {
      if (options.isReviewTurn) {
        tracker.isReviewTurn = true;
      }
      if (options.fromNotificationOnly === false) {
        tracker.fromNotificationOnly = false;
      }
      if (explicitBridgeOwned) {
        tracker.bridgeOwned = true;
        tracker.ownerTurnKey = null;
        tracker.ownerExact = false;
        if (!tracker.isTerminal()) {
          tracker.detached = false;
          tracker.detachedAtWallMs = null;
        }
      }
      if (typeof options.rootTurnId === "string" && options.rootTurnId && !tracker.rootTurnId) {
        tracker.rootTurnId = options.rootTurnId;
        tracker.ownerTurnKey = null;
        tracker.ownerExact = false;
      }
      if (options.ephemeral !== undefined) {
        tracker.ephemeral = Boolean(options.ephemeral);
      }
      if (!tracker.conn && this.activeConn) {
        tracker.conn = this.activeConn;
      }
      if (requestedPolicy && !tracker.policyLocked) {
        tracker.approvalHandling = requestedPolicy;
        tracker.policyLocked = true;
      } else if (
        requestedPolicy &&
        tracker.policyLocked &&
        requestedPolicy !== tracker.approvalHandling &&
        !tracker.isTerminal()
      ) {
        tracker.warnings.push(
          `Ignored approvalHandling override '${requestedPolicy}' on already-active turn '${turnId}' (keeping '${tracker.approvalHandling}').`
        );
      }
    }
    this.latestTurnByThread.set(threadId, tracker);
    return tracker;
  }

  _findActiveReviewTracker(threadId) {
    if (!threadId) return null;
    for (const tracker of this.turns.values()) {
      if (
        tracker.threadId === threadId &&
        !tracker.isTerminal() &&
        !tracker.detached &&
        (tracker.isReviewTurn || tracker.hasReviewMode)
      ) {
        return tracker;
      }
    }
    return null;
  }

  _hasDirectPendingApprovalForTurn(threadId, turnId) {
    for (const entry of this.pendingApprovals.values()) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      const entryTurn = entry.originTurnId ?? normalizeTurnIdFromParams(entry.params);
      if (entryThread === threadId && entryTurn === turnId) {
        return true;
      }
    }
    return false;
  }

  _reconcileOrphanReviewTurnTrackers(threadId, keepTurnId = null) {
    if (!threadId) return;
    for (const [key, tracker] of this.turns.entries()) {
      if (
        tracker.threadId === threadId &&
        tracker.turnId !== keepTurnId &&
        !tracker.isTerminal() &&
        tracker.fromNotificationOnly &&
        !tracker.hasCapturedActivity() &&
        !this._hasDirectPendingApprovalForTurn(tracker.threadId, tracker.turnId)
      ) {
        this._evictTurnEntry(key, tracker);
      }
    }
    if (keepTurnId) {
      const kept = this.turns.get(`${threadId}:${keepTurnId}`);
      if (kept && this.latestTurnByThread.get(threadId) !== kept) {
        this.latestTurnByThread.set(threadId, kept);
      }
    }
  }

  _findExistingTracker(threadId, turnId) {
    if (threadId && turnId) {
      return this.turns.get(`${threadId}:${turnId}`) || null;
    }
    if (threadId) {
      const latest = this.latestTurnByThread.get(threadId);
      if (latest && !latest.isTerminal() && !latest.detached) {
        return latest;
      }
    }
    return null;
  }

  _findActiveExactTracker(threadId, turnId) {
    if (typeof threadId !== "string" || !threadId || typeof turnId !== "string" || !turnId) {
      return null;
    }
    const tracker = this.turns.get(`${threadId}:${turnId}`) || null;
    if (!tracker || tracker.isTerminal()) {
      return null;
    }
    return tracker;
  }

  _getActiveTrackersForThread(threadId, { bridgeOwnedOnly = false } = {}) {
    if (!threadId) return [];
    const active = [];
    for (const tracker of this.turns.values()) {
      if (tracker.threadId !== threadId || tracker.isTerminal() || tracker.detached) {
        continue;
      }
      if (bridgeOwnedOnly && !tracker.bridgeOwned) continue;
      active.push(tracker);
    }
    return active;
  }

  _findSoleActiveTrackerForThread(threadId, options = {}) {
    const active = this._getActiveTrackersForThread(threadId, options);
    return active.length === 1 ? active[0] : null;
  }

  _isSoleActiveTurnOnThread(threadId, turnId) {
    const sole = this._findSoleActiveTrackerForThread(threadId);
    return Boolean(sole && sole.turnId === turnId);
  }

  _hasActiveTurnForThread(threadId) {
    for (const tracker of this.turns.values()) {
      if (tracker.threadId === threadId && !tracker.isTerminal() && !tracker.detached) {
        return true;
      }
    }
    return false;
  }

  _hasActiveBridgeOwnedTurnForThread(threadId) {
    for (const tracker of this.turns.values()) {
      if (
        tracker.threadId === threadId &&
        tracker.bridgeOwned &&
        !tracker.isTerminal() &&
        !tracker.detached
      ) {
        return true;
      }
    }
    return false;
  }

  _hasInFlightTurnStartForThread(threadId, excludeToken = null) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners || owners.size === 0) return false;
    if (excludeToken && owners.size === 1 && owners.has(excludeToken)) return false;
    return true;
  }

  _hasActiveTurnStartRpcForThread(threadId) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners) return false;
    for (const state of owners.values()) {
      if (state.turnStartSent) return true;
    }
    return false;
  }

  _markTurnStartRpcDispatched(threadId) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners) return;
    for (const state of owners.values()) {
      if (state.readyForTurnStart) {
        state.turnStartSent = true;
      }
    }
  }

  _beginInFlightTurnStart(threadId, token) {
    let owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners) {
      owners = new Map();
      this.inFlightTurnStartsByThread.set(threadId, owners);
    }
    let state = owners.get(token);
    if (!state) {
      state = {
        subscribed: false,
        closedUnexpectedly: false,
        readyForTurnStart: false,
        turnStartSent: false,
      };
      owners.set(token, state);
    }
    return state;
  }

  _endInFlightTurnStart(threadId, token) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (owners) {
      owners.delete(token);
      if (owners.size === 0) {
        this.inFlightTurnStartsByThread.delete(threadId);
      }
    }
    this._clearInFlightStartPolicy(threadId, token);
  }

  _setInFlightStartPolicy(threadId, token, policy) {
    if (!threadId || !token || !policy) return;
    let policies = this.inFlightStartPoliciesByThread.get(threadId);
    if (!policies) {
      policies = new Map();
      this.inFlightStartPoliciesByThread.set(threadId, policies);
    }
    policies.set(token, policy);
  }

  _clearInFlightStartPolicy(threadId, token) {
    const policies = this.inFlightStartPoliciesByThread.get(threadId);
    if (!policies) return;
    policies.delete(token);
    if (policies.size === 0) {
      this.inFlightStartPoliciesByThread.delete(threadId);
    }
  }

  _getUnambiguousInFlightPolicy(threadId) {
    if (!threadId) return null;
    for (const tracker of this.turns.values()) {
      if (tracker.threadId !== threadId || tracker.isTerminal() || tracker.detached) continue;
      // Any already-active bridgeOwned turn OR pre-existing non-bridgeOwned turn (started before turn/start RPC)
      // makes an in-flight start policy ambiguous on this thread (R7-1).
      if (tracker.bridgeOwned || !tracker.startedDuringBridgeStart) {
        return null;
      }
    }
    const inFlightStarts = this.inFlightTurnStartsByThread.get(threadId);
    if (inFlightStarts && inFlightStarts.size > 1) {
      return null;
    }
    const policies = this.inFlightStartPoliciesByThread.get(threadId);
    if (policies && policies.size > 0) {
      if (policies.size === 1) {
        const [token, policy] = policies.entries().next().value;
        const startState = inFlightStarts?.get(token);
        if (startState && !startState.turnStartSent) {
          return null;
        }
        return policy;
      }
      return null;
    }
    if (this.pendingTurnPolicyByThread.has(threadId)) {
      const ownerToken = this.pendingTurnPolicyOwnerByThread.get(threadId);
      const startState = ownerToken ? inFlightStarts?.get(ownerToken) : null;
      if (startState && !startState.turnStartSent) {
        return null;
      }
      return this.pendingTurnPolicyByThread.get(threadId);
    }
    return null;
  }

  _hasPendingApprovalsForThread(threadId) {
    for (const entry of this.pendingApprovals.values()) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      if (entryThread === threadId) return true;
    }
    return false;
  }

  _decrementExpectedThreadClose(threadId) {
    const current = this.expectedThreadCloses.get(threadId) || 0;
    if (current <= 1) {
      this.expectedThreadCloses.delete(threadId);
    } else {
      this.expectedThreadCloses.set(threadId, current - 1);
    }
  }

  _maybeUnsubscribeThread(threadId) {
    if (!threadId) return;
    if (this.subscribedThreads.has(threadId)) {
      if (this._hasActiveTurnForThread(threadId)) return;
      if (this._hasInFlightTurnStartForThread(threadId)) return;
      if (this._hasPendingApprovalsForThread(threadId)) return;
      this.safeUnsubscribe(threadId).catch(() => {});
      return;
    }
    if (this.internalChildThreads.has(threadId)) {
      const link = this.parentByChildThread.get(threadId);
      if (
        link &&
        (this._hasActiveTurnForThread(link.parentThreadId) ||
          this._hasInFlightTurnStartForThread(link.parentThreadId))
      ) {
        // Keep reusable internal child alive while its parent is still coordinating it
        return;
      }
      this._bestEffortUnsubscribeInternalChild(threadId);
    }
  }

  _recordResolvedApproval(approvalId, record) {
    this.resolvedApprovalHistory.set(approvalId, record);
    while (this.resolvedApprovalHistory.size > MAX_RETAINED_APPROVAL_HISTORY) {
      const oldestKey = this.resolvedApprovalHistory.keys().next().value;
      if (oldestKey === undefined) break;
      this.resolvedApprovalHistory.delete(oldestKey);
    }
  }

  _markThreadSubscribed(threadId, startState = null) {
    this.subscribedThreads.add(threadId);
    this.internalChildThreads.delete(threadId);
    if (startState) {
      startState.subscribed = true;
      startState.closedUnexpectedly = false;
    }
  }

  _recordUnexpectedThreadClose(threadId) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (owners) {
      for (const state of owners.values()) {
        if (state.subscribed) {
          state.closedUnexpectedly = true;
        }
      }
    }
    for (const revState of this.inFlightReviewStarts) {
      revState.closedThreads.add(threadId);
    }
  }

  _hasMultipleActiveOrStartingTurnsOnThread(threadId) {
    const active = this._getActiveTrackersForThread(threadId);
    let bridgeOwnedActive = 0;
    let unownedActive = 0;
    for (const t of active) {
      if (t.bridgeOwned) bridgeOwnedActive++;
      else unownedActive++;
    }
    const inFlightCount = this.inFlightTurnStartsByThread.get(threadId)?.size || 0;
    // Notification-only (non-bridgeOwned) trackers may correspond to currently in-flight turn/start RPCs,
    // so do not double-count them against inFlightCount.
    return bridgeOwnedActive + Math.max(inFlightCount, unownedActive) > 1;
  }

  _hasAncestorInChain(startThreadId, targetThreadId) {
    const visited = new Set();
    let cur = startThreadId;
    while (cur && !visited.has(cur)) {
      if (cur === targetThreadId) return true;
      visited.add(cur);
      const link = this.parentByChildThread.get(cur);
      if (!link) break;
      if (link.conn && this.activeConn && link.conn !== this.activeConn) break;
      cur = link.parentThreadId;
    }
    return false;
  }

  _linkChildThread(childThreadId, parentThreadId, parentTurnId = null, source = "item") {
    if (!childThreadId || !parentThreadId || childThreadId === parentThreadId) return false;
    if (this._hasAncestorInChain(parentThreadId, childThreadId)) {
      // Reject cycle
      return false;
    }
    const existing = this.parentByChildThread.get(childThreadId);
    let changed = false;
    if (existing && (!existing.conn || !this.activeConn || existing.conn === this.activeConn)) {
      if (existing.parentThreadId !== parentThreadId) {
        // Reject conflicting re-parenting while existing direct parent link is still valid on this connection
        return false;
      }
      if (!Array.isArray(existing.parentTurnIds)) {
        existing.parentTurnIds = existing.parentTurnId ? [existing.parentTurnId] : [];
      }
      if (parentTurnId) {
        const idx = existing.parentTurnIds.indexOf(parentTurnId);
        if (idx !== -1) {
          existing.parentTurnIds.splice(idx, 1);
        } else {
          changed = true;
        }
        existing.parentTurnIds.push(parentTurnId);
        if (existing.parentTurnIds.length > 8) {
          existing.parentTurnIds.shift();
        }
      }
      if (parentTurnId && existing.parentTurnId !== parentTurnId) {
        // Upgrade thread-only parent link or update to the latest explicit spawn/delegation turn on the same parent thread
        if (!existing.parentTurnId) {
          existing.parentTurnId = parentTurnId;
          changed = true;
        } else {
          const prevParentTracker = this.turns.get(`${parentThreadId}:${existing.parentTurnId}`);
          if (!prevParentTracker || prevParentTracker.isTerminal()) {
            existing.parentTurnId = parentTurnId;
            changed = true;
          }
        }
      }
    } else {
      this.parentByChildThread.set(childThreadId, {
        parentThreadId,
        parentTurnId: parentTurnId || null,
        parentTurnIds: parentTurnId ? [parentTurnId] : [],
        conn: this.activeConn,
        source,
      });
      changed = true;
    }
    if (!this.subscribedThreads.has(childThreadId)) {
      this.internalChildThreads.add(childThreadId);
    }
    const parentTracker =
      (parentTurnId ? this.turns.get(`${parentThreadId}:${parentTurnId}`) : null) ||
      this._findSoleActiveTrackerForThread(parentThreadId);
    if (parentTracker) {
      parentTracker.linkedChildThreads.add(childThreadId);
    }
    if (changed) {
      this._reconcilePendingApprovals();
    }
    return changed;
  }

  _findTrackerByTurnIdOnOtherThread(turnId, excludeThreadId, { allowTerminal = false } = {}) {
    if (!turnId) return null;
    let activeMatch = null;
    let activeCount = 0;
    let terminalMatch = null;
    let terminalCount = 0;
    for (const tracker of this.turns.values()) {
      if (tracker.turnId !== turnId || tracker.threadId === excludeThreadId) continue;
      if (!tracker.isTerminal() && !tracker.detached) {
        activeCount++;
        activeMatch = tracker;
      } else if (allowTerminal && tracker.isTerminal()) {
        terminalCount++;
        terminalMatch = tracker;
      }
    }
    if (activeCount === 1) return activeMatch;
    if (activeCount > 1) return null;
    if (allowTerminal && terminalCount === 1) return terminalMatch;
    return null;
  }

  _findSoleTrackerByRootTurnIdForThread(threadId, rootTurnId) {
    if (!threadId || !rootTurnId) return null;
    let activeMatch = null;
    let activeCount = 0;
    let terminalMatch = null;
    let terminalCount = 0;
    for (const tracker of this.turns.values()) {
      if (tracker.threadId !== threadId || tracker.rootTurnId !== rootTurnId) continue;
      if (!tracker.isTerminal() && !tracker.detached) {
        activeCount++;
        activeMatch = tracker;
      } else if (tracker.isTerminal()) {
        terminalCount++;
        terminalMatch = tracker;
      }
    }
    if (activeCount === 1) return activeMatch;
    if (activeCount > 1) return null;
    if (terminalCount === 1) return terminalMatch;
    return null;
  }

  _resolveIntermediateParentTurnId(parentThreadId, link, curRootTurnId) {
    const explicitTurnIds =
      Array.isArray(link.parentTurnIds) && link.parentTurnIds.length > 0
        ? link.parentTurnIds
        : link.parentTurnId
          ? [link.parentTurnId]
          : [];

    const getOwnerTurnId = (tracker) =>
      tracker?.rootTurnId ||
      (typeof tracker?.ownerTurnKey === "string" && tracker.ownerTurnKey.includes(":")
        ? tracker.ownerTurnKey.slice(tracker.ownerTurnKey.indexOf(":") + 1)
        : null);

    let newestLiveMatch = null;
    let newestLiveNeutral = null;
    let newestTerminalMatch = null;
    let newestTerminalNeutral = null;
    for (let i = explicitTurnIds.length - 1; i >= 0; i--) {
      const tid = explicitTurnIds[i];
      const tracker = this.turns.get(`${parentThreadId}:${tid}`) || null;
      const ownerTurnId = getOwnerTurnId(tracker);
      if (ownerTurnId && ownerTurnId !== curRootTurnId) {
        continue;
      }
      const isMatch = Boolean(ownerTurnId && ownerTurnId === curRootTurnId);
      const isTerminal = Boolean(tracker?.isTerminal());
      if (!isTerminal) {
        if (isMatch && !newestLiveMatch) newestLiveMatch = tid;
        else if (!isMatch && !newestLiveNeutral) newestLiveNeutral = tid;
      } else {
        if (isMatch && !newestTerminalMatch) newestTerminalMatch = tid;
        else if (!isMatch && !newestTerminalNeutral) newestTerminalNeutral = tid;
      }
    }

    if (newestLiveMatch) return newestLiveMatch;
    if (newestLiveNeutral) return newestLiveNeutral;
    if (newestTerminalMatch) return newestTerminalMatch;

    const matchingIntermediate = this._findSoleTrackerByRootTurnIdForThread(
      parentThreadId,
      curRootTurnId
    );
    if (matchingIntermediate && !matchingIntermediate.isTerminal()) {
      return matchingIntermediate.turnId;
    }
    if (newestTerminalNeutral) return newestTerminalNeutral;
    return matchingIntermediate ? matchingIntermediate.turnId : null;
  }

  _resolveApprovalLineage(
    originThreadId,
    originTurnId = null,
    pinnedOwnerTurnKey = null,
    { pinnedOwnerExact = false, requireExactOwner = false } = {}
  ) {
    const physicalExact =
      originThreadId && originTurnId
        ? this.turns.get(`${originThreadId}:${originTurnId}`) || null
        : null;
    // Finding 1: Never borrow another active turn on the same thread when an explicit originTurnId is unresolved.
    const physicalActive = originTurnId
      ? physicalExact && !physicalExact.isTerminal() && !physicalExact.detached
        ? physicalExact
        : null
      : originThreadId
        ? this._findSoleActiveTrackerForThread(originThreadId)
        : null;

    const effectivePinnedKey =
      pinnedOwnerTurnKey ??
      (!requireExactOwner && physicalExact && !physicalExact.bridgeOwned
        ? physicalExact.ownerTurnKey
        : null);
    const effectivePinnedExact = pinnedOwnerTurnKey
      ? Boolean(pinnedOwnerExact)
      : Boolean(
          !requireExactOwner &&
            physicalExact &&
            !physicalExact.bridgeOwned &&
            physicalExact.ownerExact
        );
    const pinnedSep =
      typeof effectivePinnedKey === "string" ? effectivePinnedKey.indexOf(":") : -1;
    const pinnedOwnerThreadId = pinnedSep > 0 ? effectivePinnedKey.slice(0, pinnedSep) : null;
    const pinnedOwnerTurnId =
      pinnedSep > 0 ? effectivePinnedKey.slice(pinnedSep + 1) || null : null;

    const curTurnRootId = (physicalExact ?? physicalActive)?.rootTurnId ?? null;
    const isStartedDuringBridge = Boolean(
      (physicalExact ?? physicalActive)?.startedDuringBridgeStart
    );
    const isOwnedByOtherParent = Boolean(
      (pinnedOwnerThreadId && pinnedOwnerThreadId !== originThreadId) ||
        (!isStartedDuringBridge && curTurnRootId && curTurnRootId !== originTurnId)
    );

    const ancestors = [];
    let bridgeOwnedRoot = null;
    let topAncestor = null;
    let ownerExact = false;

    // An independently bridge-owned turn (or any thread with an in-flight bridge runTurn/runReview
    // for a non-foreign turn, or a thread-scoped callback on an independently bridge-managed thread)
    // retains its own authority and never inherits policy from or routes approvals to an older parent (Finding 3 / R3-4).
    if (physicalExact && physicalExact.bridgeOwned) {
      return {
        physicalExact,
        physicalActive,
        ancestors,
        bridgeOwnedRoot: !physicalExact.isTerminal() ? physicalExact : null,
        topAncestor: null,
        ownerExact: true,
        hasAmbiguousAncestor: false,
        isOwnedByOtherParent: false,
      };
    }
    if (
      originThreadId &&
      !isOwnedByOtherParent &&
      (this._hasInFlightTurnStartForThread(originThreadId) ||
        (!originTurnId && this._hasActiveBridgeOwnedTurnForThread(originThreadId)))
    ) {
      const ownBridgeRoot =
        physicalActive && physicalActive.bridgeOwned && !physicalActive.isTerminal()
          ? physicalActive
          : null;
      return {
        physicalExact,
        physicalActive,
        ancestors,
        bridgeOwnedRoot: ownBridgeRoot,
        topAncestor: null,
        ownerExact: Boolean(ownBridgeRoot),
        hasAmbiguousAncestor: false,
        isOwnedByOtherParent: false,
      };
    }

    const visited = new Set();
    if (originThreadId) visited.add(originThreadId);
    let curThreadId = originThreadId;
    let curRootTurnId = curTurnRootId;

    while (curThreadId) {
      const link = this.parentByChildThread.get(curThreadId);
      if (!link || (link.conn && this.activeConn && link.conn !== this.activeConn)) {
        // Fallback: use Turn.rootTurnId when direct link hasn't been observed yet
        if (curRootTurnId) {
          const rootMatch = this._findTrackerByTurnIdOnOtherThread(curRootTurnId, curThreadId, {
            allowTerminal: true,
          });
          if (rootMatch && !visited.has(rootMatch.threadId)) {
            visited.add(rootMatch.threadId);
            const anc = {
              threadId: rootMatch.threadId,
              turnId: rootMatch.turnId,
              tracker: rootMatch,
              exact: true,
              ambiguous: false,
            };
            ancestors.push(anc);
            topAncestor = anc;
            if (rootMatch.bridgeOwned && !rootMatch.isTerminal() && !bridgeOwnedRoot) {
              bridgeOwnedRoot = rootMatch;
              ownerExact = true;
            }
          }
        }
        break;
      }
      if (visited.has(link.parentThreadId)) break;
      visited.add(link.parentThreadId);

      const parentThreadId = link.parentThreadId;
      const parentLinkAbove = this.parentByChildThread.get(parentThreadId);
      const parentHasValidParent = Boolean(
        parentLinkAbove &&
          (!parentLinkAbove.conn || !this.activeConn || parentLinkAbove.conn === this.activeConn)
      );
      const pinnedTurnForParent =
        pinnedOwnerThreadId === parentThreadId ? pinnedOwnerTurnId : null;
      const parentHasMultipleTurns = this._hasMultipleActiveOrStartingTurnsOnThread(parentThreadId);
      const linkTracker = link.parentTurnId
        ? this.turns.get(`${parentThreadId}:${link.parentTurnId}`) || null
        : null;
      const rootOnOtherThread = curRootTurnId
        ? this._findTrackerByTurnIdOnOtherThread(curRootTurnId, parentThreadId, {
            allowTerminal: true,
          })
        : null;
      const isIntermediateChild =
        parentHasValidParent ||
        Boolean(rootOnOtherThread) ||
        Boolean(curRootTurnId && linkTracker?.rootTurnId === curRootTurnId) ||
        (this.internalChildThreads.has(parentThreadId) &&
          !this.subscribedThreads.has(parentThreadId));

      // Prefer per-turn rootTurnId on the root thread, match intermediate turns by rootTurnId
      // (skipping conflicting stale links on reused grandchildren), keep existing owner pins
      // stable against later thread-level delegations, and mark ambiguous whenever per-turn
      // rootTurnId proof is missing under a multi-turn parent or latched ambiguity.
      let effectiveParentTurnId = null;
      let isExactTurnLink = false;
      let isAmbiguous = false;

      if (curRootTurnId && this.turns.has(`${parentThreadId}:${curRootTurnId}`)) {
        effectiveParentTurnId = curRootTurnId;
        isExactTurnLink = true;
      } else if (curRootTurnId && !isIntermediateChild) {
        effectiveParentTurnId = curRootTurnId;
        isExactTurnLink = true;
      } else if (curRootTurnId && isIntermediateChild) {
        // Preserve an existing pin targeting this intermediate thread (e.g. bridge-owned C:X with defer)
        // unless that pinned tracker's own rootTurnId explicitly conflicts with curRootTurnId (R8-1).
        const pinnedTracker = pinnedTurnForParent
          ? this.turns.get(`${parentThreadId}:${pinnedTurnForParent}`) || null
          : null;
        const pinnedOwnerRootId = pinnedTracker?.rootTurnId ?? null;
        if (pinnedTurnForParent && (!pinnedOwnerRootId || pinnedOwnerRootId === curRootTurnId)) {
          effectiveParentTurnId = pinnedTurnForParent;
          isExactTurnLink = effectivePinnedExact;
        } else {
          const resolvedIntermediateTurnId = this._resolveIntermediateParentTurnId(
            parentThreadId,
            link,
            curRootTurnId
          );
          if (resolvedIntermediateTurnId) {
            effectiveParentTurnId = resolvedIntermediateTurnId;
            isExactTurnLink = true;
          }
        }
      } else if (pinnedTurnForParent) {
        effectiveParentTurnId = pinnedTurnForParent;
        isExactTurnLink = effectivePinnedExact;
      } else if (parentHasMultipleTurns || requireExactOwner) {
        isAmbiguous = true;
      } else if (link.parentTurnId) {
        effectiveParentTurnId = link.parentTurnId;
        isExactTurnLink = true;
      }

      let parentTracker = null;
      if (effectiveParentTurnId) {
        parentTracker = this.turns.get(`${parentThreadId}:${effectiveParentTurnId}`) || null;
      } else if (!curRootTurnId && !isAmbiguous && !parentHasMultipleTurns && !requireExactOwner) {
        parentTracker = this._findSoleActiveTrackerForThread(parentThreadId);
      }

      const resolvedParentTurnId = effectiveParentTurnId || parentTracker?.turnId || null;
      const anc = {
        threadId: parentThreadId,
        turnId: resolvedParentTurnId,
        tracker: parentTracker,
        exact: isExactTurnLink,
        ambiguous: isAmbiguous,
      };
      ancestors.push(anc);
      topAncestor = anc;

      if (parentTracker && parentTracker.bridgeOwned) {
        if (!parentTracker.isTerminal() && !bridgeOwnedRoot) {
          bridgeOwnedRoot = parentTracker;
          ownerExact = isExactTurnLink;
        }
        if (parentTracker.policyLocked) {
          break;
        }
      }

      if (isAmbiguous) {
        break;
      }

      curThreadId = parentThreadId;
      // Preserve child's explicit rootTurnId; never let a stale intermediate tracker overwrite it.
      curRootTurnId = curRootTurnId ?? parentTracker?.rootTurnId ?? null;
    }

    return {
      physicalExact,
      physicalActive,
      ancestors,
      bridgeOwnedRoot,
      topAncestor,
      ownerExact,
      hasAmbiguousAncestor: ancestors.some((a) => a.ambiguous),
      isOwnedByOtherParent,
    };
  }

  _resolveEffectivePolicy(originThreadId, originTurnId = null, pinnedOwnerTurnKey = null, options = {}) {
    const lineage = this._resolveApprovalLineage(originThreadId, originTurnId, pinnedOwnerTurnKey, options);
    const { physicalExact, physicalActive, ancestors } = lineage;

    // Never inherit auto-accept/decline from a completed/failed/interrupted tracker
    if (physicalExact && physicalExact.isTerminal()) {
      return { policy: "defer", sourceTracker: null, lineage };
    }

    if (physicalActive && physicalActive.policyLocked) {
      return { policy: physicalActive.approvalHandling, sourceTracker: physicalActive, lineage };
    }

    if (originThreadId && !lineage.isOwnedByOtherParent) {
      const inFlightPolicy = this._getUnambiguousInFlightPolicy(originThreadId);
      if (inFlightPolicy) {
        return { policy: inFlightPolicy, sourceTracker: physicalActive, lineage };
      }
    }

    for (const anc of ancestors) {
      if (anc.ambiguous) {
        return { policy: "defer", sourceTracker: null, lineage };
      }
      if (anc.tracker) {
        if (anc.tracker.isTerminal() || anc.tracker.detached) {
          // Completed/detached ancestor must never authorize automatic approval
          break;
        }
        if (anc.tracker.policyLocked) {
          return { policy: anc.tracker.approvalHandling, sourceTracker: anc.tracker, lineage };
        }
      } else if (anc.turnId && !anc.exact) {
        // Provisional pin whose tracker is gone must never borrow a later in-flight turn's policy
        break;
      }
      const ancInFlightPolicy = this._getUnambiguousInFlightPolicy(anc.threadId);
      if (ancInFlightPolicy) {
        return { policy: ancInFlightPolicy, sourceTracker: anc.tracker, lineage };
      }
    }

    return { policy: "defer", sourceTracker: null, lineage };
  }

  _recordAutoApproved(method, policy, params, physicalTracker, sourceTracker) {
    const event = {
      method,
      policy,
      summary: params?.command || params?.reason || params?.serverName || method,
    };
    if (physicalTracker && !physicalTracker.isTerminal()) {
      physicalTracker.autoApprovedEvents.push(event);
    }
    if (sourceTracker && sourceTracker !== physicalTracker && !sourceTracker.isTerminal()) {
      sourceTracker.autoApprovedEvents.push(event);
    }
  }

  _extractRootInfoFromLineage(lineage, originThreadId) {
    const bridgeRoot = lineage.bridgeOwnedRoot;
    if (bridgeRoot && bridgeRoot.threadId !== originThreadId) {
      return {
        rootThreadId: bridgeRoot.threadId,
        rootTurnId: bridgeRoot.turnId ?? null,
        rootTracker: bridgeRoot,
        rootExact: Boolean(lineage.ownerExact),
      };
    }
    const top = lineage.topAncestor;
    if (top && !top.ambiguous && top.threadId && top.threadId !== originThreadId) {
      return {
        rootThreadId: top.threadId,
        rootTurnId: top.turnId ?? null,
        rootTracker: top.tracker ?? null,
        rootExact: Boolean(top.exact && top.turnId),
      };
    }
    return {
      rootThreadId: null,
      rootTurnId: null,
      rootTracker: null,
      rootExact: false,
    };
  }

  _notifyApprovalWaiters(entry, lineage = null) {
    const resolved =
      lineage ||
      this._resolveApprovalLineage(
        entry.originThreadId,
        entry.originTurnId,
        entry.ownerTurnKey ?? null,
        {
          pinnedOwnerExact: Boolean(entry.ownerExact),
          requireExactOwner: Boolean(entry.requiresExactOwner),
        }
      );
    const notified = new Set();
    const wake = (tracker) => {
      if (!tracker || tracker.isTerminal() || notified.has(tracker)) return;
      notified.add(tracker);
      tracker.notifyWaiters({ outcome: "awaiting_approval", approvalId: entry.approvalId });
    };

    if (resolved.physicalActive) {
      wake(resolved.physicalActive);
    } else if (entry.originThreadId && !entry.originTurnId) {
      for (const t of this._getActiveTrackersForThread(entry.originThreadId)) {
        wake(t);
      }
    }

    for (const anc of resolved.ancestors) {
      if (anc.ambiguous) continue;
      if (anc.tracker) {
        wake(anc.tracker);
      } else if (
        anc.threadId &&
        !anc.turnId &&
        !this._hasInFlightTurnStartForThread(anc.threadId)
      ) {
        const sole = this._findSoleActiveTrackerForThread(anc.threadId);
        if (sole) wake(sole);
      }
    }
  }

  _updateEntryOwnerSnapshot(entry, lineage) {
    if (lineage.hasAmbiguousAncestor) {
      entry.requiresExactOwner = true;
    }
    const { rootThreadId, rootTurnId, rootTracker, rootExact } =
      this._extractRootInfoFromLineage(lineage, entry.originThreadId);
    if (!rootThreadId || !rootTurnId) return;
    const nextKey = `${rootThreadId}:${rootTurnId}`;
    // Always upgrade provisional ownership as soon as exact lineage establishes the true root (even before its tracker binds).
    if (rootExact) {
      if (!entry.ownerExact || entry.ownerTurnKey !== nextKey) {
        entry.ownerTurnKey = nextKey;
        entry.ownerExact = true;
      }
    } else if (!entry.ownerTurnKey && rootTracker?.bridgeOwned && !rootTracker.isTerminal()) {
      entry.ownerTurnKey = nextKey;
      entry.ownerExact = false;
    }
    if (entry.originThreadId && entry.originTurnId && entry.ownerTurnKey) {
      const phys = this.turns.get(`${entry.originThreadId}:${entry.originTurnId}`);
      if (phys && !phys.bridgeOwned && (!phys.rootTurnId || entry.ownerExact)) {
        if (
          !phys.ownerTurnKey ||
          (entry.ownerExact && (!phys.ownerExact || phys.ownerTurnKey !== entry.ownerTurnKey))
        ) {
          phys.ownerTurnKey = entry.ownerTurnKey;
          phys.ownerExact = Boolean(entry.ownerExact);
        }
      }
    }
  }

  _reconcilePendingApprovals() {
    if (this.pendingApprovals.size === 0) return;
    for (const [aprId, entry] of Array.from(this.pendingApprovals.entries())) {
      if (!this.pendingApprovals.has(aprId)) continue;
      if (entry.conn && this.activeConn && entry.conn !== this.activeConn) continue;

      const { policy, sourceTracker, lineage } = this._resolveEffectivePolicy(
        entry.originThreadId,
        entry.originTurnId,
        entry.ownerTurnKey ?? null,
        {
          pinnedOwnerExact: Boolean(entry.ownerExact),
          requireExactOwner: Boolean(entry.requiresExactOwner),
        }
      );

      this._updateEntryOwnerSnapshot(entry, lineage);

      if (!entry.surfacedForManual) {
        const autoReply = this._tryAutoRespond(entry.method, entry.params, policy);
        if (autoReply !== null) {
          try {
            this._writeJsonOnConn(entry.conn, {
              jsonrpc: "2.0",
              id: entry.rpcId,
              result: autoReply,
            });
            this.pendingApprovals.delete(aprId);
            this._recordResolvedApproval(aprId, {
              resolvedAt: Date.now(),
              method: entry.method,
              decision: policy,
              resolvedBy: "auto_reconciled",
            });
            this._recordAutoApproved(
              entry.method,
              policy,
              entry.params,
              lineage.physicalActive,
              sourceTracker
            );
            if (entry.originThreadId) {
              this._maybeUnsubscribeThread(entry.originThreadId);
            }
            continue;
          } catch {
            // Keep pending for manual resolution if write failed
          }
        }
      }

      this._notifyApprovalWaiters(entry, lineage);
    }
  }

  _lineageBelongsToTurn(lineage, parentThreadId, parentTurnId, parentHasOtherWork) {
    for (const anc of lineage.ancestors) {
      if (anc.threadId !== parentThreadId) continue;
      if (anc.ambiguous) return false;
      if (anc.turnId === parentTurnId) return true;
      if (!anc.turnId && !parentHasOtherWork) return true;
    }
    return false;
  }

  _collectOwnedDescendantScope(parentThreadId, parentTurnId) {
    const parentHasOtherWork =
      this._hasActiveTurnForThread(parentThreadId) ||
      this._hasInFlightTurnStartForThread(parentThreadId);

    const ownedTrackers = new Set();
    const ownedApprovalIds = new Set();
    const candidateThreads = new Set();

    // 1. Identify non-bridgeOwned child trackers owned by (parentThreadId, parentTurnId) via unified lineage resolution
    for (const t of this.turns.values()) {
      if (t.threadId === parentThreadId || t.bridgeOwned) continue;
      if (t.conn && this.activeConn && t.conn !== this.activeConn) continue;
      const lineage = this._resolveApprovalLineage(t.threadId, t.turnId, t.ownerTurnKey ?? null, {
        pinnedOwnerExact: Boolean(t.ownerExact),
      });
      if (this._lineageBelongsToTurn(lineage, parentThreadId, parentTurnId, parentHasOtherWork)) {
        if (!t.isTerminal()) {
          ownedTrackers.add(t);
        }
        candidateThreads.add(t.threadId);
      }
    }

    // 2. Identify pending approvals owned by (parentThreadId, parentTurnId) on descendant threads
    for (const [aprId, entry] of this.pendingApprovals.entries()) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      if (!entryThread || entryThread === parentThreadId) continue;
      if (entry.conn && this.activeConn && entry.conn !== this.activeConn) continue;
      const entryTurn = entry.originTurnId ?? normalizeTurnIdFromParams(entry.params);
      const lineage = this._resolveApprovalLineage(
        entryThread,
        entryTurn,
        entry.ownerTurnKey ?? null,
        {
          pinnedOwnerExact: Boolean(entry.ownerExact),
          requireExactOwner: Boolean(entry.requiresExactOwner),
        }
      );
      if (this._lineageBelongsToTurn(lineage, parentThreadId, parentTurnId, parentHasOtherWork)) {
        ownedApprovalIds.add(aprId);
        candidateThreads.add(entryThread);
        if (entryTurn) {
          const entryTracker = this.turns.get(`${entryThread}:${entryTurn}`);
          if (entryTracker && !entryTracker.bridgeOwned && !entryTracker.isTerminal()) {
            ownedTrackers.add(entryTracker);
          }
        }
      }
    }

    // 3. Also include direct/transitive linked child threads that may already have completed or have no tracker yet
    const queue = [{ threadId: parentThreadId, turnId: parentTurnId }];
    const visited = new Set([parentThreadId]);
    while (queue.length > 0) {
      const current = queue.shift();
      for (const [childThreadId, link] of this.parentByChildThread.entries()) {
        if (visited.has(childThreadId)) continue;
        if (link.conn && this.activeConn && link.conn !== this.activeConn) continue;
        if (link.parentThreadId !== current.threadId) continue;
        const explicitTurnIds =
          Array.isArray(link.parentTurnIds) && link.parentTurnIds.length > 0
            ? link.parentTurnIds
            : link.parentTurnId
              ? [link.parentTurnId]
              : [];
        if (current.turnId && explicitTurnIds.length > 0 && !explicitTurnIds.includes(current.turnId)) {
          continue;
        }
        if (current.turnId && explicitTurnIds.length === 0 && parentHasOtherWork) {
          continue;
        }
        if (this._hasActiveBridgeOwnedTurnForThread(childThreadId)) continue;
        if (this._hasInFlightTurnStartForThread(childThreadId)) continue;
        visited.add(childThreadId);
        candidateThreads.add(childThreadId);
        queue.push({ threadId: childThreadId, turnId: null });
      }
    }

    return { ownedTrackers, ownedApprovalIds, candidateThreads };
  }

  _cleanupOwnedDescendantsForSettledTracker(tracker) {
    if (!tracker || !tracker.isTerminal()) return;
    const { ownedTrackers, ownedApprovalIds, candidateThreads } =
      this._collectOwnedDescendantScope(tracker.threadId, tracker.turnId);

    for (const childTracker of ownedTrackers) {
      childTracker.markDetached();
    }

    if (tracker.status === "interrupted" || tracker.status === "failed") {
      for (const aprId of ownedApprovalIds) {
        const entry = this.pendingApprovals.get(aprId);
        if (!entry) continue;
        const declinePayload = this._tryAutoRespond(entry.method, entry.params, "decline");
        if (declinePayload !== null && entry.conn && !entry.conn.closed) {
          try {
            this._writeJsonOnConn(entry.conn, {
              jsonrpc: "2.0",
              id: entry.rpcId,
              result: declinePayload,
            });
          } catch {}
        }
        this.pendingApprovals.delete(aprId);
        this._recordResolvedApproval(aprId, {
          resolvedAt: Date.now(),
          method: entry.method,
          resolvedBy: "parent_settled",
        });
      }
    }

    for (const childThreadId of candidateThreads) {
      // Only unsubscribe if this child thread has no other active non-detached tracker (e.g. reused child under sibling turn B)
      this._bestEffortUnsubscribeInternalChild(childThreadId);
    }
  }

  _retireApprovalsForExactTurn(threadId, turnId, resolvedBy = "turn_settled") {
    for (const [aprId, entry] of Array.from(this.pendingApprovals.entries())) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      const entryTurn = entry.originTurnId ?? normalizeTurnIdFromParams(entry.params);
      if (entryThread === threadId && entryTurn === turnId) {
        this.pendingApprovals.delete(aprId);
        this._recordResolvedApproval(aprId, {
          resolvedAt: Date.now(),
          method: entry.method,
          resolvedBy,
        });
      }
    }
  }

  _retireApprovalsForPhysicalThread(threadId, resolvedBy = "thread_closed") {
    for (const [aprId, entry] of Array.from(this.pendingApprovals.entries())) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      if (entryThread === threadId) {
        this.pendingApprovals.delete(aprId);
        this._recordResolvedApproval(aprId, {
          resolvedAt: Date.now(),
          method: entry.method,
          resolvedBy,
        });
      }
    }
  }

  _bestEffortUnsubscribeInternalChild(childThreadId) {
    if (!childThreadId || !this.internalChildThreads.has(childThreadId)) return;
    if (this.subscribedThreads.has(childThreadId)) return;
    if (this._hasActiveTurnForThread(childThreadId)) return;
    if (this._hasInFlightTurnStartForThread(childThreadId)) return;
    if (this._hasPendingApprovalsForThread(childThreadId)) return;
    this.internalChildThreads.delete(childThreadId);
    const conn = this.activeConn;
    if (!conn || conn.closed || typeof this._rawRequestOnConn !== "function") return;
    this.expectedThreadCloses.set(
      childThreadId,
      (this.expectedThreadCloses.get(childThreadId) || 0) + 1
    );
    this._rawRequestOnConn(conn, "thread/unsubscribe", { threadId: childThreadId }, 5_000)
      .then((res) => {
        if (res?.status === "notSubscribed" || res?.status === "notLoaded") {
          this._decrementExpectedThreadClose(childThreadId);
        }
      })
      .catch(() => {
        this._decrementExpectedThreadClose(childThreadId);
      });
  }

  _pruneOrphanLineage() {
    for (const [childThreadId, link] of Array.from(this.parentByChildThread.entries())) {
      const childHasTracker = this._hasActiveTurnForThread(childThreadId);
      const childHasPending = this._hasPendingApprovalsForThread(childThreadId);
      if (!childHasTracker && !childHasPending) {
        const parentHasActive = this._hasActiveTurnForThread(link.parentThreadId);
        const parentHasInFlight = this._hasInFlightTurnStartForThread(link.parentThreadId);
        if (!parentHasActive && !parentHasInFlight) {
          this.parentByChildThread.delete(childThreadId);
        }
      }
    }
  }

  _settleTracker(tracker, status, turnError = null, durationMs = null) {
    if (!tracker || tracker.isTerminal()) return false;
    const validStatus = TERMINAL_TURN_STATUSES.has(status) ? status : "failed";
    const resolvedError =
      validStatus === "failed" && status !== "failed" && !turnError
        ? { message: `Invalid terminal turn status '${String(status)}'.` }
        : turnError;

    tracker.markTerminal(validStatus, resolvedError, durationMs);

    // Retire stale pending approvals belonging to this exact physical turn
    this._retireApprovalsForExactTurn(tracker.threadId, tracker.turnId, "turn_settled");

    // Detach exclusively owned internal descendants, retire abandoned child approvals on interrupt/fail, and release idle children
    this._cleanupOwnedDescendantsForSettledTracker(tracker);

    tracker.notifyWaiters({ outcome: "completed" });
    tracker.notifyTerminalWaiters({ outcome: "completed" });
    this._pruneOrphanLineage();
    return true;
  }

  _handleNotification(msg) {
    const p = msg.params || {};
    switch (msg.method) {
      case "thread/started": {
        const thr = p.thread;
        if (thr?.id && thr?.parentThreadId) {
          this._linkChildThread(thr.id, thr.parentThreadId, null, "thread/started");
        }
        break;
      }
      case "turn/started": {
        if (p.threadId && p.turn?.id) {
          const key = `${p.threadId}:${p.turn.id}`;
          if (!this.turns.has(key)) {
            const activeReview = this._findActiveReviewTracker(p.threadId);
            if (activeReview && activeReview.turnId !== p.turn.id) {
              // codex app-server may emit an auxiliary turn/started with a separate internal
              // turnId during review/start while all items and turn/completed arrive on the
              // review turnId. Skip creating an orphan tracker that would never complete.
              break;
            }
          }
          const rootTurnId = typeof p.turn.rootTurnId === "string" ? p.turn.rootTurnId : null;
          this._getOrCreateTracker(p.threadId, p.turn.id, undefined, {
            fromNotificationOnly: true,
            bridgeOwned: false,
            rootTurnId,
          });
          // Finding 6 & 7: Do NOT write inferred rootTurnId into direct parentByChildThread (which would flatten P->C->G);
          // instead track internal child candidacy and let unified lineage resolution consult tracker.rootTurnId.
          if (rootTurnId && rootTurnId !== p.turn.id && !this.subscribedThreads.has(p.threadId)) {
            this.internalChildThreads.add(p.threadId);
          }
          this._reconcilePendingApprovals();
        }
        break;
      }
      case "item/agentMessage/delta": {
        const tracker =
          this._findExistingTracker(p.threadId, p.turnId) ||
          this._getOrCreateTracker(p.threadId, p.turnId, undefined, {
            fromNotificationOnly: true,
            bridgeOwned: false,
          });
        if (tracker) {
          tracker.recordMessageDelta(p.itemId, p.delta);
        }
        break;
      }
      case "item/started":
      case "item/completed": {
        if (p.item?.type === "contextCompaction") {
          if (msg.method === "item/completed") {
            const tracker = this._findActiveExactTracker(p.threadId, p.turnId);
            if (tracker) {
              tracker.recordContextCompaction();
            }
          }
          break;
        }
        const tracker =
          this._findExistingTracker(p.threadId, p.turnId) ||
          this._getOrCreateTracker(p.threadId, p.turnId, undefined, {
            fromNotificationOnly: true,
            bridgeOwned: false,
          });
        if (tracker && p.item) {
          tracker.recordItem(p.item, { completed: msg.method === "item/completed" });
        }
        if (p.item?.type === "subAgentActivity" && p.item.kind === "started") {
          if (p.item.agentThreadId && p.threadId) {
            this._linkChildThread(
              p.item.agentThreadId,
              p.threadId,
              p.turnId ?? null,
              "subAgentActivity"
            );
          }
        } else if (
          p.item?.type === "collabAgentToolCall" &&
          p.item.tool === "spawnAgent" &&
          p.item.status !== "failed"
        ) {
          const senderThreadId = p.item.senderThreadId || p.threadId;
          if (senderThreadId && Array.isArray(p.item.receiverThreadIds)) {
            for (const receiverId of p.item.receiverThreadIds) {
              if (typeof receiverId === "string" && receiverId) {
                this._linkChildThread(
                  receiverId,
                  senderThreadId,
                  p.turnId ?? null,
                  "collabAgentToolCall:spawnAgent"
                );
              }
            }
          }
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        const tracker = this._findActiveExactTracker(p.threadId, p.turnId);
        if (tracker && p.tokenUsage) {
          tracker.recordTokenUsage(p.tokenUsage);
        }
        break;
      }
      case "thread/compacted": {
        const tracker = this._findActiveExactTracker(p.threadId, p.turnId);
        if (tracker) {
          tracker.recordContextCompaction();
        }
        break;
      }
      case "turn/plan/updated": {
        const tracker = this._findExistingTracker(p.threadId, p.turnId);
        if (tracker && Array.isArray(p.plan)) {
          tracker.latestPlan = p.plan
            .map((step) => `[${step.status || "pending"}] ${step.step || ""}`)
            .join("\n");
        }
        break;
      }
      case "turn/diff/updated": {
        const tracker = this._findExistingTracker(p.threadId, p.turnId);
        if (tracker && typeof p.diff === "string") {
          tracker.latestDiff = truncateText(p.diff, 8000);
        }
        break;
      }
      case "item/autoApprovalReview/completed": {
        const tracker = this._findExistingTracker(p.threadId, p.turnId);
        if (tracker) {
          tracker.guardianReviews.push({
            reviewId: p.reviewId,
            status: p.review?.status ?? null,
            riskLevel: p.review?.riskLevel ?? null,
            rationale: p.review?.rationale ?? null,
            action: p.action ?? null,
          });
        }
        break;
      }
      case "warning":
      case "guardianWarning": {
        const tracker = this._findExistingTracker(p.threadId, p.turnId);
        if (tracker) {
          tracker.warnings.push(p.message || JSON.stringify(p));
        }
        break;
      }
      case "error": {
        const tracker = this._findExistingTracker(p.threadId, p.turnId);
        if (tracker) {
          tracker.errors.push(p.error?.message || p.message || JSON.stringify(p));
        }
        break;
      }
      case "thread/status/changed": {
        // Advisory only: upstream updates idle watch state before emitting turn/completed,
        // so never prematurely settle a turn from idle/notLoaded. Record systemError diagnostics.
        if (p.threadId && p.status?.type === "systemError") {
          for (const tracker of this.turns.values()) {
            if (tracker.threadId === p.threadId && !tracker.isTerminal() && !tracker.detached) {
              tracker.errors.push("Thread entered systemError status.");
            }
          }
        }
        break;
      }
      case "thread/closed": {
        if (p.threadId) {
          const expectedCount = this.expectedThreadCloses.get(p.threadId) || 0;
          if (expectedCount > 0) {
            this._decrementExpectedThreadClose(p.threadId);
            // Expected closure from an earlier intentional unsubscribe:
            // preserve any newly resumed bridge subscription, but detach any late non-bridgeOwned trackers
            // and retire any abandoned approvals on an unsubscribed thread (Finding 8).
            if (!this.subscribedThreads.has(p.threadId)) {
              for (const tracker of this.turns.values()) {
                if (
                  tracker.threadId === p.threadId &&
                  !tracker.bridgeOwned &&
                  !tracker.isTerminal() &&
                  (!tracker.conn || !this.activeConn || tracker.conn === this.activeConn)
                ) {
                  tracker.markDetached();
                }
              }
              if (
                !this._hasActiveBridgeOwnedTurnForThread(p.threadId) &&
                !this._hasInFlightTurnStartForThread(p.threadId)
              ) {
                this._retireApprovalsForPhysicalThread(p.threadId, "thread_closed");
              }
              this.internalChildThreads.delete(p.threadId);
              this.parentByChildThread.delete(p.threadId);
              this._pruneOrphanLineage();
              this.touchIdleTimer();
            }
            break;
          }
          this._recordUnexpectedThreadClose(p.threadId);
          this.subscribedThreads.delete(p.threadId);
          this.internalChildThreads.delete(p.threadId);
          this.parentByChildThread.delete(p.threadId);
          // Synchronously revoke any in-flight start policies so approvals arriving before runTurn resumes cannot auto-accept.
          this.inFlightStartPoliciesByThread.delete(p.threadId);
          this.pendingTurnPolicyByThread.delete(p.threadId);
          this.pendingTurnPolicyOwnerByThread.delete(p.threadId);
          const closeErr = {
            message: `Thread '${p.threadId}' closed unexpectedly before turn completed.`,
          };
          for (const tracker of this.turns.values()) {
            if (
              tracker.threadId === p.threadId &&
              !tracker.isTerminal() &&
              (!tracker.conn || !this.activeConn || tracker.conn === this.activeConn)
            ) {
              this._settleTracker(tracker, "failed", closeErr, null);
            }
          }
          this._retireApprovalsForPhysicalThread(p.threadId, "thread_closed");
          this._pruneOrphanLineage();
          this.touchIdleTimer();
        }
        break;
      }
      case "serverRequest/resolved": {
        const explicitThreadId = normalizeThreadIdFromParams(p);
        const affectedThreads = new Set();
        if (explicitThreadId) affectedThreads.add(explicitThreadId);
        if (p.requestId !== undefined) {
          for (const [aprId, entry] of Array.from(this.pendingApprovals.entries())) {
            // Finding 9: Strict RPC ID equality (numeric 7 !== string "7")
            if (entry.rpcId !== p.requestId) continue;
            if (entry.conn && this.activeConn && entry.conn !== this.activeConn) continue;
            const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
            if (explicitThreadId && entryThread && entryThread !== explicitThreadId) continue;
            if (entryThread) affectedThreads.add(entryThread);
            this.pendingApprovals.delete(aprId);
            this._recordResolvedApproval(aprId, {
              resolvedAt: Date.now(),
              method: entry.method,
              resolvedBy: "server",
            });
          }
        }
        for (const tid of affectedThreads) {
          this._maybeUnsubscribeThread(tid);
        }
        break;
      }
      case "turn/completed": {
        const turn = p.turn || {};
        const hasThreadId = typeof p.threadId === "string" && p.threadId.length > 0;
        const hasTurnId = typeof turn.id === "string" && turn.id.length > 0;
        let tracker = null;
        if (hasThreadId && hasTurnId) {
          tracker =
            this.turns.get(`${p.threadId}:${turn.id}`) ||
            this._getOrCreateTracker(p.threadId, turn.id, undefined, {
              fromNotificationOnly: true,
              bridgeOwned: false,
            });
        } else if (hasThreadId) {
          tracker = this._findSoleActiveTrackerForThread(p.threadId);
        }

        if (tracker && !tracker.isTerminal()) {
          const rawStatus = turn.status;
          const resolvedStatus =
            rawStatus === undefined || rawStatus === null
              ? "completed"
              : TERMINAL_TURN_STATUSES.has(rawStatus)
                ? rawStatus
                : "failed";
          const resolvedError =
            resolvedStatus === "failed" && rawStatus !== "failed"
              ? {
                  message: `codex app-server emitted turn/completed with non-terminal status '${String(rawStatus)}'.`,
                  rawStatus,
                }
              : turn.error ?? null;
          const allowCompactionCompletion =
            hasThreadId && hasTurnId && rawStatus === "completed";
          if (Array.isArray(turn.items)) {
            for (const item of turn.items) {
              tracker.recordItem(item, { completed: allowCompactionCompletion });
            }
          }
          this._settleTracker(tracker, resolvedStatus, resolvedError, turn.durationMs ?? null);
        }
        if (hasThreadId) {
          if (!this._hasInFlightTurnStartForThread(p.threadId)) {
            this.pendingTurnPolicyByThread.delete(p.threadId);
            this.pendingTurnPolicyOwnerByThread.delete(p.threadId);
          }
          this._maybeUnsubscribeThread(p.threadId);
        }
        this.touchIdleTimer();
        break;
      }
      default:
        break;
    }
  }

  _getPendingApprovalsForScope(threadId = null, turnId = null, { markSurfaced = true } = {}) {
    const list = [];
    for (const entry of this.pendingApprovals.values()) {
      const entryThread = entry.originThreadId ?? normalizeThreadIdFromParams(entry.params);
      const entryTurn = entry.originTurnId ?? normalizeTurnIdFromParams(entry.params);
      const lineage = this._resolveApprovalLineage(
        entryThread,
        entryTurn,
        entry.ownerTurnKey ?? null,
        {
          pinnedOwnerExact: Boolean(entry.ownerExact),
          requireExactOwner: Boolean(entry.requiresExactOwner),
        }
      );

      let matches = false;
      if (!threadId && !turnId) {
        matches = true;
      } else if (!threadId && turnId) {
        // Turn-only query: must match an explicit turn ID (never unrelated thread-scoped requests)
        if (entryTurn === turnId) {
          matches = true;
        } else {
          for (const anc of lineage.ancestors) {
            if (!anc.ambiguous && anc.turnId === turnId) {
              matches = true;
              break;
            }
          }
        }
      } else if (threadId && !turnId) {
        if (entryThread === threadId) {
          matches = true;
        } else {
          for (const anc of lineage.ancestors) {
            if (anc.threadId === threadId) {
              matches = true;
              break;
            }
          }
        }
      } else {
        // Both threadId and turnId specified
        if (entryThread === threadId && (!entryTurn || entryTurn === turnId)) {
          matches = true;
        } else {
          for (const anc of lineage.ancestors) {
            if (anc.threadId !== threadId || anc.ambiguous) continue;
            if (
              anc.turnId === turnId ||
              (!anc.turnId &&
                !this._hasInFlightTurnStartForThread(threadId) &&
                this._isSoleActiveTurnOnThread(threadId, turnId))
            ) {
              matches = true;
              break;
            }
          }
        }
      }

      if (!matches) continue;
      if (markSurfaced) {
        entry.surfacedForManual = true;
      }

      const { rootThreadId, rootTurnId } = this._extractRootInfoFromLineage(lineage, entryThread);

      const item = {
        approvalId: entry.approvalId,
        scope: entryTurn ? "turn" : "thread",
        method: entry.method,
        params: entry.params,
        createdAt: entry.createdAt,
      };
      if (rootThreadId) {
        item.rootThreadId = rootThreadId;
        if (rootTurnId) {
          item.rootTurnId = rootTurnId;
        }
      }
      list.push(item);
    }
    return list;
  }

  _tryAutoRespond(method, params, policy) {
    if (policy === "defer") return null;
    const isAccept = policy === "accept_for_session" || policy === "accept_once";
    const isDecline = policy === "decline";
    if (!isAccept && !isDecline) return null;

    // Finding 4: Distinguish an absent list from an explicitly supplied empty list [].
    const available = Array.isArray(params?.availableDecisions) ? params.availableDecisions : null;
    const pickPermittedDecision = (candidates) => {
      if (available === null) return candidates[0];
      for (const candidate of candidates) {
        if (available.includes(candidate)) return candidate;
      }
      return null;
    };

    // Never auto-accept humanCommand checkpoints; those require a real human one-time decision.
    if (method === "item/commandExecution/requestApproval" && params?.kind === "humanCommand") {
      if (!isDecline) return null;
      const decision = pickPermittedDecision(["decline", "cancel"]);
      return decision ? { decision } : null;
    }

    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval": {
        // Respect availableDecisions without escalating scope:
        // - accept_for_session may safely narrow to "accept" if "acceptForSession" is unavailable (e.g. codex 0.177.4)
        // - accept_once never escalates to "acceptForSession"
        // - decline may safely use "cancel" when "decline" is unavailable
        const candidates = isDecline
          ? ["decline", "cancel"]
          : policy === "accept_for_session"
            ? ["acceptForSession", "accept"]
            : ["accept"];
        const decision = pickPermittedDecision(candidates);
        return decision ? { decision } : null;
      }

      case "execCommandApproval":
      case "applyPatchApproval":
        return {
          decision: mapLegacyReviewDecision(
            isDecline
              ? "decline"
              : policy === "accept_for_session"
                ? "acceptForSession"
                : "accept"
          ),
        };

      case "item/permissions/requestApproval":
        if (isDecline) {
          return { permissions: {}, scope: "turn" };
        }
        return {
          permissions: {
            ...(params?.permissions?.network ? { network: params.permissions.network } : {}),
            ...(params?.permissions?.fileSystem ? { fileSystem: params.permissions.fileSystem } : {}),
          },
          scope: policy === "accept_for_session" ? "session" : "turn",
        };

      case "mcpServer/elicitation/request": {
        if (isDecline) {
          return { action: "decline", content: null, _meta: null };
        }
        const requiredFields = params?.requestedSchema?.required;
        const props = params?.requestedSchema?.properties;
        const hasInputs =
          params?.mode === "url" ||
          (Array.isArray(requiredFields) && requiredFields.length > 0) ||
          (props && Object.keys(props).length > 0);
        if (!hasInputs && policy === "accept_for_session") {
          return { action: "accept", content: {}, _meta: null };
        }
        return null;
      }

      case "item/tool/requestUserInput": {
        if (isDecline || params?.isBlocking === false) {
          return isDecline ? { answers: {} } : null;
        }
        return null;
      }

      default:
        return null;
    }
  }

  _handleServerRequest(conn, msg) {
    const p = msg.params || {};
    if (
      msg.method === "account/chatgptAuthTokens/refresh" ||
      msg.method === "attestation/generate"
    ) {
      try {
        this._writeJsonOnConn(conn, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `${msg.method} is not handled by external bridge` },
        });
      } catch {}
      return;
    }

    const originThreadId = normalizeThreadIdFromParams(p);
    const originTurnId = normalizeTurnIdFromParams(p);
    const { policy, sourceTracker, lineage } = this._resolveEffectivePolicy(
      originThreadId,
      originTurnId
    );

    const autoReply = this._tryAutoRespond(msg.method, p, policy);
    if (autoReply !== null) {
      try {
        this._writeJsonOnConn(conn, { jsonrpc: "2.0", id: msg.id, result: autoReply });
        this._recordAutoApproved(msg.method, policy, p, lineage.physicalActive, sourceTracker);
        return;
      } catch {
        // Fall through to manual queue if write failed
      }
    }

    const approvalId = `apr_${this.nextApprovalSeq++}`;
    const entry = {
      approvalId,
      rpcId: msg.id,
      method: msg.method,
      params: p,
      originThreadId,
      originTurnId,
      ownerTurnKey: null,
      ownerExact: false,
      requiresExactOwner: Boolean(lineage.hasAmbiguousAncestor),
      surfacedForManual: false,
      createdAt: Date.now(),
      conn,
    };
    this._updateEntryOwnerSnapshot(entry, lineage);
    this.pendingApprovals.set(approvalId, entry);
    this._notifyApprovalWaiters(entry, lineage);
  }

  async safeUnsubscribe(threadId) {
    this.subscribedThreads.delete(threadId);
    this.internalChildThreads.delete(threadId);
    const conn = this.activeConn;
    if (!threadId || !conn || conn.closed) return;
    this.expectedThreadCloses.set(threadId, (this.expectedThreadCloses.get(threadId) || 0) + 1);
    try {
      const res = await this._rawRequestOnConn(conn, "thread/unsubscribe", { threadId }, 5_000);
      if (res?.status === "notSubscribed" || res?.status === "notLoaded") {
        this._decrementExpectedThreadClose(threadId);
      }
    } catch {
      this._decrementExpectedThreadClose(threadId);
      // Ignore if thread was already closed or not subscribed
    }
  }

  async _waitOnExistingTracker(tracker, waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
    const deadline = Date.now() + Math.max(0, waitTimeoutMs);
    while (true) {
      const existingApprovals = this._getPendingApprovalsForScope(
        tracker.threadId,
        tracker.turnId,
        { markSurfaced: true }
      );
      if (tracker.isTerminal() || existingApprovals.length > 0) {
        return tracker.toSummary(existingApprovals);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (this.compactBackgroundSummary) {
          return tracker.toBackgroundSummary();
        }
        const full = tracker.toSummary(existingApprovals);
        full.status = "running_in_background";
        return full;
      }

      const outcome = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          tracker.waiters.delete(onWake);
          resolve({ outcome: "timeout" });
        }, remaining);

        const onWake = (wakeOutcome) => {
          clearTimeout(timer);
          resolve(wakeOutcome);
        };
        tracker.waiters.add(onWake);
      });

      if (outcome?.outcome === "timeout") {
        const approvalsNow = this._getPendingApprovalsForScope(
          tracker.threadId,
          tracker.turnId,
          { markSurfaced: true }
        );
        if (tracker.isTerminal() || approvalsNow.length > 0) {
          return tracker.toSummary(approvalsNow);
        }
        if (this.compactBackgroundSummary) {
          return tracker.toBackgroundSummary();
        }
        const full = tracker.toSummary(approvalsNow);
        full.status = "running_in_background";
        return full;
      }
      // Woken by an event (e.g. approval immediately resolved by server) — loop and re-check against deadline
    }
  }

  async _waitForTerminalSettlement(tracker, settleTimeoutMs = 5_000) {
    if (!tracker || tracker.isTerminal()) return;
    const timeoutMs = Math.max(0, settleTimeoutMs);
    if (timeoutMs === 0) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        tracker.terminalWaiters.delete(onTerminal);
        resolve();
      }, timeoutMs);
      const onTerminal = () => {
        clearTimeout(timer);
        resolve();
      };
      tracker.terminalWaiters.add(onTerminal);
    });
  }

  async getTurnStatus(
    threadId,
    turnId,
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUTS.codex_turn_status
  ) {
    if (!threadId || !turnId) {
      throw new Error("Both threadId and turnId are required.");
    }
    const tracker = this.turns.get(`${threadId}:${turnId}`);
    if (!tracker) {
      throw new Error(
        `Turn '${turnId}' on thread '${threadId}' is not active in this bridge process (it may have never been started here or already expired). Use codex_thread_read to inspect persisted history.`
      );
    }
    return this._waitOnExistingTracker(tracker, waitTimeoutMs);
  }

  async resolveComputerUseCapability(threadId, cwd) {
    const cwds = cwd ? [cwd] : [];
    const [mcpRes, skillRes, pluginRes] = await Promise.allSettled([
      this.request("mcpServerStatus/list", {
        limit: 50,
        ...(threadId ? { threadId } : {}),
      }),
      this.request("skills/list", { cwds, forceReload: false }, 15_000),
      this.request("plugin/list", { cwds }, 15_000),
    ]);

    const enabledCuPlugins = [];
    if (pluginRes.status === "fulfilled") {
      for (const mp of pluginRes.value?.marketplaces || []) {
        for (const pl of mp.plugins || []) {
          if (
            `${pl.id} ${pl.name}`.toLowerCase().includes("computer-use") &&
            pl.installed &&
            pl.enabled
          ) {
            enabledCuPlugins.push(pl.id || pl.name);
          }
        }
      }
    }

    let cuaServer = null;
    if (mcpRes.status === "fulfilled") {
      for (const s of mcpRes.value?.data || []) {
        const isCua =
          s.name === "cua_repl" ||
          String(s.pluginId || "").toLowerCase().includes("computer-use") ||
          s.name.toLowerCase().includes("computer");
        if (isCua) {
          const toolNames = Object.keys(s.tools || {});
          cuaServer = {
            name: s.name,
            pluginId: s.pluginId ?? null,
            runtimeStatus: s.runtimeStatus ?? null,
            toolNames,
            toolCount: toolNames.length,
            toolsError: s.toolsError ?? null,
          };
          if (cuaServer.toolCount > 0 && !cuaServer.toolsError) {
            break;
          }
        }
      }
    }

    let cuSkill = null;
    if (skillRes.status === "fulfilled") {
      for (const entry of skillRes.value?.data || []) {
        for (const skill of entry.skills || []) {
          const idLower = `${skill.name || ""} ${skill.pluginId || ""}`.toLowerCase();
          if (
            (idLower.includes("computer-use") || idLower.includes("computer_use")) &&
            skill.enabled
          ) {
            cuSkill = skill;
            break;
          }
        }
        if (cuSkill) break;
      }
    }

    const cuaReady = Boolean(
      cuaServer && cuaServer.toolCount > 0 && !cuaServer.toolsError
    );
    const skillReady = Boolean(cuSkill);

    return {
      ready: (enabledCuPlugins.length > 0 || skillReady) && (cuaReady || skillReady),
      mode: cuaReady ? "cua_repl" : skillReady ? "skill" : null,
      enabledPlugins: enabledCuPlugins,
      cuaServer,
      skill: cuSkill,
    };
  }

  async runTurn(options) {
    const {
      mode = "new", // "new" | "fork" | "resume"
      threadId: inputThreadId,
      prompt,
      cwd,
      title,
      sectionId,
      model,
      effort,
      sandbox,
      networkAccess,
      writableRoots,
      approvalPolicy,
      approvalsReviewer,
      approvalHandling = "defer",
      useComputerUse = false,
      skills = [],
      images = [],
      ephemeral = false,
      waitTimeoutMs = DEFAULT_WAIT_TIMEOUTS.codex_turn_send,
    } = options;

    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("Non-empty 'prompt' string is required.");
    }
    if (mode !== "new" && mode !== "fork" && mode !== "resume") {
      throw new Error(`Unsupported mode '${mode}'. Expected 'new', 'fork', or 'resume'.`);
    }
    if ((mode === "fork" || mode === "resume") && !inputThreadId) {
      throw new Error(`threadId is required when mode='${mode}'`);
    }
    if (ephemeral && sectionId !== undefined && sectionId !== null) {
      throw new Error("Cannot combine ephemeral=true with sectionId (ephemeral threads cannot be placed in sections).");
    }

    // Only apply opinionated defaults on 'new'; 'fork' and 'resume' inherit the source thread's settings unless explicitly overridden.
    const effectiveSandbox = sandbox ?? (mode === "new" ? "workspace-write" : undefined);
    const effectiveApprovalPolicy =
      approvalPolicy ?? (mode === "new" ? "on-request" : undefined);
    const effectiveReviewer = approvalsReviewer ?? (mode === "new" ? "user" : undefined);

    const sandboxValidation = validateSandboxOverrideInputs({
      networkAccess,
      writableRoots,
      effectiveSandbox,
    });
    if (
      mode === "resume" &&
      sandboxValidation.hasSandboxOverride &&
      (this._hasActiveTurnForThread(inputThreadId) ||
        this._hasInFlightTurnStartForThread(inputThreadId))
    ) {
      throw new Error(
        `Cannot apply 'networkAccess'/'writableRoots' override while thread '${inputThreadId}' has an active turn; wait for the turn to complete or use mode='fork'.`
      );
    }

    const startToken = Symbol("runTurn");
    let trackedStartThreadId = null;
    let startState = null;
    if (mode === "resume") {
      trackedStartThreadId = inputThreadId;
      startState = this._beginInFlightTurnStart(trackedStartThreadId, startToken);
    }

    let threadInfo;
    try {
      await this.ensureConnected();

      if (mode === "new") {
        threadInfo = await this.request("thread/start", {
          cwd: cwd || process.cwd(),
          ...(model ? { model } : {}),
          ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
          ...(effectiveApprovalPolicy !== undefined
            ? { approvalPolicy: effectiveApprovalPolicy }
            : {}),
          ...(effectiveReviewer !== undefined ? { approvalsReviewer: effectiveReviewer } : {}),
          ephemeral,
        });
      } else if (mode === "fork") {
        threadInfo = await this.request("thread/fork", {
          threadId: inputThreadId,
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
          ...(effectiveApprovalPolicy !== undefined
            ? { approvalPolicy: effectiveApprovalPolicy }
            : {}),
          ...(effectiveReviewer !== undefined ? { approvalsReviewer: effectiveReviewer } : {}),
          ephemeral,
          excludeTurns: true,
        });
      } else {
        threadInfo = await this.request("thread/resume", {
          threadId: inputThreadId,
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
          ...(effectiveApprovalPolicy !== undefined
            ? { approvalPolicy: effectiveApprovalPolicy }
            : {}),
          ...(effectiveReviewer !== undefined ? { approvalsReviewer: effectiveReviewer } : {}),
        });
      }
    } catch (err) {
      if (trackedStartThreadId) {
        this._endInFlightTurnStart(trackedStartThreadId, startToken);
        this._maybeUnsubscribeThread(trackedStartThreadId);
      }
      throw err;
    }

    const threadId = threadInfo?.thread?.id;
    if (!threadId) {
      if (trackedStartThreadId) {
        this._endInFlightTurnStart(trackedStartThreadId, startToken);
        this._maybeUnsubscribeThread(trackedStartThreadId);
      }
      throw new Error("Failed to obtain threadId from codex app-server");
    }
    if (trackedStartThreadId && trackedStartThreadId !== threadId) {
      this._endInFlightTurnStart(trackedStartThreadId, startToken);
      this._maybeUnsubscribeThread(trackedStartThreadId);
      trackedStartThreadId = null;
    }
    if (!trackedStartThreadId) {
      trackedStartThreadId = threadId;
      startState = this._beginInFlightTurnStart(trackedStartThreadId, startToken);
    }
    this._markThreadSubscribed(threadId, startState);

    const metadataWarnings = [];
    try {
      if (
        mode === "resume" &&
        sandboxValidation.hasSandboxOverride &&
        threadInfo?.thread?.status?.type === "active"
      ) {
        throw new Error(
          `Cannot apply 'networkAccess'/'writableRoots' override while thread '${threadId}' has an active turn; wait for the turn to complete or use mode='fork'.`
        );
      }

      const sandboxPolicy = resolveTurnSandboxPolicy({
        sandbox,
        mode,
        networkAccess,
        writableRoots,
        threadSandbox: threadInfo?.sandbox,
      });

      if (title) {
        await this.request("thread/name/set", { threadId, name: title }).catch((err) => {
          metadataWarnings.push(`thread/name/set failed: ${err.message}`);
        });
      }
      if (sectionId !== undefined) {
        await this.request("thread/section/move", { threadId, sectionId }).catch((err) => {
          metadataWarnings.push(`thread/section/move failed: ${err.message}`);
        });
      }

      const inputItems = [];
      let computerUseMode = null;

      if (useComputerUse) {
        const cuCap = await this.resolveComputerUseCapability(
          threadId,
          cwd || threadInfo?.cwd
        );
        if (!cuCap.ready) {
          const reason = cuCap.cuaServer?.toolsError
            ? `cua_repl reported error: ${cuCap.cuaServer.toolsError}`
            : cuCap.enabledPlugins.length === 0
              ? "neither unified-computer-use nor computer-use plugin is enabled in ~/.codex"
              : "cua_repl exposed 0 tools and no computer-use skill was found";
          throw new Error(
            `Computer Use requested (useComputerUse=true), but it is not ready (${reason}). Enable Computer Use in Codex.app first.`
          );
        }
        computerUseMode = cuCap.mode;
        if (cuCap.skill) {
          inputItems.push({
            type: "skill",
            name: cuCap.skill.name,
            path: cuCap.skill.path,
          });
        }
      }

      if (Array.isArray(skills) && skills.length > 0) {
        const requestedSkillNames = new Set(skills);
        const skillRes = await this.request("skills/list", {
          cwds: [cwd || threadInfo?.cwd || process.cwd()],
        });
        const seenPaths = new Set(inputItems.map((i) => i.path));
        for (const entry of skillRes?.data || []) {
          for (const sk of entry.skills || []) {
            if (requestedSkillNames.has(sk.name) && !seenPaths.has(sk.path)) {
              seenPaths.add(sk.path);
              inputItems.push({ type: "skill", name: sk.name, path: sk.path });
            }
          }
        }
      }

      for (const imgPath of images) {
        inputItems.push({ type: "localImage", path: imgPath });
      }

      inputItems.push({
        type: "text",
        text: prompt,
        text_elements: [],
      });

      let disabledPluginIds = undefined;
      if (useComputerUse && Array.isArray(threadInfo?.disabledPluginIds)) {
        disabledPluginIds = threadInfo.disabledPluginIds.filter(
          (id) => !String(id).toLowerCase().includes("computer-use")
        );
      }

      if (
        mode === "resume" &&
        sandboxValidation.hasSandboxOverride &&
        (this._hasActiveTurnForThread(threadId) ||
          this._hasInFlightTurnStartForThread(threadId, startToken))
      ) {
        throw new Error(
          `Cannot apply 'networkAccess'/'writableRoots' override while thread '${threadId}' has an active turn; wait for the turn to complete or use mode='fork'.`
        );
      }

      if (!startState.closedUnexpectedly) {
        if (
          !this._hasActiveTurnForThread(threadId) &&
          !this.pendingTurnPolicyByThread.has(threadId)
        ) {
          this.pendingTurnPolicyByThread.set(threadId, approvalHandling);
          this.pendingTurnPolicyOwnerByThread.set(threadId, startToken);
        }
        this._setInFlightStartPolicy(threadId, startToken, approvalHandling);
      }
      startState.readyForTurnStart = true;
      if (this.request !== CodexAppServerClient.prototype.request) {
        startState.turnStartSent = true;
      }

      const turnRes = await this.request("turn/start", {
        threadId,
        input: inputItems,
        ...(disabledPluginIds !== undefined ? { disabledPluginIds } : {}),
        ...(effort ? { effort } : {}),
        ...(model ? { model } : {}),
        ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
        ...(approvalsReviewer !== undefined ? { approvalsReviewer } : {}),
        ...(sandboxPolicy !== undefined ? { sandboxPolicy } : {}),
      });

      const turnId = turnRes?.turn?.id;
      if (!turnId) {
        throw new Error("codex app-server turn/start did not return a turn.id");
      }

      const effectiveEphemeral =
        typeof threadInfo?.thread?.ephemeral === "boolean"
          ? threadInfo.thread.ephemeral
          : Boolean(ephemeral);
      const tracker = this._getOrCreateTracker(threadId, turnId, approvalHandling, {
        fromNotificationOnly: false,
        bridgeOwned: true,
        ephemeral: effectiveEphemeral,
        rootTurnId: turnRes?.turn?.rootTurnId ?? null,
      });
      this._endInFlightTurnStart(trackedStartThreadId, startToken);
      trackedStartThreadId = null;
      if (this.pendingTurnPolicyOwnerByThread.get(threadId) === startToken) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this.pendingTurnPolicyOwnerByThread.delete(threadId);
      }
      // Finding 8 / R3-5 / R3-6: If unexpected thread/closed arrived after subscribing (even across many unrelated closes
      // or after an earlier turn/started already settled the tracker), ensure terminal settlement AND retire late approvals.
      if (startState.closedUnexpectedly) {
        if (!tracker.isTerminal()) {
          this._settleTracker(
            tracker,
            "failed",
            { message: `Thread '${threadId}' closed unexpectedly before turn completed.` },
            null
          );
        }
        this._retireApprovalsForExactTurn(threadId, turnId, "thread_closed");
        if (!this.subscribedThreads.has(threadId)) {
          this._retireApprovalsForPhysicalThread(threadId, "thread_closed");
        }
      }
      this._reconcilePendingApprovals();
      if (tracker.isTerminal()) {
        // Finding 6: Re-run descendant cleanup after in-flight start ends so early-completed parents still detach/unsubscribe children.
        this._cleanupOwnedDescendantsForSettledTracker(tracker);
        this._maybeUnsubscribeThread(threadId);
      }
      for (const mw of metadataWarnings) {
        tracker.warnings.push(mw);
      }

      const summary = await this._waitOnExistingTracker(tracker, waitTimeoutMs);
      return {
        mode,
        forkedFromThreadId: mode === "fork" ? inputThreadId : null,
        model: threadInfo?.model ?? null,
        cwd: threadInfo?.cwd ?? cwd ?? null,
        computerUseMode,
        ...summary,
      };
    } catch (err) {
      if (trackedStartThreadId) {
        this._endInFlightTurnStart(trackedStartThreadId, startToken);
        trackedStartThreadId = null;
      }
      if (this.pendingTurnPolicyOwnerByThread.get(threadId) === startToken) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this.pendingTurnPolicyOwnerByThread.delete(threadId);
      }
      this._maybeUnsubscribeThread(threadId);
      throw err;
    }
  }

  async interruptTurn(threadId, turnId, settleTimeoutMs = 5_000) {
    if (!threadId || !turnId) {
      throw new Error("threadId and turnId are required to interrupt a turn.");
    }
    const res = await this.request("turn/interrupt", { threadId, turnId });
    const tracker = this.turns.get(`${threadId}:${turnId}`);
    if (tracker && !tracker.isTerminal()) {
      await this._waitForTerminalSettlement(tracker, settleTimeoutMs);
    }
    this._maybeUnsubscribeThread(threadId);
    return {
      interrupted: true,
      threadId,
      turnId,
      status: tracker?.status ?? "interrupted",
      result: res,
    };
  }

  async runReview({
    cwd,
    targetType = "uncommittedChanges",
    branch,
    sha,
    instructions,
    ephemeral = false,
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUTS.codex_review_start,
  }) {
    await this.ensureConnected();
    const threadInfo = await this.request("thread/start", {
      cwd: cwd || process.cwd(),
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral,
    });
    const threadId = threadInfo?.thread?.id;
    if (!threadId) {
      throw new Error("Failed to start review thread");
    }
    const reviewToken = Symbol("runReview");
    let trackedReviewStartThreadId = threadId;
    let activeReviewThreadId = threadId;
    const reviewStartState = this._beginInFlightTurnStart(trackedReviewStartThreadId, reviewToken);
    this._markThreadSubscribed(threadId, reviewStartState);

    try {
      let target;
      switch (targetType) {
        case "baseBranch":
          if (!branch) throw new Error("branch is required when targetType='baseBranch'");
          target = { type: "baseBranch", branch };
          break;
        case "commit":
          if (!sha) throw new Error("sha is required when targetType='commit'");
          target = { type: "commit", sha, title: null };
          break;
        case "custom":
          if (!instructions) {
            throw new Error("instructions is required when targetType='custom'");
          }
          target = { type: "custom", instructions };
          break;
        case "uncommittedChanges":
        default:
          target = { type: "uncommittedChanges" };
          break;
      }

      if (!reviewStartState.closedUnexpectedly) {
        if (
          !this._hasActiveTurnForThread(threadId) &&
          !this.pendingTurnPolicyByThread.has(threadId)
        ) {
          this.pendingTurnPolicyByThread.set(threadId, "decline");
          this.pendingTurnPolicyOwnerByThread.set(threadId, reviewToken);
        }
        this._setInFlightStartPolicy(threadId, reviewToken, "decline");
      }
      reviewStartState.readyForTurnStart = true;
      if (this.request !== CodexAppServerClient.prototype.request) {
        reviewStartState.turnStartSent = true;
      }
      const revCloseWatcher = { closedThreads: new Set() };
      this.inFlightReviewStarts.add(revCloseWatcher);
      let revRes;
      try {
        revRes = await this.request("review/start", {
          threadId,
          target,
        });
      } finally {
        this.inFlightReviewStarts.delete(revCloseWatcher);
      }
      const reviewThreadId = revRes?.reviewThreadId || threadId;
      activeReviewThreadId = reviewThreadId;
      const reviewClosedDuringStart =
        reviewThreadId === threadId
          ? reviewStartState.closedUnexpectedly
          : revCloseWatcher.closedThreads.has(reviewThreadId);
      if (reviewThreadId !== threadId) {
        if (!reviewClosedDuringStart) {
          this._markThreadSubscribed(reviewThreadId);
        }
        // Finding 10: A detached review thread is not a subagent child of an auxiliary source turn.
        this.parentByChildThread.delete(reviewThreadId);
        this.internalChildThreads.delete(reviewThreadId);
        for (const t of this.turns.values()) {
          if (t.threadId === threadId) {
            t.linkedChildThreads.delete(reviewThreadId);
          }
        }
      }
      const turnId = revRes?.turn?.id;
      if (!turnId) {
        throw new Error("codex app-server review/start did not return a turn.id");
      }
      const tracker = this._getOrCreateTracker(reviewThreadId, turnId, "decline", {
        isReviewTurn: true,
        fromNotificationOnly: false,
        bridgeOwned: true,
        ephemeral: Boolean(ephemeral),
      });
      this._endInFlightTurnStart(trackedReviewStartThreadId, reviewToken);
      trackedReviewStartThreadId = null;
      if (this.pendingTurnPolicyOwnerByThread.get(threadId) === reviewToken) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this.pendingTurnPolicyOwnerByThread.delete(threadId);
      }
      this._reconcileOrphanReviewTurnTrackers(reviewThreadId, turnId);
      if (reviewThreadId !== threadId) {
        this._reconcileOrphanReviewTurnTrackers(threadId, null);
        this._maybeUnsubscribeThread(threadId);
      }
      if (reviewClosedDuringStart) {
        if (!tracker.isTerminal()) {
          this._settleTracker(
            tracker,
            "failed",
            { message: `Thread '${reviewThreadId}' closed unexpectedly before turn completed.` },
            null
          );
        }
        this._retireApprovalsForExactTurn(reviewThreadId, turnId, "thread_closed");
        if (!this.subscribedThreads.has(reviewThreadId)) {
          this._retireApprovalsForPhysicalThread(reviewThreadId, "thread_closed");
        }
      }
      this._reconcilePendingApprovals();
      if (tracker.isTerminal()) {
        this._cleanupOwnedDescendantsForSettledTracker(tracker);
        this._maybeUnsubscribeThread(reviewThreadId);
      }
      const summary = await this._waitOnExistingTracker(tracker, waitTimeoutMs);
      if (summary.status === "running_in_background" && this.compactBackgroundSummary) {
        return {
          reviewThreadId,
          ...summary,
        };
      }
      return {
        reviewThreadId,
        target,
        ...summary,
      };
    } catch (err) {
      if (trackedReviewStartThreadId) {
        this._endInFlightTurnStart(trackedReviewStartThreadId, reviewToken);
        trackedReviewStartThreadId = null;
      }
      if (this.pendingTurnPolicyOwnerByThread.get(threadId) === reviewToken) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this.pendingTurnPolicyOwnerByThread.delete(threadId);
      }
      this._reconcileOrphanReviewTurnTrackers(threadId, null);
      this._maybeUnsubscribeThread(threadId);
      // Finding 10: Also clean up detached reviewThreadId if review/start returned malformed response after subscribing it.
      if (activeReviewThreadId && activeReviewThreadId !== threadId) {
        this._reconcileOrphanReviewTurnTrackers(activeReviewThreadId, null);
        this._maybeUnsubscribeThread(activeReviewThreadId);
      }
      throw err;
    }
  }

  async respondToApproval({
    approvalId,
    decision,
    scope = "turn",
    permissions = null,
    content = null,
    answers = null,
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUTS.codex_approval_respond,
  }) {
    if (!approvalId || typeof approvalId !== "string") {
      throw new Error("Non-empty 'approvalId' string is required.");
    }
    if (!VALID_DECISIONS.has(decision)) {
      throw new Error(
        `Explicit 'decision' is required and must be one of: ${Array.from(VALID_DECISIONS).join(", ")}.`
      );
    }

    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      const prev = this.resolvedApprovalHistory.get(approvalId);
      if (prev) {
        throw new Error(
          `Approval '${approvalId}' (${prev.method}) was already resolved at ${new Date(prev.resolvedAt).toISOString()}.`
        );
      }
      throw new Error(
        `Approval '${approvalId}' not found. Call codex_pending_approvals to inspect active requests.`
      );
    }

    const { rpcId, method, params, conn } = pending;
    let resultPayload;

    switch (method) {
      case "item/commandExecution/requestApproval": {
        if (params?.kind === "humanCommand" && !HUMAN_COMMAND_DECISIONS.has(decision)) {
          throw new Error(
            `humanCommand checkpoint only accepts one-time decisions: accept, decline, or cancel (got '${decision}').`
          );
        }
        if (
          Array.isArray(params?.availableDecisions) &&
          !params.availableDecisions.includes(decision)
        ) {
          throw new Error(
            `Decision '${decision}' is not in availableDecisions (${JSON.stringify(params.availableDecisions)}).`
          );
        }
        resultPayload = { decision };
        break;
      }

      case "item/fileChange/requestApproval": {
        if (
          Array.isArray(params?.availableDecisions) &&
          !params.availableDecisions.includes(decision)
        ) {
          throw new Error(
            `Decision '${decision}' is not in availableDecisions (${JSON.stringify(params.availableDecisions)}).`
          );
        }
        resultPayload = { decision };
        break;
      }

      case "execCommandApproval":
      case "applyPatchApproval":
        resultPayload = { decision: mapLegacyReviewDecision(decision) };
        break;

      case "item/permissions/requestApproval": {
        if (decision === "decline" || decision === "cancel") {
          resultPayload = { permissions: {}, scope: "turn" };
        } else {
          const granted = permissions ?? {
            ...(params?.permissions?.network ? { network: params.permissions.network } : {}),
            ...(params?.permissions?.fileSystem ? { fileSystem: params.permissions.fileSystem } : {}),
          };
          resultPayload = {
            permissions: granted,
            scope: decision === "acceptForSession" ? "session" : scope,
          };
        }
        break;
      }

      case "mcpServer/elicitation/request": {
        const action =
          decision === "accept" || decision === "acceptForSession"
            ? "accept"
            : decision === "cancel"
              ? "cancel"
              : "decline";
        if (action === "accept") {
          const reqFields = params?.requestedSchema?.required;
          if (Array.isArray(reqFields) && reqFields.length > 0) {
            if (!content || typeof content !== "object") {
              throw new Error(
                `MCP elicitation requires structured 'content' fields: ${reqFields.join(", ")}.`
              );
            }
            for (const rf of reqFields) {
              if (!(rf in content)) {
                throw new Error(`Missing required field '${rf}' in 'content' for MCP elicitation.`);
              }
            }
          }
        }
        resultPayload = {
          action,
          content: action === "accept" ? content ?? {} : null,
          _meta: null,
        };
        break;
      }

      case "item/tool/requestUserInput": {
        const formattedAnswers = {};
        if (decision === "accept" || decision === "acceptForSession") {
          if (!answers || typeof answers !== "object") {
            throw new Error(
              "Answering 'item/tool/requestUserInput' with accept requires an 'answers' object mapping question IDs to answers."
            );
          }
          for (const [qId, val] of Object.entries(answers)) {
            formattedAnswers[qId] = Array.isArray(val)
              ? { answers: val.map(String) }
              : { answers: [String(val)] };
          }
        }
        resultPayload = { answers: formattedAnswers };
        break;
      }

      default:
        resultPayload = content ?? { decision };
        break;
    }

    // Snapshot physical identity and wait target before sending reply and deleting the pending entry
    // Finding 5: Resolve lineage using the exact same source of truth as listing so listing, ack, and waiting agree.
    const originThreadId = pending.originThreadId ?? normalizeThreadIdFromParams(params);
    const originTurnId = pending.originTurnId ?? normalizeTurnIdFromParams(params);
    const physicalTracker =
      originThreadId && originTurnId
        ? this.turns.get(`${originThreadId}:${originTurnId}`) || null
        : null;

    const lineage = this._resolveApprovalLineage(
      originThreadId,
      originTurnId,
      pending.ownerTurnKey ?? null,
      {
        pinnedOwnerExact: Boolean(pending.ownerExact),
        requireExactOwner: Boolean(pending.requiresExactOwner),
      }
    );
    const {
      rootThreadId,
      rootTurnId,
      rootTracker: ownerRootTracker,
    } = this._extractRootInfoFromLineage(lineage, originThreadId);

    let waitTracker = null;
    if (waitTimeoutMs > 0) {
      if (physicalTracker?.bridgeOwned) {
        waitTracker = physicalTracker;
      } else if (
        ownerRootTracker &&
        ownerRootTracker.bridgeOwned &&
        !ownerRootTracker.isTerminal()
      ) {
        waitTracker = ownerRootTracker;
      } else if (rootThreadId) {
        // Known root turn (e.g. B before its turn/start binds, or an already-terminal root) must never fall back to another turn.
        waitTracker = null;
      } else if (physicalTracker) {
        waitTracker = physicalTracker;
      } else if (originThreadId && !originTurnId) {
        waitTracker = this._findSoleActiveTrackerForThread(originThreadId, {
          bridgeOwnedOnly: true,
        });
      }
    }

    this._writeJsonOnConn(conn, { jsonrpc: "2.0", id: rpcId, result: resultPayload });
    this.pendingApprovals.delete(approvalId);
    this._recordResolvedApproval(approvalId, {
      resolvedAt: Date.now(),
      method,
      decision,
    });

    // Run physical thread cleanup independently of any longer root wait
    if (originThreadId) {
      this._maybeUnsubscribeThread(originThreadId);
    }

    if (waitTimeoutMs > 0 && waitTracker) {
      const summary = await this._waitOnExistingTracker(waitTracker, waitTimeoutMs);
      this._maybeUnsubscribeThread(waitTracker.threadId);
      return summary;
    }

    if (rootThreadId && rootThreadId !== originThreadId) {
      this._maybeUnsubscribeThread(rootThreadId);
    }
    return {
      resolved: true,
      approvalId,
      method,
      decision,
      scope: originTurnId ? "turn" : "thread",
      threadId: originThreadId,
      turnId: originTurnId,
      ...(rootThreadId ? { rootThreadId, rootTurnId } : {}),
    };
  }

  close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const conn = this.activeConn;
    if (conn) {
      this._killConnProcess(conn);
      this._teardownConnection(conn, new Error("Client closed"));
    }
  }
}
