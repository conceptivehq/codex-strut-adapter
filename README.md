# codex-strut-adapter

Standalone extraction of Conceptive Desktop's **Codex CLI adapter** for [Strut](https://github.com/stakwork/strut), shared for side-by-side comparison with Strut's native ACP implementation (`src/steps/lib/acp/prompt.ts` + `src/turn-doors.ts`).

> **Model policy:** Strictly non-Claude / non-Anthropic (Codex CLI & OpenAI-compatible non-Claude models only).

---

## Two Transports, One Interface

| Capability | Native Strut ACP (`src/codex-acp-bridge.mjs`) | Codex CLI OpenAI Shim (`src/codex-openai-shim.mjs`) |
|---|---|---|
| **How it runs** | `input.agent: "codex"` → Strut `acp/prompt` spawns `@agentclientprotocol/codex-acp` over stdio JSON-RPC 2.0 | Loopback HTTP `/v1/chat/completions` server invoking `codex exec --json --ephemeral --sandbox read-only` |
| **Strut tools** | Served natively via Strut's per-turn HTTP MCP door (`POST /mcp/turns/<id>` with scoped `turnToken`) | Injected as compact JSON schemas in prompt; JSON `{"tool_calls":[...]}` parsed into OpenAI `tool_calls` (stream + JSON) |
| **Plan checklist** | Native ACP `plan` updates → `planUpdate()` → `jobCallback` (`job.update`, `kind: "status"`) | Explicit `job/status` tool calls → same `job.update` shape |
| **Session memory** | ACP `session/new` & `session/load` persisted under `<dataDir>/acp/sessions/` | Strut `SessionStore` appends turns via OpenAI chat history |
| **Toolset filtering** | `applyToolFilter(baseTools, { allow, deny })` applied to `params.tools` | Same `params.tools` filter |
| **When used** | Default whenever `codex-acp` or `npx` is on `PATH` | Automatic zero-dependency fallback on desktop Macs without `npx` |

---

## Key Integration Details for Embedded Hosts

When embedding `createStrut()` behind a custom loopback HTTP server (rather than calling `strut.listen()`), two small details make native ACP + Strut MCP turn doors work cleanly:

1. **Pre-bind the loopback port before `createStrut()`** and pass `publicUrl: "http://127.0.0.1:<port>"`, `localAgents: true`, `solo: true` so `createTurnDoors` has a reachable base URL.
2. **Forward `/mcp/turns/*` to `strut.app.fetch` BEFORE your host's `API_KEY` check**, because each turn door authenticates with its own short-lived `turnToken` bearer header.
3. **Pass both `callback` and `jobCallback`** on `/workflows/orchestrator/run` and `/workflows/job/run` so live ACP `plan` updates (`event: "job.update"`, `kind: "status"`) reach your host UI immediately.

---

## Quick Start & Tests

```bash
node --test test/*.test.mjs
```

Zero external npm dependencies (Node >= 22.13).
