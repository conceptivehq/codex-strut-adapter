#!/usr/bin/env node
/**
 * Zero-dependency Agent Client Protocol (ACP) stdio server wrapping `codex exec --json`.
 *
 * Speaks Strut's exact ACP JSON-RPC 2.0 wire contract (`src/steps/lib/acp/_client.ts`,
 * `_models.ts`, `_sign-in.ts`, `prompt.ts`, and `src/turn-doors.ts`), so it can be run
 * directly by Strut's `acp/prompt` step (`agent: "node /path/to/codex-acp-stdio.mjs"`)
 * on machines where `npx` or `@agentclientprotocol/codex-acp` is unavailable, while
 * preserving:
 *   - HTTP MCP turn-door tool calls (`/mcp/turns/<id>` with scoped Bearer `turnToken`)
 *   - `session/new` & `session/load` conversation persistence
 *   - `configOptions` (`category: "model"` + `reasoning_effort`) & legacy `session/set_model`
 *   - `session/update` streaming (`agent_message_chunk`, `tool_call`, `tool_call_update`, `plan`)
 *   - `session/cancel` abort handling
 *   - ACP `-32000` (`AUTH_REQUIRED`) mapping when `codex` CLI is not signed in
 *   - Strict non-Claude / non-Anthropic model policy
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  formatMessagesForCodex,
  isDisallowedClaudeModel,
  mapAcpModeToSandbox,
  mapCodexEffort,
  parseCodexToolCalls,
  runCodexExec,
} from "./codex-openai-shim.mjs";

export const ACP_AUTH_REQUIRED_CODE = -32000;
export const ACP_INVALID_PARAMS_CODE = -32602;
export const ACP_METHOD_NOT_FOUND_CODE = -32601;
export const ACP_SESSION_NOT_FOUND_CODE = -32004;

export const DEFAULT_CODEX_ACP_MODELS = [
  { id: "default", name: "Default (Codex account)", description: "Codex CLI account default" },
  { id: "gpt-5.4", name: "GPT-5.4", description: "Flagship OpenAI Codex model" },
  { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", description: "Codex agentic coding model" },
  { id: "gpt-5.2-codex", name: "GPT-5.2 Codex", description: "Fast Codex coding model" },
  { id: "o3", name: "o3", description: "Reasoning model" },
];

const EFFORT_OPTIONS = [
  { value: "xhigh", name: "Extra High", description: "Deepest Codex reasoning effort" },
  { value: "high", name: "High", description: "High reasoning effort" },
  { value: "medium", name: "Medium", description: "Balanced reasoning effort" },
  { value: "low", name: "Low", description: "Fast, low reasoning effort" },
];

const MODE_OPTIONS = [
  { id: "read-only", name: "Plan (read-only)" },
  { id: "workspace-write", name: "Edit (workspace-write)" },
  { id: "agent-full-access", name: "Auto (full access)" },
];

function extractSystemText(systemPrompt) {
  if (!systemPrompt) return "";
  if (typeof systemPrompt === "string") return systemPrompt.trim();
  if (Array.isArray(systemPrompt.content)) {
    return systemPrompt.content
      .map((c) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }
  return "";
}

function extractPromptBlocksText(blocks) {
  if (!Array.isArray(blocks)) return String(blocks || "");
  const out = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") {
      out.push(b.text);
    } else if (b.type === "resource_link") {
      const label = b.name || b.uri || "attachment";
      out.push(`[attachment: ${label}${b.uri ? ` (${b.uri})` : ""}]`);
    } else if (b.type === "image") {
      out.push(`[image: ${b.mimeType || "image/png"}]`);
    }
  }
  return out.join("\n\n").trim();
}

function buildConfigOptions(session, modelsList) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model || "default",
      options: modelsList.map((m) => ({
        value: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
      })),
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: session.reasoningEffort || "xhigh",
      options: EFFORT_OPTIONS,
    },
  ];
}

function buildLegacyModels(session, modelsList) {
  return {
    availableModels: modelsList.map((m) => ({
      modelId: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    })),
    currentModelId: session.model || "default",
  };
}

function parseMcpResponseBody(rawText, contentType) {
  const txt = String(rawText || "").trim();
  if (!txt) return null;
  if (/text\/event-stream/i.test(String(contentType || "")) || txt.includes("\ndata:") || txt.startsWith("data:")) {
    let lastJson = null;
    for (const line of txt.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try { lastJson = JSON.parse(payload); } catch { /* ignore */ }
    }
    if (lastJson) return lastJson;
  }
  try { return JSON.parse(txt); } catch { return null; }
}

/** Minimal Streamable HTTP MCP client for Strut's per-turn door (`/mcp/turns/<id>`). */
export async function connectHttpMcpServer(serverSpec, signal) {
  if (!serverSpec || serverSpec.type !== "http" || !serverSpec.url) return null;
  const baseHeaders = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (Array.isArray(serverSpec.headers)) {
    for (const h of serverSpec.headers) {
      if (h?.name && typeof h.value === "string") {
        baseHeaders[String(h.name).toLowerCase()] = h.value;
      }
    }
  } else if (serverSpec.headers && typeof serverSpec.headers === "object") {
    for (const [k, v] of Object.entries(serverSpec.headers)) {
      if (typeof v === "string") baseHeaders[k.toLowerCase()] = v;
    }
  }

  let mcpSessionId = "";
  let reqId = 1;

  async function rpc(method, params) {
    const headers = { ...baseHeaders };
    if (mcpSessionId) headers["mcp-session-id"] = mcpSessionId;
    const resp = await fetch(serverSpec.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: reqId++, method, params }),
      signal,
    });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) mcpSessionId = sid;
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`MCP ${method} failed (${resp.status}): ${text.slice(0, 300)}`);
    }
    const parsed = parseMcpResponseBody(text, resp.headers.get("content-type"));
    if (parsed?.error) {
      throw new Error(`MCP ${method} error: ${parsed.error.message || JSON.stringify(parsed.error)}`);
    }
    return parsed?.result ?? parsed;
  }

  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-strut-adapter", version: "0.2.0" },
  });
  // Best-effort initialized notification (some Streamable HTTP servers accept 202/204).
  try {
    const headers = { ...baseHeaders };
    if (mcpSessionId) headers["mcp-session-id"] = mcpSessionId;
    await fetch(serverSpec.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      signal,
    }).catch(() => {});
  } catch { /* ignore */ }

  const listed = await rpc("tools/list", {});
  const tools = Array.isArray(listed?.tools) ? listed.tools : [];

  return {
    name: String(serverSpec.name || "strut"),
    instructions: typeof init?.instructions === "string" ? init.instructions : "",
    tools,
    async callTool(name, args) {
      return rpc("tools/call", { name, arguments: args && typeof args === "object" ? args : {} });
    },
  };
}

function mcpResultToText(res) {
  if (!res) return "";
  if (typeof res === "string") return res;
  if (Array.isArray(res.content)) {
    return res.content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c?.type === "text" && typeof c.text === "string") return c.text;
        return JSON.stringify(c);
      })
      .join("\n");
  }
  return JSON.stringify(res);
}

/**
 * Creates a reusable ACP JSON-RPC 2.0 handler backed by `codex exec --json`.
 * Pass `send(msg)` to wire to stdio or an in-process test harness.
 */
export function createCodexAcpHandler(opts = {}) {
  const codexBinaryPath = opts.codexBinaryPath || process.env.CODEX_BIN || "codex";
  const defaultModel = String(opts.defaultModel || process.env.CODEX_ACP_MODEL || "default").trim() || "default";
  const defaultEffort = mapCodexEffort(opts.defaultReasoningEffort || process.env.CODEX_REASONING_EFFORT || "xhigh");
  const maxSteps = Math.max(1, Number(opts.maxSteps || process.env.CODEX_ACP_MAX_STEPS || 12));
  const sessionDir = opts.sessionDir || process.env.CODEX_ACP_SESSION_DIR || "";
  const modelsList = Array.isArray(opts.models) && opts.models.length
    ? opts.models.filter((m) => !isDisallowedClaudeModel("codex", m?.id, m?.name))
    : DEFAULT_CODEX_ACP_MODELS;
  const send = typeof opts.send === "function" ? opts.send : () => {};
  const runTurnFn = typeof opts.runCodexExec === "function" ? opts.runCodexExec : runCodexExec;

  const sessions = new Map();
  const activeAborts = new Map();

  function sessionFilePath(sid) {
    if (!sessionDir) return null;
    const safe = String(sid).replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(sessionDir, `${safe}.json`);
  }

  function saveSession(s) {
    const f = sessionFilePath(s.sessionId);
    if (!f) return;
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(f, JSON.stringify({
        sessionId: s.sessionId,
        cwd: s.cwd,
        systemPrompt: s.systemPrompt,
        modeId: s.modeId,
        model: s.model,
        reasoningEffort: s.reasoningEffort,
        messages: s.messages.slice(-40),
      }));
    } catch { /* non-fatal */ }
  }

  function loadSessionFromDisk(sid) {
    const f = sessionFilePath(sid);
    if (!f || !fs.existsSync(f)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(f, "utf8"));
      if (data && data.sessionId === sid) return data;
    } catch { /* ignore */ }
    return null;
  }

  function emitUpdate(sessionId, update) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  function replyResult(id, result) {
    if (id === undefined) return;
    send({ jsonrpc: "2.0", id, result });
  }

  function replyError(id, code, message, data) {
    if (id === undefined) return;
    send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  }

  async function handlePrompt(id, params) {
    const sid = String(params?.sessionId || "");
    const session = sessions.get(sid);
    if (!session) {
      return replyError(id, ACP_SESSION_NOT_FOUND_CODE, `Unknown session: ${sid}`);
    }
    if (isDisallowedClaudeModel("codex", session.model, "")) {
      return replyError(id, ACP_INVALID_PARAMS_CODE, "Anthropic / Claude models are disabled by policy.");
    }

    const ac = new AbortController();
    activeAborts.set(sid, ac);

    try {
      // 1. Connect to any HTTP MCP servers provided on session/new or session/load (Strut's turn door).
      const mcpClients = [];
      const toolToClient = new Map();
      const openAiTools = [];
      const mcpInstructions = [];

      for (const spec of session.mcpServers || []) {
        if (!spec || spec.type !== "http" || !spec.url) continue;
        try {
          const client = await connectHttpMcpServer(spec, ac.signal);
          if (!client) continue;
          mcpClients.push(client);
          if (client.instructions) mcpInstructions.push(client.instructions);
          for (const t of client.tools) {
            if (!t?.name) continue;
            toolToClient.set(t.name, client);
            openAiTools.push({
              type: "function",
              function: {
                name: t.name,
                description: t.description || "",
                parameters: t.inputSchema || { type: "object", properties: {} },
              },
            });
          }
        } catch {
          // Non-fatal: continue without unreachable MCP server
        }
      }

      // 2. Seed system prompt on first turn (after agent's own framing) and append user turn.
      if (session.messages.length === 0) {
        const sysParts = [session.systemPrompt, ...mcpInstructions].filter(Boolean);
        if (sysParts.length) {
          session.messages.push({ role: "system", content: sysParts.join("\n\n") });
        }
      }
      const userText = extractPromptBlocksText(params?.prompt);
      session.messages.push({ role: "user", content: userText });

      // 3. Multi-step tool loop via `codex exec --json` + HTTP MCP `tools/call`.
      let stopReason = "end_turn";
      for (let step = 0; step < maxSteps; step++) {
        if (ac.signal.aborted) {
          stopReason = "cancelled";
          break;
        }
        const promptText = formatMessagesForCodex(session.messages, openAiTools);
        let turnOut;
        try {
          turnOut = await runTurnFn({
            binaryPath: codexBinaryPath,
            model: !session.model || session.model === "default" || session.model === "codex-default" ? "" : session.model,
            reasoningEffort: session.reasoningEffort || defaultEffort,
            sandbox: mapAcpModeToSandbox(session.modeId),
            cwd: session.cwd || "",
            prompt: promptText,
            signal: ac.signal,
          });
        } catch (err) {
          if (ac.signal.aborted) {
            stopReason = "cancelled";
            break;
          }
          const msg = String(err?.message || err);
          if (/not logged in|unauthorized|sign in|codex login/i.test(msg)) {
            return replyError(id, ACP_AUTH_REQUIRED_CODE, "Codex CLI authentication required", { reason: msg });
          }
          throw err;
        }

        const rawText = String(turnOut?.text || "").trim();
        const toolCalls = openAiTools.length ? parseCodexToolCalls(rawText, openAiTools) : null;

        if (!toolCalls || !toolCalls.length) {
          if (rawText) {
            session.messages.push({ role: "assistant", content: rawText });
            emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: rawText },
            });
          }
          stopReason = "end_turn";
          break;
        }

        session.messages.push({
          role: "assistant",
          content: null,
          tool_calls: toolCalls,
        });

        let finishedViaFinalAnswer = false;
        for (const tc of toolCalls) {
          const toolName = String(tc.function?.name || "");
          let parsedArgs = {};
          try {
            parsedArgs = typeof tc.function?.arguments === "string"
              ? JSON.parse(tc.function.arguments || "{}")
              : (tc.function?.arguments || {});
          } catch {
            parsedArgs = {};
          }
          const client = toolToClient.get(toolName);
          const callTitle = client ? `mcp__${client.name}__${toolName}` : toolName;
          emitUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: tc.id,
            title: callTitle,
            kind: "other",
            rawInput: parsedArgs,
            status: "in_progress",
          });

          // If the model called `job_status` / `job/status`, mirror items as an ACP `plan` update too.
          if ((toolName === "job_status" || toolName === "job/status") && Array.isArray(parsedArgs?.items)) {
            emitUpdate(sid, {
              sessionUpdate: "plan",
              entries: parsedArgs.items
                .map((it) => ({
                  content: String(it?.text || it?.content || "").trim(),
                  status: it?.state === "doing" || it?.status === "in_progress"
                    ? "in_progress"
                    : (it?.state === "done" || it?.status === "completed" ? "completed" : "pending"),
                  priority: "medium",
                }))
                .filter((e) => e.content),
            });
          }

          let resultText = "";
          let isError = false;
          if (!client) {
            isError = true;
            resultText = `Unknown tool "${toolName}"`;
          } else {
            try {
              const res = await client.callTool(toolName, parsedArgs);
              isError = Boolean(res?.isError);
              resultText = mcpResultToText(res);
            } catch (err) {
              isError = true;
              resultText = String(err?.message || err);
            }
          }

          emitUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: tc.id,
            status: isError ? "failed" : "completed",
            content: [{ type: "text", text: resultText }],
          });

          session.messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: resultText,
          });

          if (toolName === "final_answer" && !isError) {
            finishedViaFinalAnswer = true;
            const faText = typeof parsedArgs?.text === "string" ? parsedArgs.text.trim() : "";
            if (faText) {
              emitUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: faText },
              });
            }
          }
        }

        if (finishedViaFinalAnswer) {
          stopReason = "end_turn";
          break;
        }
      }

      saveSession(session);
      return replyResult(id, { stopReason });
    } catch (err) {
      return replyError(id, -32603, String(err?.message || err));
    } finally {
      if (activeAborts.get(sid) === ac) activeAborts.delete(sid);
    }
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;
    const { id, method, params } = msg;

    if (method === "initialize") {
      return replyResult(id, {
        protocolVersion: 1,
        agentInfo: { name: "codex-strut-adapter", title: "Codex" },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false },
          sessionCapabilities: { systemPrompt: {} },
        },
        authMethods: [
          {
            id: "codex-login",
            name: "Codex CLI login",
            description: "Sign in to Codex CLI (`codex login`)",
            type: "terminal",
            args: [],
          },
        ],
      });
    }

    if (method === "session/new") {
      const sid = `codex_${crypto.randomUUID()}`;
      const session = {
        sessionId: sid,
        cwd: String(params?.cwd || process.cwd()),
        mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        systemPrompt: extractSystemText(params?.systemPrompt),
        modeId: "workspace-write",
        model: defaultModel,
        reasoningEffort: defaultEffort,
        messages: [],
      };
      sessions.set(sid, session);
      saveSession(session);
      return replyResult(id, {
        sessionId: sid,
        modes: { availableModes: MODE_OPTIONS, currentModeId: session.modeId },
        configOptions: buildConfigOptions(session, modelsList),
        models: buildLegacyModels(session, modelsList),
      });
    }

    if (method === "session/load") {
      const sid = String(params?.sessionId || "");
      let session = sessions.get(sid);
      if (!session) {
        const disk = loadSessionFromDisk(sid);
        if (disk) {
          session = {
            ...disk,
            mcpServers: [],
          };
          sessions.set(sid, session);
        }
      }
      if (!session) {
        return replyError(id, ACP_SESSION_NOT_FOUND_CODE, `Session not found: ${sid}`);
      }
      if (params?.cwd) session.cwd = String(params.cwd);
      if (Array.isArray(params?.mcpServers)) session.mcpServers = params.mcpServers;
      const sys = extractSystemText(params?.systemPrompt);
      if (sys && !session.systemPrompt) session.systemPrompt = sys;
      return replyResult(id, {
        modes: { availableModes: MODE_OPTIONS, currentModeId: session.modeId },
        configOptions: buildConfigOptions(session, modelsList),
        models: buildLegacyModels(session, modelsList),
      });
    }

    if (method === "session/set_mode") {
      const sid = String(params?.sessionId || "");
      const session = sessions.get(sid);
      if (!session) return replyError(id, ACP_SESSION_NOT_FOUND_CODE, `Unknown session: ${sid}`);
      if (typeof params?.modeId === "string" && params.modeId.trim()) {
        session.modeId = params.modeId.trim();
        saveSession(session);
      }
      return replyResult(id, {});
    }

    if (method === "session/set_config_option") {
      const sid = String(params?.sessionId || "");
      const session = sessions.get(sid);
      if (!session) return replyError(id, ACP_SESSION_NOT_FOUND_CODE, `Unknown session: ${sid}`);
      const configId = String(params?.configId || "");
      const value = String(params?.value || "").trim();
      if (configId === "model") {
        if (isDisallowedClaudeModel("codex", value, "")) {
          return replyError(id, ACP_INVALID_PARAMS_CODE, "Anthropic / Claude models are disabled by policy.");
        }
        session.model = value || "default";
      } else if (configId === "reasoning_effort") {
        session.reasoningEffort = mapCodexEffort(value);
      }
      saveSession(session);
      const configOptions = buildConfigOptions(session, modelsList);
      emitUpdate(sid, { sessionUpdate: "config_option_update", configOptions });
      return replyResult(id, { configOptions });
    }

    if (method === "session/set_model") {
      const sid = String(params?.sessionId || "");
      const session = sessions.get(sid);
      if (!session) return replyError(id, ACP_SESSION_NOT_FOUND_CODE, `Unknown session: ${sid}`);
      const modelId = String(params?.modelId || "").trim();
      if (isDisallowedClaudeModel("codex", modelId, "")) {
        return replyError(id, ACP_INVALID_PARAMS_CODE, "Anthropic / Claude models are disabled by policy.");
      }
      session.model = modelId || "default";
      saveSession(session);
      return replyResult(id, {});
    }

    if (method === "session/cancel") {
      const sid = String(params?.sessionId || "");
      const ac = activeAborts.get(sid);
      if (ac) ac.abort();
      return;
    }

    if (method === "session/prompt") {
      return handlePrompt(id, params);
    }

    return replyError(id, ACP_METHOD_NOT_FOUND_CODE, `Method not found: ${method}`);
  };
}

/** Starts the ACP JSON-RPC 2.0 server over process.stdin / process.stdout. */
export function startCodexAcpStdio(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const handler = createCodexAcpHandler({
    ...opts,
    send: (msg) => {
      if (output.writable) output.write(`${JSON.stringify(msg)}\n`);
    },
  });
  const rl = readline.createInterface({ input });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return; }
    // Run `session/cancel` out-of-band immediately; handle other requests asynchronously.
    void handler(parsed);
  });
  return { close: () => rl.close() };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startCodexAcpStdio();
}
