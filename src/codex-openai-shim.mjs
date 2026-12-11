/**
 * Zero-dependency Codex CLI (`codex exec --json`) OpenAI-compatible HTTP/SSE adapter.
 *
 * Extracted from Conceptive Desktop's headless Strut host so it can be inspected,
 * compared against Strut's native ACP adapter (`@agentclientprotocol/codex-acp`),
 * and used as a fallback on desktop Macs without `npx` / `codex-acp` installed.
 */

import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const ALLOWED_EFFORTS = new Set(["default", "low", "medium", "high", "xhigh", "max", "ultra"]);

export function isDisallowedClaudeModel(provider, model, endpoint) {
  const hay = `${provider || ""} ${model || ""} ${endpoint || ""}`.toLowerCase();
  return hay.includes("anthropic") || hay.includes("claude") || /\b(sonnet|opus|haiku)\b/.test(hay);
}

export function normalizeEffort(raw, fallback = "default") {
  const s = String(raw || "").trim().toLowerCase();
  return s && ALLOWED_EFFORTS.has(s) ? s : fallback;
}

export function mapCodexEffort(raw) {
  const e = normalizeEffort(raw, "xhigh");
  return e === "default" ? "xhigh" : e;
}

export function compactSchema(schema) {
  if (!schema || typeof schema !== "object") return undefined;
  const out = {};
  if (schema.type) out.type = schema.type;
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      if (!v || typeof v !== "object") continue;
      const p = {};
      if (v.type) p.type = v.type;
      if (v.enum) p.enum = v.enum;
      if (v.description) p.description = String(v.description).slice(0, 180);
      if (v.properties) p.properties = Object.keys(v.properties);
      out.properties[k] = p;
    }
  }
  return out;
}

export function formatMessagesForCodex(messages, tools) {
  const lines = [];
  const toolList = Array.isArray(tools) ? tools : [];
  const hasFinalAnswer = toolList.some((t) => (t?.function?.name || t?.name) === "final_answer");

  if (toolList.length) {
    lines.push("You are acting as a Strut workflow agent. Ignore any default CLI file-editing habits; use ONLY the tools listed below.");
    lines.push("To invoke one or more tools, respond ONLY with a single valid JSON object (no markdown, no prose before or after):");
    lines.push('{"tool_calls":[{"name":"<tool_name>","arguments":{...}}]}');
    if (hasFinalAnswer) {
      lines.push('IMPORTANT: When your turn is finished, invoke `final_answer` with JSON arguments matching its schema, e.g. {"tool_calls":[{"name":"final_answer","arguments":{"text":"Your concise reply","artifacts":[]}}]}.');
    } else {
      lines.push("Use exact parameter names matching each tool's JSON schema. When your work is finished, respond with concise plain English.");
    }
    lines.push("");
    lines.push("Available tools:");
    for (const t of toolList) {
      const fn = t?.function || t;
      if (!fn?.name) continue;
      lines.push(`- ${fn.name}: ${String(fn.description || "").replace(/\s+/g, " ").slice(0, 600)}`);
      const schema = compactSchema(fn.parameters);
      if (schema) lines.push(`  schema: ${JSON.stringify(schema)}`);
    }
    lines.push("");
  }

  for (const m of messages || []) {
    const role = m.role || "user";
    let content = "";
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      content = m.content.map((p) => {
        if (typeof p === "string") return p;
        if (p?.type === "text" && typeof p.text === "string") return p.text;
        if (p?.type === "file" || p?.type === "image" || p?.type === "image_url") {
          const fname = p.filename || p.mediaType || p.mimeType || "image";
          return `[attached media: ${fname}]`;
        }
        return p?.text || JSON.stringify(p);
      }).join("\n");
    }
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      content += "\n" + JSON.stringify({
        tool_calls: m.tool_calls.map((c) => ({ name: c.function?.name, arguments: c.function?.arguments })),
      });
    }
    if (role === "tool") {
      lines.push(`[tool_result id=${m.tool_call_id || ""}]\n${content.slice(0, 16000)}\n`);
    } else if (content.trim()) {
      lines.push(`[${role}]\n${content.slice(0, 28000)}\n`);
    }
  }
  return lines.join("\n");
}

export function extractFirstJson(text) {
  const trimmed = String(text || "").trim();
  try { return JSON.parse(trimmed); } catch { /* fallback */ }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch { /* fallback */ }
  }
  const s = trimmed.indexOf("{");
  const e = trimmed.lastIndexOf("}");
  if (s >= 0 && e > s) {
    try { return JSON.parse(trimmed.slice(s, e + 1)); } catch { /* fallback */ }
  }
  return null;
}

export function parseCodexToolCalls(text, tools) {
  const parsed = extractFirstJson(text);
  const hasFinalAnswer = Array.isArray(tools) && tools.some((t) => (t?.function?.name || t?.name) === "final_answer");
  if (parsed && Array.isArray(parsed.tool_calls) && parsed.tool_calls.length) {
    const mapped = parsed.tool_calls
      .map((tc, idx) => ({
        id: `call_codex_${Date.now()}_${idx}`,
        type: "function",
        function: {
          name: String(tc.name || tc.tool || ""),
          arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments || tc.args || {}),
        },
      }))
      .filter((tc) => tc.function.name);
    if (mapped.length) return mapped;
  }
  if (parsed && typeof parsed.tool === "string" && parsed.tool.trim()) {
    return [{
      id: `call_codex_${Date.now()}_0`,
      type: "function",
      function: {
        name: parsed.tool.trim(),
        arguments: JSON.stringify(parsed.args || {}),
      },
    }];
  }
  if (hasFinalAnswer && parsed && typeof parsed.text === "string" && Array.isArray(parsed.artifacts)) {
    return [{
      id: `call_codex_${Date.now()}_fa`,
      type: "function",
      function: { name: "final_answer", arguments: JSON.stringify(parsed) },
    }];
  }
  if (hasFinalAnswer && String(text || "").trim()) {
    return [{
      id: `call_codex_${Date.now()}_fa`,
      type: "function",
      function: { name: "final_answer", arguments: JSON.stringify({ text: String(text).trim(), artifacts: [] }) },
    }];
  }
  return null;
}

const ALLOWED_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);

export function mapAcpModeToSandbox(modeId) {
  const m = String(modeId || "").trim().toLowerCase();
  if (m === "agent-full-access" || m === "bypasspermissions" || m === "auto") return "danger-full-access";
  if (m === "workspace-write" || m === "acceptedits" || m === "edit" || m === "default") return "workspace-write";
  return "read-only";
}

export function runCodexExec({
  binaryPath = "codex",
  model = "",
  reasoningEffort = "xhigh",
  sandbox = "read-only",
  cwd = "",
  prompt,
  signal,
  onReasoning,
}) {
  if (isDisallowedClaudeModel("codex", model, "")) {
    return Promise.reject(new Error("Anthropic / Claude models are disabled by policy."));
  }
  return new Promise((resolve, reject) => {
    const codexEffort = mapCodexEffort(reasoningEffort);
    const effectiveSandbox = ALLOWED_SANDBOXES.has(String(sandbox || "").trim())
      ? String(sandbox).trim()
      : "read-only";
    const args = [
      "exec",
      "--ignore-user-config",
      "--ephemeral",
      "--json",
      "--sandbox",
      effectiveSandbox,
      "--skip-git-repo-check",
      "--color",
      "never",
      "-c",
      'approval_policy="never"',
      "-c",
      `model_reasoning_effort="${codexEffort}"`,
      "-c",
      'model_verbosity="medium"',
      "--disable",
      "multi_agent",
    ];
    const cleanModel = String(model || "").trim();
    if (cleanModel && cleanModel !== "codex-default") {
      args.push("--model", cleanModel);
    }
    args.push(prompt);

    const spawnOpts = { stdio: ["ignore", "pipe", "pipe"] };
    if (cwd && typeof cwd === "string" && cwd.trim()) {
      spawnOpts.cwd = cwd.trim();
    }
    const child = spawn(binaryPath, args, spawnOpts);
    let stdoutBuf = "";
    let stderrBuf = "";
    let agentMessage = "";
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let errorMsg = "";

    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      reject(new Error("Codex CLI cancelled"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if ((obj.type === "item.completed" || obj.type === "item.updated") && obj.item?.type === "reasoning" && obj.item.text) {
            if (typeof onReasoning === "function") onReasoning(String(obj.item.text));
          } else if ((obj.type === "item.completed" || obj.type === "item.updated") && obj.item?.type === "agent_message" && obj.item.text) {
            agentMessage = obj.item.text;
          } else if (obj.type === "turn.completed" && obj.usage) {
            usage.prompt_tokens = Number(obj.usage.input_tokens || 0);
            usage.completion_tokens = Number(obj.usage.output_tokens || 0);
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          } else if (obj.type === "error" || obj.type === "turn.failed") {
            errorMsg = obj.message || obj.error?.message || "Codex turn failed";
          }
        } catch {
          if (!agentMessage) agentMessage = line;
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderrBuf += chunk.toString("utf8"); });
    child.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (errorMsg) return reject(new Error(`Codex CLI: ${errorMsg}`));
      if (code !== 0 && !agentMessage.trim()) {
        const snip = stderrBuf.trim().slice(0, 300);
        if (/not logged in|unauthorized|sign in/i.test(snip)) {
          return reject(new Error("Codex CLI is not signed in. Run `codex login`."));
        }
        return reject(new Error(snip || `Codex CLI exited with code ${code}`));
      }
      resolve({ text: agentMessage.trim(), usage });
    });
  });
}

function writeOpenAiSse(res, id, model, { content, toolCalls, usage }) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });
  const created = Math.floor(Date.now() / 1000);
  if (toolCalls && toolCalls.length) {
    res.write(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((tc, index) => ({
            index,
            id: tc.id,
            type: "function",
            function: { name: tc.function.name, arguments: tc.function.arguments },
          })),
        },
        finish_reason: null,
      }],
    })}\n\n`);
    res.write(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage,
    })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: content || "" }, finish_reason: null }],
    })}\n\n`);
    res.write(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    })}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * Starts a loopback OpenAI `/v1/chat/completions` shim backed by local `codex exec --json`.
 * Compatible with Strut's `llmAuth` (`{ apiKey, baseUrl }`) and Vercel AI SDK OpenAI-compatible clients.
 */
export async function createCodexOpenAiServer(opts = {}) {
  const codexBinaryPath = opts.codexBinaryPath || "codex";
  const defaultModel = opts.defaultModel || "";
  const defaultReasoningEffort = opts.defaultReasoningEffort || "xhigh";
  const apiKey = opts.apiKey || crypto.randomBytes(24).toString("hex");
  const onReasoning = opts.onReasoning || null;

  const server = http.createServer(async (req, res) => {
    const auth = String(req.headers.authorization || "");
    if (auth !== `Bearer ${apiKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/v1/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid json" } }));
      return;
    }
    const reqModel = String(body.model || defaultModel || "").replace(/^[^/]+\//, "");
    if (isDisallowedClaudeModel("codex", reqModel, "")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Anthropic / Claude models are disabled by policy." } }));
      return;
    }

    const ac = new AbortController();
    req.on("close", () => ac.abort());
    try {
      const prompt = formatMessagesForCodex(body.messages, body.tools);
      const { text, usage } = await runCodexExec({
        binaryPath: codexBinaryPath,
        model: reqModel === "codex-default" ? "" : reqModel,
        reasoningEffort: body.reasoning_effort || defaultReasoningEffort,
        prompt,
        signal: ac.signal,
        onReasoning,
      });
      const toolCalls = parseCodexToolCalls(text, body.tools);
      const compId = `chatcmpl_codex_${Date.now()}`;
      if (body.stream) {
        writeOpenAiSse(res, compId, String(body.model || "codex-default"), {
          content: toolCalls ? null : text,
          toolCalls,
          usage,
        });
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: compId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: String(body.model || "codex-default"),
          choices: [{
            index: 0,
            message: toolCalls
              ? { role: "assistant", content: null, tool_calls: toolCalls }
              : { role: "assistant", content: text },
            finish_reason: toolCalls ? "tool_calls" : "stop",
          }],
          usage,
        }));
      }
    } catch (err) {
      const msg = String(err?.message || err);
      const isClientErr = /not supported|not logged in|unauthorized|sign in|unknown model|invalid model/i.test(msg);
      res.writeHead(isClientErr ? 400 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: msg } }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    apiKey,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
