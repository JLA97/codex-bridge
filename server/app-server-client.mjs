import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const MAX_RETAINED_TERMINAL_TURNS = 50;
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

class TurnTracker {
  constructor({
    threadId,
    turnId,
    approvalHandling = "defer",
    isReviewTurn = false,
    fromNotificationOnly = false,
  }) {
    this.threadId = threadId;
    this.turnId = turnId;
    this.approvalHandling = approvalHandling;
    this.isReviewTurn = Boolean(isReviewTurn);
    this.hasReviewMode = false;
    this.fromNotificationOnly = Boolean(fromNotificationOnly);
    this.policyLocked = false;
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
      this.hasReviewMode
    );
  }

  isTerminal() {
    return (
      this.status === "completed" ||
      this.status === "failed" ||
      this.status === "interrupted"
    );
  }

  markTerminal(status, turnError = null, durationMs = null) {
    this.status = status;
    this.turnError = turnError;
    this.durationMs = durationMs;
    this.completedAtWallMs = Date.now();
  }

  notifyWaiters(outcome) {
    for (const resolve of this.waiters) {
      resolve(outcome);
    }
    this.waiters.clear();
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
    this.inFlightTurnStartsByThread = new Map(); // threadId -> Set<Symbol> of runTurn calls currently starting
    this.subscribedThreads = new Set(); // threadIds currently subscribed on activeConn
    this.pendingApprovals = new Map(); // approvalId -> { approvalId, rpcId, method, params, createdAt, conn }
    this.resolvedApprovalHistory = new Map(); // approvalId -> { resolvedAt, method, decision }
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
    const terminalEntries = [];
    for (const [key, tracker] of this.turns.entries()) {
      if (!tracker.isTerminal()) continue;
      if (tracker.completedAtWallMs && now - tracker.completedAtWallMs > TERMINAL_TURN_TTL_MS) {
        this._evictTurnEntry(key, tracker);
      } else {
        terminalEntries.push([key, tracker]);
      }
    }
    if (terminalEntries.length > MAX_RETAINED_TERMINAL_TURNS) {
      terminalEntries.sort(
        (a, b) => (a[1].completedAtWallMs || 0) - (b[1].completedAtWallMs || 0)
      );
      const excess = terminalEntries.length - MAX_RETAINED_TERMINAL_TURNS;
      for (let i = 0; i < excess; i++) {
        const [key, tracker] = terminalEntries[i];
        this._evictTurnEntry(key, tracker);
      }
    }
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
    for (const tracker of this.turns.values()) {
      if (!tracker.isTerminal()) return true;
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
            version: "0.2.2",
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
      if (!tracker.isTerminal()) {
        tracker.markTerminal("failed", { message: error.message });
        tracker.notifyWaiters({ outcome: "disconnected", error });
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
    let tracker = this.turns.get(key);
    if (!tracker) {
      const initialPolicy =
        requestedPolicy || this.pendingTurnPolicyByThread.get(threadId) || "defer";
      tracker = new TurnTracker({
        threadId,
        turnId,
        approvalHandling: initialPolicy,
        isReviewTurn: Boolean(options.isReviewTurn),
        fromNotificationOnly: Boolean(options.fromNotificationOnly),
      });
      if (requestedPolicy) {
        tracker.policyLocked = true;
      }
      this.turns.set(key, tracker);
    } else {
      if (options.isReviewTurn) {
        tracker.isReviewTurn = true;
      }
      if (options.fromNotificationOnly === false) {
        tracker.fromNotificationOnly = false;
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
        (tracker.isReviewTurn || tracker.hasReviewMode)
      ) {
        return tracker;
      }
    }
    return null;
  }

  _reconcileOrphanReviewTurnTrackers(threadId, keepTurnId = null) {
    if (!threadId) return;
    for (const [key, tracker] of this.turns.entries()) {
      if (
        tracker.threadId === threadId &&
        tracker.turnId !== keepTurnId &&
        !tracker.isTerminal() &&
        tracker.fromNotificationOnly &&
        !tracker.hasCapturedActivity()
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
      if (latest && !latest.isTerminal()) {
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

  _hasActiveTurnForThread(threadId) {
    for (const tracker of this.turns.values()) {
      if (tracker.threadId === threadId && !tracker.isTerminal()) {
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

  _beginInFlightTurnStart(threadId, token) {
    let owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners) {
      owners = new Set();
      this.inFlightTurnStartsByThread.set(threadId, owners);
    }
    owners.add(token);
  }

  _endInFlightTurnStart(threadId, token) {
    const owners = this.inFlightTurnStartsByThread.get(threadId);
    if (!owners) return;
    owners.delete(token);
    if (owners.size === 0) {
      this.inFlightTurnStartsByThread.delete(threadId);
    }
  }

  _hasPendingApprovalsForThread(threadId) {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.params?.threadId === threadId) return true;
    }
    return false;
  }

  _maybeUnsubscribeThread(threadId) {
    if (!threadId || !this.subscribedThreads.has(threadId)) return;
    if (this._hasActiveTurnForThread(threadId)) return;
    if (this._hasInFlightTurnStartForThread(threadId)) return;
    if (this._hasPendingApprovalsForThread(threadId)) return;
    this.safeUnsubscribe(threadId).catch(() => {});
  }

  _handleNotification(msg) {
    const p = msg.params || {};
    switch (msg.method) {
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
          this._getOrCreateTracker(p.threadId, p.turn.id, undefined, {
            fromNotificationOnly: true,
          });
        }
        break;
      }
      case "item/agentMessage/delta": {
        const tracker =
          this._findExistingTracker(p.threadId, p.turnId) ||
          this._getOrCreateTracker(p.threadId, p.turnId);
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
          this._getOrCreateTracker(p.threadId, p.turnId);
        if (tracker && p.item) {
          tracker.recordItem(p.item, { completed: msg.method === "item/completed" });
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
      case "thread/closed": {
        if (p.threadId) {
          this.subscribedThreads.delete(p.threadId);
        }
        break;
      }
      case "serverRequest/resolved": {
        let affectedThreadId = p.threadId ?? null;
        if (p.requestId !== undefined) {
          for (const [aprId, entry] of this.pendingApprovals.entries()) {
            if (String(entry.rpcId) === String(p.requestId)) {
              affectedThreadId = affectedThreadId || entry.params?.threadId || null;
              this.pendingApprovals.delete(aprId);
              this.resolvedApprovalHistory.set(aprId, {
                resolvedAt: Date.now(),
                method: entry.method,
                resolvedBy: "server",
              });
            }
          }
        }
        if (affectedThreadId) {
          this._maybeUnsubscribeThread(affectedThreadId);
        }
        break;
      }
      case "turn/completed": {
        const turn = p.turn || {};
        const tracker =
          this._findExistingTracker(p.threadId, turn.id) ||
          this._getOrCreateTracker(p.threadId, turn.id);
        if (tracker) {
          const wasAlreadyTerminal = tracker.isTerminal();
          const hasExactTurnIds =
            typeof p.threadId === "string" &&
            p.threadId.length > 0 &&
            typeof turn.id === "string" &&
            turn.id.length > 0;
          const allowCompactionCompletion =
            !wasAlreadyTerminal && hasExactTurnIds && turn.status === "completed";
          if (Array.isArray(turn.items)) {
            for (const item of turn.items) {
              tracker.recordItem(item, { completed: allowCompactionCompletion });
            }
          }
          tracker.markTerminal(
            turn.status || "completed",
            turn.error ?? null,
            turn.durationMs ?? null
          );
          tracker.notifyWaiters({ outcome: "completed" });
        }
        if (p.threadId) {
          this.pendingTurnPolicyByThread.delete(p.threadId);
          this.pendingTurnPolicyOwnerByThread.delete(p.threadId);
          this._maybeUnsubscribeThread(p.threadId);
        }
        this.touchIdleTimer();
        break;
      }
      default:
        break;
    }
  }

  _getPendingApprovalsForScope(threadId = null, turnId = null) {
    const list = [];
    for (const entry of this.pendingApprovals.values()) {
      const entryThread = entry.params?.threadId ?? null;
      const entryTurn = entry.params?.turnId ?? null;
      if (threadId && entryThread !== threadId) continue;
      if (turnId && entryTurn && entryTurn !== turnId) continue;
      list.push({
        approvalId: entry.approvalId,
        scope: entryTurn ? "turn" : "thread",
        method: entry.method,
        params: entry.params,
        createdAt: entry.createdAt,
      });
    }
    return list;
  }

  _tryAutoRespond(method, params, policy) {
    if (policy === "defer") return null;
    const isAccept = policy === "accept_for_session" || policy === "accept_once";
    const isDecline = policy === "decline";
    if (!isAccept && !isDecline) return null;

    // Never auto-accept humanCommand checkpoints; those require a real human one-time decision.
    if (method === "item/commandExecution/requestApproval" && params?.kind === "humanCommand") {
      return isDecline ? { decision: "decline" } : null;
    }

    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return {
          decision: isDecline
            ? "decline"
            : policy === "accept_for_session"
              ? "acceptForSession"
              : "accept",
        };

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
    const tracker = this._findExistingTracker(p.threadId, p.turnId);
    const policy =
      tracker?.approvalHandling ||
      (p.threadId ? this.pendingTurnPolicyByThread.get(p.threadId) : null) ||
      "defer";

    const autoReply = this._tryAutoRespond(msg.method, p, policy);
    if (autoReply !== null) {
      try {
        this._writeJsonOnConn(conn, { jsonrpc: "2.0", id: msg.id, result: autoReply });
        if (tracker) {
          tracker.autoApprovedEvents.push({
            method: msg.method,
            policy,
            summary: p.command || p.reason || p.serverName || msg.method,
          });
        }
        return;
      } catch {
        // Fall through to manual queue if write failed
      }
    }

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

    const approvalId = `apr_${this.nextApprovalSeq++}`;
    this.pendingApprovals.set(approvalId, {
      approvalId,
      rpcId: msg.id,
      method: msg.method,
      params: p,
      createdAt: Date.now(),
      conn,
    });

    if (tracker) {
      tracker.notifyWaiters({ outcome: "awaiting_approval", approvalId });
    }
  }

  async safeUnsubscribe(threadId) {
    this.subscribedThreads.delete(threadId);
    const conn = this.activeConn;
    if (!threadId || !conn || conn.closed) return;
    try {
      await this._rawRequestOnConn(conn, "thread/unsubscribe", { threadId }, 5_000);
    } catch {
      // Ignore if thread was already closed or not subscribed
    }
  }

  async _waitOnExistingTracker(tracker, waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
    const existingApprovals = this._getPendingApprovalsForScope(
      tracker.threadId,
      tracker.turnId
    );
    if (tracker.isTerminal() || existingApprovals.length > 0) {
      return tracker.toSummary(existingApprovals);
    }

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        tracker.waiters.delete(onWake);
        resolve({ outcome: "timeout" });
      }, waitTimeoutMs);

      const onWake = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      tracker.waiters.add(onWake);
    });

    const approvalsNow = this._getPendingApprovalsForScope(tracker.threadId, tracker.turnId);
    if (!tracker.isTerminal() && approvalsNow.length === 0) {
      if (this.compactBackgroundSummary) {
        return tracker.toBackgroundSummary();
      }
      const full = tracker.toSummary(approvalsNow);
      full.status = "running_in_background";
      return full;
    }
    return tracker.toSummary(approvalsNow);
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
    if (mode === "resume") {
      trackedStartThreadId = inputThreadId;
      this._beginInFlightTurnStart(trackedStartThreadId, startToken);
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
      }
      throw err;
    }

    const threadId = threadInfo?.thread?.id;
    if (!threadId) {
      if (trackedStartThreadId) {
        this._endInFlightTurnStart(trackedStartThreadId, startToken);
      }
      throw new Error("Failed to obtain threadId from codex app-server");
    }
    if (trackedStartThreadId && trackedStartThreadId !== threadId) {
      this._endInFlightTurnStart(trackedStartThreadId, startToken);
      trackedStartThreadId = null;
    }
    if (!trackedStartThreadId) {
      trackedStartThreadId = threadId;
      this._beginInFlightTurnStart(trackedStartThreadId, startToken);
    }
    this.subscribedThreads.add(threadId);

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

      if (
        !this._hasActiveTurnForThread(threadId) &&
        !this.pendingTurnPolicyByThread.has(threadId)
      ) {
        this.pendingTurnPolicyByThread.set(threadId, approvalHandling);
        this.pendingTurnPolicyOwnerByThread.set(threadId, startToken);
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

      const tracker = this._getOrCreateTracker(threadId, turnId, approvalHandling, {
        fromNotificationOnly: false,
      });
      this._endInFlightTurnStart(trackedStartThreadId, startToken);
      trackedStartThreadId = null;
      if (this.pendingTurnPolicyOwnerByThread.get(threadId) === startToken) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this.pendingTurnPolicyOwnerByThread.delete(threadId);
      }
      if (tracker.isTerminal()) {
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
      await this._waitOnExistingTracker(tracker, settleTimeoutMs);
    }
    if (!this._hasPendingApprovalsForThread(threadId)) {
      await this.safeUnsubscribe(threadId);
    }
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
    this.subscribedThreads.add(threadId);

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

      this.pendingTurnPolicyByThread.set(threadId, "decline");
      const revRes = await this.request("review/start", {
        threadId,
        target,
      });
      const reviewThreadId = revRes?.reviewThreadId || threadId;
      if (reviewThreadId !== threadId) {
        this.subscribedThreads.add(reviewThreadId);
      }
      const turnId = revRes?.turn?.id;
      if (!turnId) {
        throw new Error("codex app-server review/start did not return a turn.id");
      }
      const tracker = this._getOrCreateTracker(reviewThreadId, turnId, "decline", {
        isReviewTurn: true,
        fromNotificationOnly: false,
      });
      this._reconcileOrphanReviewTurnTrackers(reviewThreadId, turnId);
      if (reviewThreadId !== threadId) {
        this._reconcileOrphanReviewTurnTrackers(threadId, null);
      }
      if (tracker.isTerminal()) {
        this.pendingTurnPolicyByThread.delete(threadId);
        this._maybeUnsubscribeThread(reviewThreadId);
        if (reviewThreadId !== threadId) {
          this._maybeUnsubscribeThread(threadId);
        }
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
      this.pendingTurnPolicyByThread.delete(threadId);
      this._reconcileOrphanReviewTurnTrackers(threadId, null);
      this._maybeUnsubscribeThread(threadId);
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
          params.availableDecisions.length > 0 &&
          !params.availableDecisions.includes(decision)
        ) {
          throw new Error(
            `Decision '${decision}' is not in availableDecisions (${JSON.stringify(params.availableDecisions)}).`
          );
        }
        resultPayload = { decision };
        break;
      }

      case "item/fileChange/requestApproval":
        resultPayload = { decision };
        break;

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

    this._writeJsonOnConn(conn, { jsonrpc: "2.0", id: rpcId, result: resultPayload });
    this.pendingApprovals.delete(approvalId);
    this.resolvedApprovalHistory.set(approvalId, {
      resolvedAt: Date.now(),
      method,
      decision,
    });

    const threadId = params?.threadId ?? null;
    const turnId = params?.turnId ?? null;
    if (threadId && turnId && waitTimeoutMs > 0) {
      const tracker = this.turns.get(`${threadId}:${turnId}`);
      if (tracker) {
        const summary = await this._waitOnExistingTracker(tracker, waitTimeoutMs);
        this._maybeUnsubscribeThread(threadId);
        return summary;
      }
    }

    if (threadId) {
      this._maybeUnsubscribeThread(threadId);
    }
    return {
      resolved: true,
      approvalId,
      method,
      decision,
      scope: turnId ? "turn" : "thread",
      threadId,
      turnId,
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
