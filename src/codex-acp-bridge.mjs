/**
 * Strut ACP Alignment Bridge for Codex (and other non-Claude ACP agents).
 *
 * Aligns 1:1 with upstream `stakwork/strut` (`src/steps/lib/acp/prompt.ts`,
 * `agents.ts`, `models.ts`, `_sign-in.ts`, and `src/turn-doors.ts`):
 *   1. Prefers the canonical Strut preset `"codex"` whenever `npx` is on PATH
 *      so `acp/models`, `CLI_SIGN_IN["codex"]` (`codex login`), `AGENT_TITLES`,
 *      and container sandbox resolution (`AGENT_PINS.codex`) all work cleanly;
 *      falls back to raw `"codex-acp"` or our zero-dep `codex-acp-stdio.mjs`
 *      ACP server (or `codex-openai-shim.mjs`) when `npx` is absent.
 *   2. Pre-bound loopback `publicUrl` + forwarding `/mcp/turns/*` BEFORE host
 *      API-key auth (turn doors carry their own scoped one-turn `turnToken`).
 *   3. `jobCallback` relay converting ACP `plan` updates (`job.update { kind: "status" }`)
 *      into live checklist UI events.
 *   4. Structured `sign_in:` parser (`parseAcpSignInError`) matching Strut's `_sign-in.ts`.
 *   5. Optional `mode` (`plan` | `edit` | `auto`), `cwd`, `reasoning` (non-ACP), and
 *      `params.tools` filtering (`allow` / `deny` globs).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDisallowedClaudeModel, normalizeEffort } from "./codex-openai-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_CODEX_ACP_STDIO = path.join(__dirname, "codex-acp-stdio.mjs");
export const ALLOWED_ACP_MODES = new Set(["plan", "edit", "auto"]);

export function findExecutableOnPath(binName, envPath = process.env.PATH || "") {
  if (!binName) return null;
  if (path.isAbsolute(binName)) {
    try { fs.accessSync(binName, fs.constants.X_OK); return binName; } catch { return null; }
  }
  for (const dir of String(envPath).split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, binName);
    try { fs.accessSync(full, fs.constants.X_OK); return full; } catch { /* next */ }
  }
  return null;
}

/**
 * Resolves the best non-Claude Codex ACP agent string for Strut's `input.agent`:
 *   1. Explicit `explicitCmd` override (if set, non-Claude checked).
 *   2. Canonical Strut preset `"codex"` when `npx` is on PATH (preserves `acp/models`,
 *      `CLI_SIGN_IN["codex"]`, `AGENT_TITLES["codex"]`, and sandbox pin parity).
 *   3. Bundled official `@agentclientprotocol/codex-acp` launcher (`node "<launcher>"`)
 *      when `npx` is absent and a local `codex` binary is installed (full read/write
 *      `codex app-server` ACP with zero `npx` dependency).
 *   4. Raw `"codex-acp"` binary if installed without `npx`.
 *   5. Zero-dep bundled `node "<codex-acp-stdio.mjs>"` ACP server (honoring `session/set_mode`
 *      sandbox & `cwd`) if `codex` CLI is on PATH (when `allowStdioFallback !== false`).
 *   6. Otherwise returns `available: false` (`openai-shim-fallback`).
 */
export function detectLocalCodexAcp({
  explicitCmd = process.env.CONCEPTIVE_CODEX_ACP_CMD || "",
  envPath = process.env.PATH || "",
  nodePath = process.execPath,
  codexBinaryPath = "",
  bundledCodexAcpLauncherPath = "",
  stdioScriptPath = BUNDLED_CODEX_ACP_STDIO,
  allowStdioFallback = true,
} = {}) {
  const quote = (p) => (/\s/.test(p) ? `"${p}"` : p);
  const explicit = String(explicitCmd || "").trim();
  if (explicit) {
    if (isDisallowedClaudeModel(explicit, "", "")) {
      throw new Error("Anthropic / Claude agents are disabled by policy.");
    }
    return { available: true, agent: explicit, mode: "acp-explicit", isPreset: explicit === "codex" };
  }
  if (findExecutableOnPath("npx", envPath)) {
    return { available: true, agent: "codex", mode: "acp-preset-npx", isPreset: true };
  }
  const hasCodexCli = Boolean(
    (codexBinaryPath && findExecutableOnPath(codexBinaryPath, envPath)) ||
    findExecutableOnPath("codex", envPath),
  );
  if (hasCodexCli && bundledCodexAcpLauncherPath && fs.existsSync(bundledCodexAcpLauncherPath)) {
    const nodeBin = nodePath || "node";
    return {
      available: true,
      agent: `${quote(nodeBin)} ${quote(bundledCodexAcpLauncherPath)}`,
      mode: "acp-bundled-official",
      isPreset: false,
    };
  }
  if (findExecutableOnPath("codex-acp", envPath)) {
    return { available: true, agent: "codex-acp", mode: "acp-binary", isPreset: false };
  }
  if (allowStdioFallback && hasCodexCli && stdioScriptPath && fs.existsSync(stdioScriptPath)) {
    const nodeBin = nodePath || "node";
    return {
      available: true,
      agent: `${quote(nodeBin)} ${quote(stdioScriptPath)}`,
      mode: "acp-stdio-fallback",
      isPreset: false,
    };
  }
  return { available: false, agent: null, mode: "openai-shim-fallback", isPreset: false };
}

export function matchesToolPattern(toolName, pattern) {
  const t = String(toolName || "").trim();
  const p = String(pattern || "").trim();
  if (!t || !p) return false;
  if (p === "*") return true;
  if (p.endsWith("/*")) return t.startsWith(p.slice(0, -1)) || t === p;
  return t === p;
}

export function applyToolFilter(baseTools, toolFilter, requiredTools = []) {
  if (!toolFilter || typeof toolFilter !== "object") return [...baseTools];
  const allow = Array.isArray(toolFilter.allow) ? toolFilter.allow.map(String).filter(Boolean) : [];
  const deny = Array.isArray(toolFilter.deny)
    ? toolFilter.deny.map(String).filter(Boolean)
    : (Array.isArray(toolFilter.disabledTools) ? toolFilter.disabledTools.map(String).filter(Boolean) : []);
  if (!allow.length && !deny.length) return [...baseTools];
  const req = new Set(requiredTools);
  return baseTools.filter((t) => {
    if (req.has(t)) return true;
    if (deny.some((pat) => matchesToolPattern(t, pat))) return false;
    if (allow.length && !allow.some((pat) => matchesToolPattern(t, pat))) return false;
    return true;
  });
}

/**
 * Parses Strut's canonical `SignInRequired` error message (`src/steps/lib/acp/_sign-in.ts`):
 *   `sign_in: Codex is not signed in. Run \`codex login\` in a terminal, then try again.`
 * Returns structured fields for one-click login recovery UI, or `null` for non-auth errors.
 */
export function parseAcpSignInError(errOrMessage) {
  const raw = typeof errOrMessage === "string"
    ? errOrMessage
    : String(errOrMessage?.message || errOrMessage?.error || "");
  const m = raw.match(/\bsign_in:\s*([^\n]+)/i);
  if (!m) return null;
  const text = m[1].trim();
  const titleMatch = text.match(/^(.+?)\s+is not signed in\b/i);
  const cmdMatch = text.match(/`([^`]+)`/);
  return {
    isSignInRequired: true,
    code: "acp_sign_in_required",
    title: titleMatch ? titleMatch[1].trim() : "Codex",
    command: cmdMatch ? cmdMatch[1].trim() : "codex login",
    message: text,
  };
}

/**
 * Builds the `POST /workflows/orchestrator/run` or `/workflows/job/run` launch payload
 * aligned with Strut's native ACP + `jobCallback` contract.
 *
 * Note on `reasoning`: upstream Strut's `agent.ts` lists `reasoning` in `LOOP_ONLY`
 * (ignored on ACP turns — only Strut's built-in loop and `codex-openai-shim.mjs` read
 * `params.reasoning` / `reasoning_effort`). For ACP turns we omit `params.reasoning`
 * unless explicitly running on Strut's loop (`transport: "openai-shim"`).
 */
export function buildStrutAcpLaunch({
  prompt,
  session,
  model = "",
  mode = "",
  cwd = "",
  reasoning = "",
  callbackUrl,
  baseTools = [],
  requiredTools = ["job/start", "job/continue", "job/status"],
  toolFilter = null,
  useAcp = true,
  acpDetection = detectLocalCodexAcp(),
  fallbackModel = "xai/conceptive-active",
}) {
  if (isDisallowedClaudeModel("codex", model, "")) {
    throw new Error("Anthropic / Claude models are disabled by policy.");
  }
  const cleanModel = String(model || "").trim();
  const cleanMode = ALLOWED_ACP_MODES.has(String(mode || "").trim()) ? String(mode).trim() : "";
  const cleanCwd = String(cwd || "").trim();
  const cleanReasoning = reasoning ? normalizeEffort(reasoning, "") : "";
  const enableAcp = useAcp !== false && Boolean(acpDetection?.available && acpDetection?.agent);
  const filteredTools = toolFilter ? applyToolFilter(baseTools, toolFilter, requiredTools) : null;

  return {
    transport: enableAcp ? "acp" : "openai-shim",
    acpMode: acpDetection?.mode || "openai-shim-fallback",
    body: {
      input: {
        prompt,
        ...(session ? { session } : {}),
        ...(enableAcp ? { agent: acpDetection.agent } : {}),
        ...(enableAcp && cleanModel && cleanModel !== "codex-default" && cleanModel !== "default" ? { model: cleanModel } : {}),
        ...(enableAcp && cleanMode ? { mode: cleanMode } : {}),
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
      },
      params: {
        model: fallbackModel,
        ...(!enableAcp && cleanReasoning && cleanReasoning !== "default" ? { reasoning: cleanReasoning } : {}),
        ...(filteredTools ? { tools: filteredTools } : {}),
      },
      ...(callbackUrl ? { callback: { url: callbackUrl }, jobCallback: { url: callbackUrl } } : {}),
      wake: true,
    },
  };
}

/**
 * Normalizes a Strut `jobCallback` payload (`job.update` with `kind: "status"`) emitted
 * by either ACP `plan` session updates (`planUpdate`) or `job/status` tool calls.
 */
export function normalizeJobPlanCallback(cb) {
  if (!cb || cb.event !== "job.update" || cb.kind !== "status" || !cb.job) return null;
  const items = Array.isArray(cb.detail?.items)
    ? cb.detail.items
      .map((it) => ({
        text: String(it?.text || "").trim(),
        state: ["todo", "doing", "done"].includes(String(it?.state)) ? String(it.state) : "todo",
      }))
      .filter((it) => it.text)
    : [];
  return {
    jobId: String(cb.job),
    runId: String(cb.runId || cb.id || ""),
    title: String(cb.title || "").trim(),
    items,
    at: String(cb.at || new Date().toISOString()),
  };
}
