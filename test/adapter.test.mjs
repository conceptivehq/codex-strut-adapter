import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyToolFilter,
  buildStrutAcpLaunch,
  createCodexOpenAiServer,
  mapCodexEffort,
  normalizeJobPlanCallback,
} from "../src/index.mjs";

test("mapCodexEffort maps defaults to xhigh and honors valid levels", () => {
  assert.equal(mapCodexEffort("default"), "xhigh");
  assert.equal(mapCodexEffort("medium"), "medium");
  assert.equal(mapCodexEffort("invalid"), "xhigh");
});

test("applyToolFilter respects deny/allow globs while preserving required tools", () => {
  const base = ["browser/*", "desktop/*", "meta/publish-workflow", "job/status", "conceptive/install-package"];
  const filtered = applyToolFilter(base, { deny: ["desktop/*", "conceptive/install-package"] }, ["job/status"]);
  assert.deepEqual(filtered, ["browser/*", "meta/publish-workflow", "job/status"]);
});

test("buildStrutAcpLaunch emits ACP launch with jobCallback when ACP is available and blocks Claude", () => {
  const launched = buildStrutAcpLaunch({
    prompt: "Build a Gmail workflow",
    session: "orch_1",
    model: "gpt-5.4",
    callbackUrl: "http://127.0.0.1:9999/cb",
    baseTools: ["browser/*", "desktop/*", "job/status"],
    toolFilter: { deny: ["desktop/*"] },
    acpDetection: { available: true, agent: "codex", mode: "acp-npx" },
  });
  assert.equal(launched.transport, "acp");
  assert.equal(launched.body.input.agent, "codex");
  assert.equal(launched.body.input.model, "gpt-5.4");
  assert.equal(launched.body.jobCallback.url, "http://127.0.0.1:9999/cb");
  assert.deepEqual(launched.body.params.tools, ["browser/*", "job/status"]);

  assert.throws(() => buildStrutAcpLaunch({ prompt: "hi", model: "claude-sonnet-4" }), /disabled by policy/i);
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
const args = process.argv.slice(2);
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

    // Verify streaming SSE mode too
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
