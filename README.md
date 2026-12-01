# POM Plugin - Harness

A web terminal in the POM admin UI, the **Harness** menu item and route (`/admin-ui/harness/terminal`), attached to [herdr](https://herdr.dev) with a [pi](https://pi.dev) coding agent inside, already connected to the models the POM node serves. OpenCode runs next to pi in its own tab, wired to the same models.

This repository holds no herdr, pi or agent code. Every build takes the official releases: the herdr binary from its GitHub release (checked against the SHA-256 digest GitHub publishes) and the prebuilt `@earendil-works/pi-coding-agent` package from npm (default dist-tag `latest`). OpenCode is pinned at build time and downloaded on first use when absent (see below).

## How it works

```text
POM admin UI (/admin-ui/harness/terminal)
  └─ plugin screen (ui/) ── xterm.js
        │  WebSocket on the POM's own origin, POM admin session
        ▼
  POM node  /api/ui/plugins/harness/proxy/terminal   (admin-only plugin proxy)
        │  adds x-pom-plugin-token, strips POM credentials
        ▼
  launcher  127.0.0.1:<port>                            (runtime/launcher.mjs)
        │  one pseudo-terminal (node-pty) per browser tab, running the herdr client
        ▼
  herdr server (private session) ── "POM" workspace ── pi / OpenCode / Goose
        │  POM provider (key from $POM_API_KEY)
        ▼
  POM OpenAI-compatible endpoint  (handed over by the POM in host.configure)
        ▲
        └─ remote MCP client (plugin-specific key from `host.configure`)
```

The POM supplies Harness with a separate node-local `/mcp` URL and plugin-tools API key through `host.configure`. This is not the model API key or connection key; the node stores it privately and delivers it only to the Harness host, which passes it to local agents without writing it to their configs.

- `src/` is the `cdylib` the POM loads (`pom_harness_plugin_v1`). It embeds the UI and the runtime archive. Once the POM sends `host.configure` (its `/v1` URL and the node's API key), it unpacks the runtime under the plugin data directory and starts the launcher. It answers `ui.upstream` for the POM proxy and publishes `ui/runtime.json` for the screen, which carries neither the port nor the token. While a new release's runtime unpacks, `ui/runtime.json` says `installing` with its progress, and the screen shows it in POM's own loader; `rpc.retry` is that loader's "Try again".
- `runtime/launcher.mjs`:
  - **Clean installs by data epoch.** `src/supervisor.rs` keeps `DATA_EPOCH` in `data/.data-epoch`. When the stored value differs (or is missing, as in installs from before the marker), the next start wipes `data/`, the private home, downloaded agents, agent choices and herdr state, and the harness sets everything up again from zero. Bump `DATA_EPOCH` only in a release that must start clean; the user's projects live in the POM workspace root, outside `data/`.
  - **Private environment for herdr and agents.** `HOME` is under the plugin data directory, `PATH` starts with the bundled runtime, and nothing is copied from the POM environment except locale variables. An inherited `HERDR_SOCKET_PATH` or `HERDR_SESSION` would otherwise attach to a herdr session the host user runs. `POM_MCP_URL` and `POM_MCP_API_KEY` are added only when POM supplies this plugin's MCP credential in `host.configure`.
  - **Short socket path.** The herdr socket path stays short enough for a Unix socket; long data paths fall back to `$TMPDIR/pom-harness-<hash>/`.
  - **herdr configuration.** Panes use a non-login bash, so the private `PATH` survives, and the first-run tour is skipped. On Windows herdr rebuilds each pane's environment from the registry, so panes start `pom-shell.cmd`, which puts the private `PATH` back and opens PowerShell; the browser terminal runs on the ConPTY bundled with `node-pty`, because the one in Windows drops part of the mouse reports. herdr's pi integration is installed so herdr reports the agent's exact state.
  - **pi configuration.** pi's `models.json` gets a `pom` provider with the node's models, polled from `/v1/models` every 15 s; pi rereads it whenever `/model` opens. The `pom` entry in pi's `auth.json` refers to `$POM_API_KEY`, so an old saved credential cannot override the current node key; other logins are kept. No key is written to disk. Providers the user adds are kept. pi's default model is set only while none is chosen, or when the chosen POM model disappears. The plugin's working folder is trusted in pi once, and a saved "do not trust" is kept.
  - **herdr and the agent.** The launcher starts `herdr server` and creates a "POM" workspace with a pi agent the first time; herdr restores it after restarts, with a fresh shell in each pane, so the launcher starts pi again in its tab (and OpenCode in its own) when no agent runs there. pi runs from `data/pi`, a copy of the bundled one laid out as an npm global prefix, so `pi update` updates it in place; a new release replaces that copy only when it bundles a newer pi. The POM `/v1/models` catalog includes `capabilities.vision` from the serving head's projector; the harness writes `input: ["text", "image"]` to pi's private `models.json` only for those models. Missing capability metadata stays text-only, preventing Pi from silently discarding images on a non-vision deployment. pi and every agent tab start in the POM's shared projects workspace (`workspace_root` from `host.configure`, the Storage setting), the same folder the other harness plugins use; only a POM without one falls back to `data/workspace`. `DATA_EPOCH` 3 recreates the herdr workspace of installs that had started in `data/workspace`.
  - **Terminal endpoint.** It serves `/terminal` over WebSocket, only with the POM's token. Text frames are keystrokes, and `{"type":"resize","cols","rows"}` resizes the terminal. Authenticated `GET /agents` reports OpenCode setup progress or a failure.
- **OpenCode** (`runtime/agents.mjs`, `runtime/agent-setup.mjs`):
  - **Installed automatically on first use.** OpenCode is enabled without a prompt. A working host install (including Windows `.exe`, `.cmd` and `.bat` launchers, found on the POM's `PATH` or common installer paths and answering `--version`) is reused; otherwise the pinned release is downloaded into the plugin data directory. The bundled command points to the exact platform package, not the `opencode-ai` installer placeholder (npm install runs with scripts disabled). The terminal shows setup progress until OpenCode has actually drawn its interface, and errors if it cannot start; pi stays available. Existing OpenCode choices are preserved on upgrade; legacy Claude Code and Codex choices, tabs, wrappers and installed agent bundles are retired without wiping private-home settings or the workspace. `pom-agents` in any pane opens the chooser later; turning OpenCode off removes its command but leaves its open tab alone.
  - **Browser verification.** Before pi starts, the plugin installs its `pom-harness-browser-verify` Agent Skill in the private global skill directory. When browser verification is needed, pi or OpenCode runs the pinned `chrome-devtools-axi` package through `npx`; each gets an isolated Chrome session, started only on demand. Inside Linux Docker containers, the private agent environment passes `--no-sandbox --disable-dev-shm-usage` to Chrome: Docker's default profile blocks the sandbox's namespace creation and its `/dev/shm` is 64 MiB. Outside containers Chrome retains its sandbox.
  - **How it reaches the POM.** OpenCode talks to the POM directly through a `pom` provider. No translation proxy is required. When POM supplies the plugin-tools credential, OpenCode also gets a remote `mcp.pom` entry for the node's streamable-HTTP `/mcp` endpoint; the key is interpolated from `POM_MCP_API_KEY`, never stored in its config.
  - **Already configured.** OpenCode's `pom` provider and default model while unset are written, and herdr's integration is installed. Providers and models a user adds stay theirs.
- **Model limits.** The POM publishes each deployment's context (`context_length`) and per-request output ceiling (`max_tokens`) on `/v1/models`. The plugin passes them to both agents, or they compact too late for a small context:
  - pi: `contextWindow` and `maxTokens` per model in `models.json` (pi otherwise assumes 128000 and 16384).
  - OpenCode: `limit.context`, `limit.input` and `limit.output` per model (without them it never compacts).
- `ui/` holds the terminal screen (xterm.js with fit and web-links addons), shown after herdr first renders rather than merely when the socket opens. Its grid reserves 18 px at the top and 5 px at the bottom so the herdr tab row stays clear of the POM chrome and the final rows remain on screen. On Windows/Linux, Ctrl+V pastes through the browser; Ctrl+C copies an xterm selection or interrupts the agent when nothing is selected. Herdr's own selections reach the browser clipboard through OSC 52. If the browser blocks automatic copying, a Copy button appears; Shift+drag selects text in xterm even while herdr captures the mouse. Leaving the screen closes only the herdr client; the agent keeps running, and coming back reattaches.
- **Goose** (`runtime/goose.mjs`), only while the Goose plugin (`pom-plugin-goose`, code `goose`) is installed on this machine:
  - **Follows the Goose plugin.** `host.configure` hands the plugin the POM's loopback `host_api`; the launcher reads `GET /api/plugin-host/plugins` into `data/installed-plugins.json`, and each `plugin.installed`/`plugin.updated`/`plugin.removed` event (`host.event`) touches `data/plugins-changed`, which the launcher watches. Installing the two plugins in either order gives the tab; removing Goose removes the `goose` command and leaves an open tab alone.
  - **Its own pinned copy.** Plugins never share files, so Harness downloads Goose 1.57.0 (the same pin as the Goose plugin, with the SHA-256 digest GitHub publishes per asset, in `runtime/goose.mjs`) into `data/goose/`.
  - **Wired to POM.** Goose runs with `GOOSE_PATH_ROOT=data/goose-root`, whose `config/custom_providers/pom.json` is a `pom` provider for the node's `/v1` with each model's context, rewritten when the models change; the key is `$POM_API_KEY` from the pane environment. When POM supplies the plugin-tools credential, Goose also gets a remote `streamable_http` extension for `/mcp`, with its key resolved from `POM_MCP_API_KEY`. The `goose` wrapper on the panes' PATH sets the root, the provider and the default model.
  - **A "goose" tab** in the POM workspace runs `goose session` (`herdr pane run`; herdr has no Goose agent kind). `goose session --resume` works there. herdr restores the tab with a fresh shell after a restart, so the first pass starts Goose again.
- **MCP tools** (`tools` in `release/manifest.json`, summary "Run and follow coding agents (pi, opencode) in herdr tabs."): any agent connected to the node's `/mcp` can `list_agents`, `start_agent {kind: "pi"|"opencode", task, name?}`, `send_message {agent, text}`, `read_agent {agent, since?}` (`{status, output, cursor}`; pass the last `cursor` as `since` for the new lines only), `open_herdr_tab {agent}` and `stop_agent {agent}` (destructive). The list is refreshed from the POM workspace's real herdr tabs, including pi, OpenCode, Goose and agents started later outside these tools. `start_agent` creates its tab through the same `herdr tab create` path used by the terminal's New action; messages to a discovered Goose tab are sent as terminal input.
  - The node calls a tool as the `rpc.tools.call` query; `src/tools.rs` maps each tool to one loopback route of the launcher (`/tools/agents...`, plugin token) and wraps the JSON reply as one MCP text block, `is_error` on an HTTP error. `runtime/agents-api.mjs` holds the registry: every tool call answers within 10 s (the plugin host serves one IPC request at a time, so the node times `rpc.tools.call` out at 10 s; the library waits 9 s and each launcher route's herdr calls give up after 7 s). `start_agent` returns the id at once with status `starting`: the tab (`herdr tab create`), `herdr agent start` and `herdr agent prompt` with the task run in the background, and the status becomes `working`, or `failed` with an `agent.failed` event. A start past its 100 s deadline, or stopped while starting, is cancelled: each later step checks the flag and closes the tab instead of starting the agent, and a stopped start posts only `agent.stopped`. Each agent has its own tab in the POM workspace, its output is the tab pane's recent text (`herdr pane read`), and a 2 s poll of `herdr agent list` turns state changes into plugin events (a settle counts as a finished turn only after herdr reported `working` since the last prompt; a non-zero exit is `agent.failed`) (`POST /api/plugin-host/event`): `agent.finished`, `agent.needs_input`, `agent.failed` with `{agent, name, summary}`. An agent that is gone says who ended it in `closed_by`: `person` when herdr no longer knows its pane (the person closed the tab), `agent` when the pane is still there and the agent's process exited (`agent.finished`, or `agent.failed` for a non-zero exit), and `tool` on the `agent.stopped` event `stop_agent` posts, with no notice.
  - **The agent decides whether the person hears of it.** Each harness agent has two tools of its own: `notify_user {title, body?, level?}` (an `agent.notify` event with `notify`) and `ask_user {question, options}` (1-3 options; an `agent.needs_input` event whose `notify.actions` are `opt_1`..`opt_3`, then the call waits for the option the operator clicks, or `expired`). pi gets them from `~/.pi/agent/extensions/pom-harness-tools.ts` in its private home, OpenCode from the stdio MCP server `data/agent-tools-mcp.mjs` (its plugin-owned `mcp.pom-harness` entry). Both read the launcher's address from `data/agent-tools.json` (mode 600, rewritten on each start). Each agent started through the tools gets its own token, set in its pane's shell before the agent starts (`HARNESS_AGENT_TOKEN`): the pane reads it from a mode-600 plain-text file under `data/agent-env/` and deletes it (`$(cat ...)` on POSIX, `Get-Content -LiteralPath` in PowerShell, which blocks dot-sourced scripts by default; the path is quoted for each shell, `tokenSetup`), the folder is emptied at each launcher start and a cancelled start deletes its file, so the token is never typed on screen, and `read_agent` also redacts `HARNESS_AGENT_TOKEN=...`; the launcher names the caller from that token, never from the request body. The plugin's own pi tab uses the shared token in the endpoint file. Each caller may make 6 `notify_user`/`ask_user` calls a minute (429 beyond), and only the asking agent can collect an answer. This is not an isolation boundary: every pane can still drive herdr and read the other panes. While an `ask_user` notice is open, herdr marking that pane `blocked` posts no second notice. `agent.needs_input` and `agent.failed` always notify; `agent.finished` only when the agent did not call `notify_user` in that turn.
  - The node delivers the operator's answer as the native event `notification.answer {notice_id, action, by}` (`host.event`); the library forwards it to the launcher (`POST /notifications/answer`). `/agent-tools/ask` and `/agent-tools/answer` long-poll for at most 100 s and answer `{status: "waiting", notice_id}`, which the agent-side tool calls again, so no HTTP client timeout cuts a long wait. The notice expires after an hour; a question nobody collects is dropped ten minutes after that.
  - **POM plugin tools.** POM passes a dedicated, plugin-tools API key in this plugin's `host.configure.mcp` context; the node's model key remains inference-only. pi receives `pom_plugins`, `pom_plugin_tools` and `pom_call`; when a prompt mentions `@plugin-code`, pi adds that plugin's tool names and descriptions to the prompt. OpenCode and Goose receive direct remote MCP entries. With no MCP context from the node, all three skip this connection.
- `scripts/fetch-runtime.sh` builds the runtime archive: a portable Node.js with npm, the herdr binary, `pi`, `node-pty`, `ws` and the YAML parser used for Goose's config from npm installed on the target platform, `goose.mjs`, and `agents.json`, which pins the OpenCode and chrome-devtools-axi npm versions (`--opencode-version` for OpenCode).

It requires a POM with the plugin proxy and the `host.configure.mcp` field for this plugin (see the POM repository's `docs/subsystems/plugins-ui.md`).

## Build and verify

Requirements: Rust stable, Node.js 22.19+ or 24, npm, curl, jq.

```sh
cargo test && cargo fmt --check && cargo clippy --all-targets -- -D warnings
node --experimental-strip-types --test tests/unit/*.test.mjs # Node 22; Node 24 can omit the flag
scripts/package.sh --platform macos-aarch64 --version 0.1.0 [--pi-version latest|<version>] [--herdr-version latest|v0.9.1]
```

Build on the target platform: the npm install resolves native dependencies (`node-pty`, image tooling) for the machine it runs on. The packaged library is about 76 MB, and the unpacked runtime about 260 MB. On first start, pi downloads `fd` and `ripgrep` into its private agent directory, and OpenCode is downloaded if it is not available on the host, so the node needs internet access once.

## Shared workspace and plugin documentation

The POM owns the shared project folder and may pass its path as the top-level `workspace_root` field in `host.configure`. Harness starts its agents in that folder and lists only immediate, non-hidden child directories through the authenticated plugin proxy at `GET /projects`; unavailable and empty roots produce explicit states. It does not choose or prompt for a workspace. The manifest registers an optional PNG menu image (`ui/icon.png`) while retaining the existing named menu icon as its fallback, and registers shipped Markdown guides under `documentation`.

See [docs/README.md](docs/README.md) for the shipped guides.

## Releases

`.github/workflows/publish-release.yml` is the manual release flow from `pom-plugin-base`, plus `pi_version` and `herdr_version` inputs. Each selected platform installs those official releases, builds, and publishes to GitHub and optionally to the license server. `ci.yml` runs the checks on every push and pull request.

## End-to-end test

`tests/e2e/pom-stub.mjs` serves a real POM admin UI build and mirrors the node's plugin contract (UI assets, `host.configure`, the `/api/ui/plugins/:code/proxy/*` route). It uses the real `pom-plugin-host` loading the packaged library. `tests/e2e/mock-pom-llm.mjs` stands in for the POM model endpoint and, with `MOCK_LLM_API_KEY`, rejects requests without that key. `MOCK_LLM_MODELS` takes `id` or `id:context` entries and publishes the node's limit fields; `POST /__mock/models` changes the list and `GET /__mock/requests` shows what each client sent (user agent, `max_tokens`).

```sh
MOCK_LLM_PORT=18431 MOCK_LLM_API_KEY=sk-e2e MOCK_LLM_MODELS=pom-model:32768 node tests/e2e/mock-pom-llm.mjs &
env -i HOME=$HOME PATH=/usr/bin:/bin \
  POM_FRONTEND_DIST=<pom>/apps/frontend/dist POM_PLUGIN_HOST=<pom>/target/release/pom-plugin-host \
  POM_PLUGIN_LIBRARY=$PWD/dist-release/pom-plugin-harness-macos-aarch64.dylib POM_STUB_PORT=18481 \
  POM_STUB_LLM_BASE_URL=http://127.0.0.1:18431/v1 POM_STUB_API_KEY=sk-e2e node tests/e2e/pom-stub.mjs
# open http://127.0.0.1:18481/admin-ui/harness/terminal
```

## Known limitations

- **pi and anything it runs have the POM user's permissions** on the node. Access goes through the POM's admin-only proxy, but there is no sandbox beyond that user account.
- **pi loads context files from parent folders** of its working folder (`AGENTS.md`, `CLAUDE.md`). With the plugin data under a user's home directory, that user's own files are included.
- **Small contexts compact early or constantly.** The agents keep a fixed reserve for the reply and the summary (pi 16384 tokens, OpenCode 20000), so a deployment of a few tens of thousands of tokens leaves them little room.
- **Agents taken from the machine run with the plugin's private home**, so they do not see the user's own logins, settings or history.
- **A real Windows ConPTY and OpenCode are exercised in CI** (`tests/e2e/windows-terminal.mjs`): it starts the official runtime, waits for OpenCode's rendered agent tab, sends an Enter-terminated PowerShell command through the terminal WebSocket, and checks an OpenCode prompt reaches the model with the current credential. Browser clipboard shortcuts have unit and isolated Chrome tests; native Windows browser interaction still needs manual verification.
