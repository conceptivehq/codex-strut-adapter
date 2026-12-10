/**
 * Strut ACP Alignment Bridge for Codex (and other non-Claude ACP agents).
 *
 * Shows the exact wiring Conceptive Desktop uses to pair Strut's native ACP
 * implementation (`src/steps/lib/acp/prompt.ts` + `src/turn-doors.ts`) with:
 *   1. Pre-bound loopback `publicUrl` so `/mcp/turns/<id>` works even when a host
 *      mounts `strut.app.fetch` behind its own Node HTTP server.
 *   2. Forwarding `/mcp/turns/*` BEFORE host API-key auth (turn doors carry their
 *      own scoped one-turn bearer `turnToken`).
 *   3. `jobCallback` relay converting ACP `plan` updates (`job.update { kind: "status" }`)
 *      into live checklist UI events.
 *   4. Optional toolset filtering (`allow` / `deny` globs) while preserving required
 *      orchestration/status tools.
 *   5. Automatic fallback to `codex-openai-shim.mjs` on machines without `npx` / `codex-acp`.
 */

import fs from "node:fs";
import path from "node:path";
import { isDisallowedClaudeModel } from "./codex-openai-shim.mjs";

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

export function detectLocalCodexAcp({ explicitCmd = process.env.CONCEPTIVE_CODEX_ACP_CMD || "", envPath = process.env.PATH || "" } = {}) {
  const explicit = String(explicitCmd || "").trim();
  if (explicit) {
    if (isDisallowedClaudeModel(explicit, "", "")) {
      throw new Error("Anthropic / Claude agents are disabled by policy.");
    }
    return { available: true, agent: explicit, mode: "acp-explicit" };
  }
  if (findExecutableOnPath("codex-acp", envPath)) {
    return { available: true, agent: "codex-acp", mode: "acp-binary" };
  }
  if (findExecutableOnPath("npx", envPath)) {
    return { available: true, agent: "codex", mode: "acp-npx" };
  }
  return { available: false, agent: null, mode: "openai-shim-fallback" };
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
 * Builds the `POST /workflows/orchestrator/run` (or `/workflows/job/run`) launch payload
 * aligned with Strut's native ACP + `jobCallback` contract.
 */
export function buildStrutAcpLaunch({
  prompt,
  session,
  model = "",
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
  const enableAcp = useAcp !== false && Boolean(acpDetection?.available && acpDetection?.agent);
  const filteredTools = toolFilter ? applyToolFilter(baseTools, toolFilter, requiredTools) : null;

  return {
    transport: enableAcp ? "acp" : "openai-shim",
    body: {
      input: {
        prompt,
        ...(session ? { session } : {}),
        ...(enableAcp ? { agent: acpDetection.agent } : {}),
        ...(enableAcp && cleanModel && cleanModel !== "codex-default" ? { model: cleanModel } : {}),
      },
      params: {
        model: fallbackModel,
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
