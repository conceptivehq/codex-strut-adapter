import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import {
  ACP_AUTH_REQUIRED_CODE,
  BUNDLED_CODEX_ACP_STDIO,
  applyToolFilter,
  buildStrutAcpLaunch,
  createCodexOpenAiServer,
  detectLocalCodexAcp,
  mapAcpModeToSandbox,
  mapCodexEffort,
  normalizeJobPlanCallback,
  parseAcpSignInError,
} from "../src/index.mjs";

test("mapCodexEffort maps defaults to xhigh and honors valid levels", () => {
  assert.equal(mapCodexEffort("default"), "xhigh");
  assert.equal(mapCodexEffort("medium"), "medium");
  assert.equal(mapCodexEffort("invalid"), "xhigh");
});

test("detectLocalCodexAcp prefers canonical preset 'codex' over raw 'codex-acp' when npx is present", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-detect-test-"));
  try {
    const dirBoth = path.join(tmp, "both");
    const dirBinOnly = path.join(tmp, "binonly");
    const dirCodexOnly = path.join(tmp, "codexonly");
    fs.mkdirSync(dirBoth);
    fs.mkdirSync(dirBinOnly);
    fs.mkdirSync(dirCodexOnly);
    for (const f of [path.join(dirBoth, "npx"), path.join(dirBoth, "codex-acp"), path.join(dirBinOnly, "codex-acp"), path.join(dirCodexOnly, "codex")]) {
      fs.writeFileSync(f, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }

    const withNpx = detectLocalCodexAcp({ envPath: dirBoth });
    assert.equal(withNpx.available, true);
    assert.equal(withNpx.agent, "codex");
    assert.equal(withNpx.isPreset, true);
    assert.equal(withNpx.mode, "acp-preset-npx");

    const binOnly = detectLocalCodexAcp({ envPath: dirBinOnly });
    assert.equal(binOnly.available, true);
    assert.equal(binOnly.agent, "codex-acp");
    assert.equal(binOnly.isPreset, false);

    const fakeBundledLauncher = path.join(tmp, "codex-acp-launcher.mjs");
    fs.writeFileSync(fakeBundledLauncher, "// launcher\n");
    const bundledOfficial = detectLocalCodexAcp({
      envPath: dirCodexOnly,
      bundledCodexAcpLauncherPath: fakeBundledLauncher,
    });
    assert.equal(bundledOfficial.available, true);
    assert.equal(bundledOfficial.mode, "acp-bundled-official");
    assert.ok(bundledOfficial.agent.includes("codex-acp-launcher.mjs"));

    const stdioFallback = detectLocalCodexAcp({ envPath: dirCodexOnly });
    assert.equal(stdioFallback.available, true);
    assert.equal(stdioFallback.mode, "acp-stdio-fallback");
    assert.ok(stdioFallback.agent.includes("codex-acp-stdio.mjs"));

    assert.equal(mapAcpModeToSandbox("read-only"), "read-only");
    assert.equal(mapAcpModeToSandbox("workspace-write"), "workspace-write");
    assert.equal(mapAcpModeToSandbox("agent-full-access"), "danger-full-access");

    const none = detectLocalCodexAcp({ envPath: tmp });
    assert.equal(none.available, false);
    assert.equal(none.mode, "openai-shim-fallback");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("applyToolFilter respects deny/allow globs while preserving required tools", () => {
  const base = ["browser/*", "desktop/*", "meta/publish-workflow", "job/status", "conceptive/install-package"];
  const filtered = applyToolFilter(base, { deny: ["desktop/*", "conceptive/install-package"] }, ["job/status"]);
  assert.deepEqual(filtered, ["browser/*", "meta/publish-workflow", "job/status"]);
});

test("buildStrutAcpLaunch forwards mode/cwd on ACP, reasoning on non-ACP, and blocks Claude", () => {
  const launched = buildStrutAcpLaunch({
    prompt: "Build a Gmail workflow",
    session: "orch_1",
    model: "gpt-5.4",
    mode: "auto",
    cwd: "/tmp/work",
    reasoning: "high",
    callbackUrl: "http://127.0.0.1:9999/cb",
    baseTools: ["browser/*", "desktop/*", "job/status"],
    toolFilter: { deny: ["desktop/*"] },
    acpDetection: { available: true, agent: "codex", mode: "acp-preset-npx", isPreset: true },
  });
  assert.equal(launched.transport, "acp");
  assert.equal(launched.body.input.agent, "codex");
  assert.equal(launched.body.input.model, "gpt-5.4");
  assert.equal(launched.body.input.mode, "auto");
  assert.equal(launched.body.input.cwd, "/tmp/work");
  assert.equal(launched.body.params.reasoning, undefined);
  assert.equal(launched.body.jobCallback.url, "http://127.0.0.1:9999/cb");
  assert.deepEqual(launched.body.params.tools, ["browser/*", "job/status"]);

  const nonAcp = buildStrutAcpLaunch({
    prompt: "Build a Gmail workflow",
    reasoning: "high",
    useAcp: false,
  });
  assert.equal(nonAcp.transport, "openai-shim");
  assert.equal(nonAcp.body.input.agent, undefined);
  assert.equal(nonAcp.body.params.reasoning, "high");

  assert.throws(() => buildStrutAcpLaunch({ prompt: "hi", model: "claude-sonnet-4" }), /disabled by policy/i);
});

test("parseAcpSignInError parses Strut SignInRequired messages cleanly", () => {
  const parsed = parseAcpSignInError("Error: sign_in: Codex is not signed in. Run `codex login` in a terminal, then try again.");
  assert.ok(parsed);
  assert.equal(parsed.isSignInRequired, true);
  assert.equal(parsed.code, "acp_sign_in_required");
  assert.equal(parsed.title, "Codex");
  assert.equal(parsed.command, "codex login");
  assert.equal(parseAcpSignInError("network timeout"), null);
});

test("normalizeJobPlanCallback parses ACP plan status updates cleanly", () => {
  const norm = normalizeJobPlanCallback({
    event: "job.update",
    job: "job_42",
    runId: "run_9",
    kind: "status",
    title: "Testing workflow in visible Chrome",
    detail: {
      items: [
        { text: "Inspect live DOM", state: "done" },
        { text: "Testing workflow in visible Chrome", state: "doing" },
        { text: "Verify claims", state: "todo" },
      ],
    },
  });
  assert.equal(norm.jobId, "job_42");
  assert.equal(norm.items.length, 3);
  assert.equal(norm.items[1].state, "doing");
});

test("createCodexOpenAiServer executes fake codex CLI and returns OpenAI tool_calls + SSE", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-adapter-test-"));
  const fakeCodex = path.join(tmp, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Planning tool call" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ tool_calls: [{ name: "meta_list_workflows", arguments: {} }] }) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 8 } }));
`,
    { mode: 0o755 },
  );

  const reasoningSeen = [];
  const srv = await createCodexOpenAiServer({
    codexBinaryPath: fakeCodex,
    onReasoning: (txt) => reasoningSeen.push(txt),
  });
  try {
    const resp = await fetch(`${srv.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "codex-default",
        stream: false,
        messages: [{ role: "user", content: "List workflows" }],
        tools: [{ type: "function", function: { name: "meta_list_workflows", description: "List workflows", parameters: { type: "object", properties: {} } } }],
      }),
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.choices[0].finish_reason, "tool_calls");
    assert.equal(data.choices[0].message.tool_calls[0].function.name, "meta_list_workflows");
    assert.deepEqual(reasoningSeen, ["Planning tool call"]);

    const sseResp = await fetch(`${srv.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "codex-default",
        stream: true,
        messages: [{ role: "user", content: "List workflows" }],
        tools: [{ type: "function", function: { name: "meta_list_workflows", description: "List workflows", parameters: { type: "object", properties: {} } } }],
      }),
    });
    assert.equal(sseResp.status, 200);
    const sseText = await sseResp.text();
    assert.match(sseText, /meta_list_workflows/);
    assert.match(sseText, /\[DONE\]/);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("codex-acp-stdio.mjs speaks Strut ACP JSON-RPC 2.0, calls HTTP MCP turn door, emits plan updates, reloads sessions, and enforces auth & non-Claude policy", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acp-stdio-test-"));
  const fakeCodex = path.join(tmp, "codex");
  const sessionDir = path.join(tmp, "sessions");
  const seenInvocationsPath = path.join(tmp, "invocations.jsonl");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const sIdx = args.indexOf("--sandbox");
fs.appendFileSync(${JSON.stringify(seenInvocationsPath)}, JSON.stringify({ sandbox: sIdx >= 0 ? args[sIdx + 1] : null, cwd: process.cwd() }) + "\\n");
const prompt = args[args.length - 1] || "";
if (prompt.includes("TRIGGER_AUTH_FAIL")) {
  console.error("Error: not logged in. Run codex login.");
  process.exit(1);
}
if (prompt.includes("[tool_result") && prompt.includes("workflow-alpha")) {
  console.log(JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: JSON.stringify({
        tool_calls: [{ name: "final_answer", arguments: { text: "Found workflow-alpha via MCP door.", artifacts: [] } }],
      }),
    },
  }));
} else {
  console.log(JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: JSON.stringify({
        tool_calls: [
          { name: "job_status", arguments: { title: "Inspecting", items: [{ text: "List workflows", state: "doing" }] } },
          { name: "meta_list_workflows", arguments: {} },
        ],
      }),
    },
  }));
}
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 10 } }));
`,
    { mode: 0o755 },
  );

  // Spin up a loopback Streamable HTTP MCP turn door matching Strut's `/mcp/turns/<id>`
  const mcpCalls = [];
  const turnToken = "turn-secret-123";
  const mcpServer = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${turnToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "mcp-s1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "Use Strut tools." },
      }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            { name: "job_status", description: "Update checklist", inputSchema: { type: "object", properties: { title: { type: "string" }, items: { type: "array" } } } },
            { name: "meta_list_workflows", description: "List workflows", inputSchema: { type: "object", properties: {} } },
            { name: "final_answer", description: "Return final answer", inputSchema: { type: "object", properties: { text: { type: "string" }, artifacts: { type: "array" } } } },
          ],
        },
      }));
      return;
    }
    if (body.method === "tools/call") {
      mcpCalls.push(body.params);
      const text = body.params.name === "meta_list_workflows"
        ? JSON.stringify({ workflows: ["workflow-alpha"] })
        : JSON.stringify({ ok: true });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  const mcpPort = mcpServer.address().port;

  const child = spawn(process.execPath, [BUNDLED_CODEX_ACP_STDIO], {
    env: { ...process.env, CODEX_BIN: fakeCodex, CODEX_ACP_SESSION_DIR: sessionDir },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const updates = [];
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "session/update") {
      updates.push(msg.params.update);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(msg.error);
      else p.resolve(msg.result);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

  try {
    const init = await rpc("initialize", { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } } });
    assert.equal(init.agentCapabilities.mcpCapabilities.http, true);
    assert.equal(init.agentCapabilities.loadSession, true);

    const created = await rpc("session/new", {
      cwd: tmp,
      mcpServers: [{ type: "http", name: "strut", url: `http://127.0.0.1:${mcpPort}/mcp/turns/t1`, headers: [{ name: "authorization", value: `Bearer ${turnToken}` }] }],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "Be concise." }] },
    });
    assert.ok(created.sessionId);
    assert.ok(created.configOptions.some((o) => o.category === "model"));
    assert.ok(created.configOptions.some((o) => o.id === "reasoning_effort"));

    // Model policy blocks Claude on set_config_option & set_model
    await assert.rejects(
      rpc("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "claude-sonnet-4" }),
      (e) => e.code === -32602,
    );
    const updatedCfg = await rpc("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "gpt-5.4" });
    assert.equal(updatedCfg.configOptions.find((o) => o.id === "model").currentValue, "gpt-5.4");

    // Prompt exercises HTTP MCP tools + plan update + final_answer (in workspace-write mode by default, then agent-full-access)
    await rpc("session/set_mode", { sessionId: created.sessionId, modeId: "agent-full-access" });
    const res = await rpc("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "List workflows and summarize." }],
    });
    assert.equal(res.stopReason, "end_turn");
    assert.ok(mcpCalls.some((c) => c.name === "meta_list_workflows"));
    assert.ok(mcpCalls.some((c) => c.name === "final_answer" && /workflow-alpha/.test(c.arguments.text)));
    assert.ok(updates.some((u) => u.sessionUpdate === "plan" && u.entries[0].content === "List workflows"));
    assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && /workflow-alpha/.test(u.content.text)));
    const invs = fs.readFileSync(seenInvocationsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(invs.length >= 2);
    assert.equal(invs[0].sandbox, "danger-full-access");
    assert.equal(fs.realpathSync(invs[0].cwd), fs.realpathSync(tmp));

    // session/load reloads persisted session cleanly
    const loaded = await rpc("session/load", { sessionId: created.sessionId, cwd: tmp, mcpServers: [] });
    assert.equal(loaded.models.currentModelId, "gpt-5.4");

    // Unauthenticated codex CLI maps cleanly to ACP -32000 (AUTH_REQUIRED)
    await assert.rejects(
      rpc("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "TRIGGER_AUTH_FAIL" }] }),
      (e) => e.code === ACP_AUTH_REQUIRED_CODE,
    );
  } finally {
    rl.close();
    child.stdin.end();
    child.kill("SIGTERM");
    mcpServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
