# codex-strut-adapter

Standalone extraction of Conceptive Desktop's **Codex CLI adapter** for [Strut](https://github.com/stakwork/strut), aligned 1:1 with Strut's native ACP contract (`src/steps/lib/acp/prompt.ts`, `agents.ts`, `models.ts`, `_sign-in.ts`, and `src/turn-doors.ts`).

> **Model policy:** Strictly non-Claude / non-Anthropic (Codex CLI & OpenAI-compatible non-Claude models only).

---

## Three Transports, One Contract

| Capability | Native Strut ACP (`src/codex-acp-bridge.mjs`) | Zero-Dep ACP Stdio (`src/codex-acp-stdio.mjs`) | OpenAI HTTP Shim (`src/codex-openai-shim.mjs`) |
|---|---|---|---|
| **How it runs** | `input.agent: "codex"` → Strut `acp/prompt` spawns `@agentclientprotocol/codex-acp@2.2.2` | `input.agent: "node codex-acp-stdio.mjs"` → JSON-RPC 2.0 stdio ACP server wrapping `codex exec --json` | Loopback HTTP `/v1/chat/completions` server invoking `codex exec --json --ephemeral --sandbox read-only` |
| **Strut tools** | Native per-turn HTTP MCP door (`POST /mcp/turns/<id>` with scoped `turnToken`) | Native per-turn HTTP MCP door (`initialize` + `tools/list` + `tools/call` on `/mcp/turns/<id>`) | Prompt-injected compact JSON schemas → OpenAI `tool_calls` (JSON + SSE) |
| **Models & config** | Preset `"codex"` unlocks `acp/models`, `CLI_SIGN_IN["codex"]`, `AGENT_TITLES`, & sandbox pins | `configOptions` (`category: "model"` + `reasoning_effort`) + legacy `session/set_model` | `model` + `reasoning_effort` → `-c model_reasoning_effort=...` |
| **Plan checklist** | Native ACP `plan` updates → `planUpdate()` → `jobCallback` (`job.update`, `kind: "status"`) | Mirrors `job/status` items as native ACP `session/update` (`plan`) | Explicit `job/status` tool calls |
| **Session memory** | ACP `session/new` & `session/load` under `<dataDir>/acp/sessions/` | ACP `session/new` & `session/load` (in-memory + optional `CODEX_ACP_SESSION_DIR`) | Strut `SessionStore` chat history |
| **Auth errors** | ACP `-32000` → `sign_in: Codex is not signed in. Run \`codex login\`...` (`parseAcpSignInError`) | Emits ACP `-32000` (`AUTH_REQUIRED`) when `codex exec` reports unauthenticated | HTTP 400 error message |
| **When used** | Primary when `npx` is on `PATH` (prefers canonical preset `"codex"`) | Zero-dep ACP fallback when `npx` / `codex-acp` is absent but `codex` CLI is installed | Zero-dep OpenAI fallback for `llm` / non-ACP `agent` loop steps |

---

## Key Alignment Notes with Upstream `stakwork/strut`

1. **Login-shell `PATH` (`$SHELL -ilc`) for macOS Dock apps**: Dock-launched desktop apps inherit only `/usr/bin:/bin:/usr/sbin:/sbin` and won't see `npx` (Volta/fnm/mise/nvm/Homebrew). Capture the user's login-shell `PATH` before starting Strut so `agent: "codex"` finds `npx`.
2. **Bundling `@agentclientprotocol/codex-acp@2.2.2` without 318 MB bloat**: `@agentclientprotocol/codex-acp`'s `dist/index.js` is a standalone 1.7 MB zero-dependency JS bundle (Apache-2.0) that reads `process.env.CODEX_PATH`. Desktop apps that already bundle Node 24 + manage the `codex` binary can ship that 1.7 MB file + a launcher setting `CODEX_PATH` (`detectLocalCodexAcp({ bundledCodexAcpLauncherPath })`) for full read/write `codex app-server` ACP with zero `npx`.
3. **Always prefer preset `"codex"` over raw `"codex-acp"` when `npx` is available**: upstream `acp/models`, `_sign-in.ts` (`CLI_SIGN_IN["codex"]`), `AGENT_TITLES`, and container sandboxes (`AGENT_PINS.codex`) all key on preset name `"codex"`.
4. **Pre-bind loopback HTTP before `createStrut()`** and pass `publicUrl`, `localAgents: true`, `solo: true`, forwarding `/mcp/turns/*` to `strut.app.fetch` **before** host API-key auth.
5. **`mode`, `cwd`, and `reasoning`**: upstream `job.yaml` passes `mode` (`plan` | `edit` | `auto`) and `cwd` into ACP, whereas `agent.ts` lists `reasoning` in `LOOP_ONLY` (ignored on ACP turns). `codex-acp-stdio.mjs` maps `session/set_mode` (`read-only` / `workspace-write` / `agent-full-access`) to `--sandbox` (`read-only` / `workspace-write` / `danger-full-access`) and passes `cwd` to `codex exec`.
6. **Structured `sign_in:` recovery**: `parseAcpSignInError()` extracts `{ title, command, message }` from Strut's `SignInRequired` error for one-click login recovery UIs.

---

## Quick Start & Tests

```bash
node --test test/*.test.mjs
```

Zero external npm dependencies (Node >= 22.13).
