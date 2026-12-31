// Supervisor of herdr and a pi coding agent inside the POM plugin.
//
// The plugin library starts this script with the Node runtime shipped next to
// it, passing the model endpoint and API key the POM handed over
// (`HARNESS_POM_LLM_BASE_URL`, `HARNESS_POM_LLM_API_KEY`). It:
//
// - runs every herdr and pi process with a private, explicit environment:
//   `HOME` under the plugin data directory and no inherited `HERDR_*`
//   variables, so it never talks to a herdr session the host user runs;
// - keeps pi's `models.json` pointed at the POM (the list follows the node's
//   `/v1/models`) and sets pi's default model only while nobody chose one;
// - starts the official `herdr server` and makes sure a "POM" workspace with
//   a pi agent exists;
// - serves a loopback terminal endpoint that only the POM node reaches (it
//   mounts it at `/api/ui/plugins/<code>/proxy` and adds `x-pom-plugin-token`):
//   each WebSocket gets its own pseudo-terminal running the herdr client.
//
// Protocol with the plugin library: exactly one JSON line on stdout once
// ready (`{"status":"ready","port":N,"token":"..."}`) or failed
// (`{"status":"error","error":"..."}`). Logs go to stderr. The process exits
// when stdin closes, so it never outlives the plugin host.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AGENTS,
  configureAgents,
  detectHostAgents,
  hasCurrentAgentsChoice,
  installAgents,
  normalizeChoice,
  parsePomModels,
  preferredModel,
} from "./agents.mjs";
import { createAgentRegistry, discoverAgentTabs, mcpServerSource, tokenSetup, piExtensionSource, routeAgents, withHarnessMcp } from "./agents-api.mjs";
import { createCommandRunner, routeCommands } from "./commands.mjs";
import { insideSessions, readTranscript } from "./transcript.mjs";
import { GOOSE_TAB, configureGoose, ensureGoose, gooseEnabled, installedPlugins, removeGooseCommand } from "./goose.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "app", "package.json"));
const env = process.env;
const isWindows = process.platform === "win32";
const dataDir = env.HARNESS_POM_DATA_DIR || join(here, "data");
const home = join(dataDir, "home");
const binDir = join(dataDir, "bin");
const llmBaseUrl = (env.HARNESS_POM_LLM_BASE_URL || "").replace(/\/+$/, "");
const llmApiKey = env.HARNESS_POM_LLM_API_KEY || "";
const pomMcpUrl = (env.HARNESS_POM_MCP_URL || "").replace(/\/+$/, "");
const pomMcpApiKey = env.HARNESS_POM_MCP_API_KEY || "";
const pomMcpEnabled = Boolean(pomMcpUrl && pomMcpApiKey);
const workspaceRoot = env.HARNESS_POM_WORKSPACE_ROOT || "";
/**
 * Where pi and every agent start: the POM's shared projects workspace (Storage
 * settings, `workspace_root` in host.configure), the same folder every harness
 * plugin works in. Only a POM without one falls back to a plugin-private folder.
 */
const workspace = workspaceRoot || join(dataDir, "workspace");
const herdrBin = join(here, "bin", isWindows ? "herdr.exe" : "herdr");
const nodeBin = process.execPath;
// pi runs from a copy of the bundled one laid out as an npm global prefix, so
// `pi update` can replace it with npm (see `seedPi`).
const PI_PACKAGE = join("@earendil-works", "pi-coding-agent");
const bundledModules = join(here, "app", "node_modules");
const piPrefix = join(dataDir, "pi");
const piModules = isWindows ? join(piPrefix, "node_modules") : join(piPrefix, "lib", "node_modules");
const piToolsDir = join(dataDir, "pi-tools");
const TOKEN_HEADER = "x-pom-plugin-token";
const MODEL_POLL_MS = Number(env.HARNESS_POM_MODEL_POLL_MS || 15_000);
const PROVIDER = "pom";
const token = randomBytes(32).toString("base64url");
/** What the agents' notify_user/ask_user present to `/agent-tools/*`: never the plugin token. */
const agentToken = randomBytes(32).toString("base64url");
const AGENT_TOKEN_HEADER = "x-harness-agent-token";
const ROUTE_HERDR_MS = 7_000;
const AGENT_POLL_MS = Number(env.HARNESS_POM_AGENT_POLL_MS || 2_000);
const agentsManifestPath = join(here, "agents.json");
const npmCli = join(here, "npm", "bin", "npm-cli.js");
let server;
let reported = false;
let stopAgents = () => {};
/** `run_command` and friends: shell commands on this machine, in the workspace by default. */
let commandRunner;

function log(message) {
  process.stderr.write(`harness: ${message}\n`);
}

function report(value) {
  if (reported) return;
  reported = true;
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error) {
  const message = error instanceof Error ? error.message : String(error);
  log(message);
  report({ status: "error", error: message });
  shutdown(1);
}

function shutdown(code = 0) {
  stopAgents();
  commandRunner?.stopAll();
  if (server && server.exitCode === null) server.kill("SIGTERM");
  setTimeout(() => process.exit(code), 300).unref();
}

// --- Private environment ----------------------------------------------------

/**
 * Unix socket paths are limited to about 104 bytes on macOS. Keep herdr's
 * socket under the plugin data directory when it fits, else in a private
 * directory under the system temp dir named after that data directory.
 */
export function socketPath(homeDir, tempDir = tmpdir(), platform = process.platform) {
  if (platform === "win32") return undefined;
  const preferred = path.posix.join(homeDir, "herdr.sock");
  if (Buffer.byteLength(preferred) <= 90) return preferred;
  const id = createHash("sha256").update(homeDir).digest("hex").slice(0, 16);
  return path.posix.join(tempDir, `pom-harness-${id}`, "herdr.sock");
}

/**
 * The only environment herdr, its panes and pi ever see. Nothing is copied
 * from the POM process but the few variables a shell needs, so a `HERDR_*`
 * or provider key of the host never leaks in.
 */
export function privateEnv(options) {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  // TMPDIR too: under the POM sandbox `/tmp` is out of reach and the host
  // points TMPDIR at the plugin's own folder (pi's jiti cache writes there).
  const keep = ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"];
  const result = {};
  for (const name of keep) if (options.base[name] !== undefined) result[name] = options.base[name];
  const systemRoot = options.base.SYSTEMROOT ?? options.base.SystemRoot ?? "C:\\Windows";
  const system = windows
    ? [paths.join(systemRoot, "System32"), systemRoot, paths.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")]
    : ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  // herdr reads %APPDATA%\herdr on Windows and ~/.config/herdr elsewhere.
  const appData = paths.join(options.home, "AppData", "Roaming");
  const configDir = windows ? paths.join(appData, "herdr") : paths.join(options.home, ".config", "herdr");
  Object.assign(result, {
    HOME: options.home,
    USERPROFILE: options.home,
    PATH: [options.binDir, paths.dirname(options.herdrBin), ...system].join(windows ? ";" : ":"),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    HERDR_CONFIG_PATH: paths.join(configDir, "config.toml"),
    PI_CODING_AGENT_DIR: paths.join(options.home, ".pi", "agent"),
    POM_API_KEY: options.apiKey,
  });
  if (options.pomMcpUrl && options.pomMcpApiKey) {
    result.POM_MCP_URL = options.pomMcpUrl;
    result.POM_MCP_API_KEY = options.pomMcpApiKey;
  }
  if (windows) {
    result.APPDATA = appData;
    result.LOCALAPPDATA = paths.join(options.home, "AppData", "Local");
  } else {
    result.SHELL = options.shell;
    // macOS bash otherwise greets every new pane with its zsh migration notice.
    result.BASH_SILENCE_DEPRECATION_WARNING = "1";
  }
  if (options.socket) result.HERDR_SOCKET_PATH = options.socket;
  // Chrome cannot create its sandbox namespaces in Docker's default security
  // profile. Keep this confined to Linux containers: on a host Chrome should
  // retain its sandbox. /dev/shm is only 64 MiB in the default Docker setup.
  if (platform === "linux" && (options.container ?? existsSync("/.dockerenv"))) {
    result.CHROME_DEVTOOLS_AXI_CHROME_ARGS = "--no-sandbox --disable-dev-shm-usage";
  }
  return result;
}

function pickShell() {
  if (isWindows) return join(binDir, "pom-shell.cmd");
  return ["/bin/bash", "/usr/bin/bash", "/bin/sh"].find((candidate) => existsSync(candidate)) ?? "/bin/sh";
}

/** `pi` on the panes' PATH always runs the bundled release on the bundled Node. */
/** Whether the bundled pi must replace the one under the pi prefix: none yet, or an older one. */
export function shouldSeedPi(installed, bundled) {
  return !installed || compareVersions(bundled, installed) > 0;
}

/** Numeric dotted version order; a pre-release sorts before its release. */
export function compareVersions(left, right) {
  const parse = (version) => {
    const [core, pre] = String(version).split("-", 2);
    return { parts: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.parts.length, b.parts.length); index += 1) {
    const difference = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre < b.pre ? -1 : 1;
}

/**
 * pi only updates itself (`pi update`) when it is installed in a writable npm
 * global prefix. The runtime's copy is replaced with every release, so pi runs
 * from a copy of the bundled `node_modules` under `data/pi`, laid out as one
 * (`lib/node_modules`, or `node_modules` on Windows). The copy is made on the
 * first start and again only when a release bundles a newer pi than the one
 * there, so a pi the user updated is kept.
 */
function seedPi() {
  const installed = readJson(join(piModules, PI_PACKAGE, "package.json"), undefined)?.version;
  const bundled = readJson(join(bundledModules, PI_PACKAGE, "package.json"), undefined)?.version;
  if (!bundled || !shouldSeedPi(installed, bundled)) return;
  rmSync(piModules, { recursive: true, force: true });
  mkdirSync(dirname(piModules), { recursive: true });
  cpSync(bundledModules, piModules, { recursive: true, verbatimSymlinks: true });
  log(`pi ${bundled} copied to ${piPrefix}${installed ? ` (was ${installed})` : ""}`);
}

/** The pi command line: the `bin` of the package under the pi prefix. */
function piCli() {
  const manifest = readJson(join(piModules, PI_PACKAGE, "package.json"), {});
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi ?? "dist/bundle/cli.js";
  return join(piModules, PI_PACKAGE, bin);
}

/**
 * `pi` on the panes' PATH. pi also gets an `npm` (the runtime's) whose global
 * prefix is pi's own, which is what `pi update` runs and asks `npm root -g`.
 */
function writePiWrapper() {
  seedPi();
  mkdirSync(binDir, { recursive: true });
  mkdirSync(piToolsDir, { recursive: true });
  const cli = piCli();
  if (isWindows) {
    writeFileSync(join(piToolsDir, "npm.cmd"), `@set "NPM_CONFIG_PREFIX=${piPrefix}"\r\n@set "NPM_CONFIG_UPDATE_NOTIFIER=false"\r\n@"${nodeBin}" "${npmCli}" %*\r\n`);
    writeFileSync(join(binDir, "pi.cmd"), `@set "CHROME_DEVTOOLS_AXI_SESSION=pi"\r\n@set "PATH=${piToolsDir};%PATH%"\r\n@"${nodeBin}" "${cli}" %*\r\n`);
    return;
  }
  const npm = join(piToolsDir, "npm");
  writeFileSync(npm, `#!/bin/sh\nNPM_CONFIG_PREFIX="${piPrefix}" NPM_CONFIG_UPDATE_NOTIFIER=false exec "${nodeBin}" "${npmCli}" "$@"\n`);
  chmodSync(npm, 0o755);
  const path = join(binDir, "pi");
  writeFileSync(path, `#!/bin/sh\nPATH="${piToolsDir}:$PATH" CHROME_DEVTOOLS_AXI_SESSION=pi exec "${nodeBin}" "${cli}" "$@"\n`);
  chmodSync(path, 0o755);
}

/** Install the browser-verification skill in the private homes of all agents. */
function installBrowserSkills() {
  const version = readJson(agentsManifestPath, undefined)?.npm?.["chrome-devtools-axi"];
  if (!version) return;
  const skill = browserSkillForVersion(readFileSync(join(here, "browser-skill.md"), "utf8"), version);
  const targets = [join(home, ".agents", "skills", "pom-harness-browser-verify", "SKILL.md")];
  for (const target of targets) {
    mkdirSync(dirname(target), { recursive: true });
    let current;
    try {
      current = readFileSync(target, "utf8");
    } catch {
      // First install.
    }
    if (current === skill) continue;
    if (current && !current.includes("author: POM Harness")) {
      log(`kept existing skill at ${target}`);
      continue;
    }
    writeFileSync(target, skill);
  }
}

/**
 * The pane shell on Windows. herdr's terminal library rebuilds each pane's
 * environment from the registry, so PATH comes back as the machine's own and
 * `pi`, `pom-agents` and the agents are "not recognized". This wrapper puts the
 * private directories back in front before handing the pane to PowerShell.
 */
export function windowsPaneShell(prefix) {
  return `@echo off\r\nset "PATH=${prefix.join(";")};%PATH%"\r\npowershell.exe -NoLogo\r\n`;
}

function writeWindowsPaneShell(shell, runEnv) {
  if (!isWindows) return;
  const prefix = runEnv.PATH.split(";").slice(0, 2);
  writeFileSync(shell, windowsPaneShell(prefix));
}

/**
 * herdr's own config: its first-run tour is skipped (the plugin already set
 * up the workspace), and a non-login shell keeps the private PATH in panes.
 */
export function herdrConfig(shell) {
  const lines = ["# Written by the POM harness plugin when missing; edit freely.", "onboarding = false", "", "[terminal]"];
  if (shell) lines.push(`default_shell = ${JSON.stringify(shell)}`);
  lines.push('shell_mode = "non_login"', "");
  return lines.join("\n");
}

/**
 * A config written before the plugin chose the shell gets `default_shell`
 * under `[terminal]`; one that already names a shell is left alone.
 */
export function withDefaultShell(config, shell) {
  if (!shell || /^\s*default_shell\s*=/m.test(config)) return undefined;
  const line = `default_shell = ${JSON.stringify(shell)}`;
  if (/^\[terminal\]\s*$/m.test(config)) return config.replace(/^\[terminal\]\s*$/m, (header) => `${header}\n${line}`);
  return `${config.replace(/\n*$/, "\n")}\n[terminal]\n${line}\n`;
}

function writeHerdrConfig(configPath, shell) {
  mkdirSync(dirname(configPath), { recursive: true });
  if (!existsSync(configPath)) {
    writeFileSync(configPath, herdrConfig(shell));
    return;
  }
  const updated = withDefaultShell(readFileSync(configPath, "utf8"), shell);
  if (updated) writeFileSync(configPath, updated);
}

/**
 * Trust the plugin's own working folder in pi once, so the agent starts
 * without the project-trust prompt. A decision already saved for that folder,
 * including "do not trust", is kept.
 */
export function withTrustedFolder(trust, folder) {
  if (trust && Object.hasOwn(trust, folder)) return undefined;
  return { ...(trust ?? {}), [folder]: true };
}

function writePiTrust() {
  const path = join(home, ".pi", "agent", "trust.json");
  mkdirSync(dirname(path), { recursive: true });
  const next = withTrustedFolder(readJson(path, {}), realpathSync(workspace));
  if (next) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}

// --- POM models for pi ------------------------------------------------------

async function listPomModels() {
  const headers = { accept: "application/json", authorization: `Bearer ${llmApiKey}` };
  const response = await fetch(`${llmBaseUrl}/models`, { headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET ${llmBaseUrl}/models returned HTTP ${response.status}`);
  return parsePomModels(await response.json());
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * pi's `models.json` with the POM provider set to the models the node serves
 * (the key comes from `$POM_API_KEY` in pi's environment, never the file).
 * Other providers the user added are kept. pi rereads the file whenever
 * `/model` opens, so a new POM deployment shows up without a restart.
 */
export function withPomProvider(current, baseUrl, models) {
  const providers = { ...(current?.providers ?? {}) };
  if (models.length === 0) delete providers[PROVIDER];
  else {
    providers[PROVIDER] = {
      baseUrl,
      api: "openai-completions",
      apiKey: "$POM_API_KEY",
      // The POM's limits per model; without them pi assumes 128000 and 16384.
      models: models.map(({ id, contextWindow, maxTokens, vision }) => ({
        id,
        input: vision === true ? ["text", "image"] : ["text"],
        ...(contextWindow && { contextWindow }),
        ...(maxTokens && { maxTokens }),
      })),
    };
  }
  return { ...(current ?? {}), providers };
}

/**
 * pi prefers a credential saved in auth.json over models.json's apiKey. Bind
 * only the POM credential to the private environment, so an old saved key
 * cannot outlive a key rotation on the node. Other logins stay untouched.
 */
export function withPomCredential(auth) {
  return { ...auth, [PROVIDER]: { type: "api_key", key: "$POM_API_KEY" } };
}

/**
 * pi's startup model: set it to the first POM model while the user has not
 * chosen one, or when the saved choice is a POM model no longer served. A
 * choice of another provider is never touched. Returns undefined to keep it.
 */
export function withDefaultModel(settings, modelIds) {
  if (modelIds.length === 0) return undefined;
  const unset = !settings?.defaultProvider && !settings?.defaultModel;
  const stale = settings?.defaultProvider === PROVIDER && !modelIds.includes(settings?.defaultModel);
  if (!unset && !stale) return undefined;
  return { ...(settings ?? {}), defaultProvider: PROVIDER, defaultModel: preferredModel(modelIds) };
}

export function writePiCredential(homeDir) {
  const authPath = join(homeDir, ".pi", "agent", "auth.json");
  const text = readFileSafe(authPath);
  let auth;
  try {
    auth = text === undefined ? {} : JSON.parse(text);
  } catch {
    log(`pi auth.json is invalid; keeping it unchanged at ${authPath}`);
    return;
  }
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    log(`pi auth.json is not an object; keeping it unchanged at ${authPath}`);
    return;
  }
  const updated = `${JSON.stringify(withPomCredential(auth), null, 2)}\n`;
  if (text !== updated) writeFileSync(authPath, updated, { mode: 0o600 });
}

function writePiConfig(models) {
  const modelIds = models.map((model) => model.id);
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const modelsPath = join(agentDir, "models.json");
  const text = `${JSON.stringify(withPomProvider(readJson(modelsPath, {}), llmBaseUrl, models), null, 2)}\n`;
  let changed = false;
  if (readFileSafe(modelsPath) !== text) {
    writeFileSync(modelsPath, text);
    changed = true;
  }
  const settingsPath = join(agentDir, "settings.json");
  const settings = withDefaultModel(readJson(settingsPath, {}), modelIds);
  if (settings) {
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    log(`pi default model set to ${PROVIDER}/${settings.defaultModel}`);
  }
  return changed;
}

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function describeModels(models) {
  return models.map(({ id, contextWindow, maxTokens }) => `${id} (context ${contextWindow ?? "?"}, output ${maxTokens ?? "?"})`).join(", ");
}

function followPomModels(initial, onChange) {
  // Limits count as a change too: a deployment publishes them once its capacity is confirmed.
  let known = JSON.stringify(initial);
  const timer = setInterval(async () => {
    let models;
    try {
      models = await listPomModels();
    } catch (error) {
      log(`POM models unavailable: ${error.message}`);
      return;
    }
    const current = JSON.stringify(models);
    if (current === known) return;
    known = current;
    if (writePiConfig(models)) log(`POM models changed: ${describeModels(models)}`);
    onChange(models);
  }, MODEL_POLL_MS);
  timer.unref();
}

// --- herdr ------------------------------------------------------------------

/** `timeoutMs` overrides the default; tool routes pass ROUTE_HERDR_MS. */
function herdr(runEnv, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = timeoutMs ?? (args[0] === "pane" && args[1] === "wait-output" ? 130_000 :
      args[0] === "agent" && args[1] === "start" ? 90_000 : 60_000);
    execFile(herdrBin, args, { env: runEnv, cwd: home, timeout }, (error, stdout, stderr) => {
      if (error) reject(new Error(`herdr ${args.join(" ")}: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

async function herdrJson(runEnv, args, timeoutMs) {
  const reply = JSON.parse(await herdr(runEnv, args, timeoutMs));
  if (reply.error) throw new Error(`herdr ${args.join(" ")}: ${reply.error.message}`);
  return reply.result;
}

function startHerdrServer(runEnv) {
  server = spawn(herdrBin, ["server"], { env: runEnv, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (chunk) => process.stderr.write(chunk));
  server.stderr.on("data", (chunk) => process.stderr.write(chunk));
  server.on("exit", (code, signal) => {
    log(`herdr server exited (code ${code}, signal ${signal})`);
    if (reported) shutdown(code ?? 1);
  });
}

async function waitForServer(runEnv) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const status = await herdr(runEnv, ["status", "server"]);
      if (/status:\s*running/.test(status)) return;
    } catch {
      // not listening yet
    }
    if (server.exitCode !== null) throw new Error("herdr server stopped while starting");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("herdr server did not start");
}

export function browserSkillForVersion(template, version) {
  return template.replaceAll("@AXI_VERSION@", version);
}

/** Whether a workspace whose panes run in `cwd` must be made again in `target`. */
export function workspaceMoved(cwd, target) {
  return Boolean(cwd) && Boolean(target) && resolve(cwd) !== resolve(target);
}

/** The folder the panes of a workspace run in (its first pane's), or null. */
async function workspaceCwd(runEnv, workspaceId) {
  const listed = await herdrJson(runEnv, ["pane", "list"]);
  return (listed.panes ?? []).find((pane) => pane.workspace_id === workspaceId)?.cwd ?? null;
}

/**
 * A "POM" workspace with a pi agent, created once; herdr restores it afterwards.
 * herdr cannot move a workspace, so one restored in another folder than the
 * POM's shared workspace (made before the POM named that folder, or before it
 * changed) is closed and made again where the POM says, and the agent tabs
 * open again in it. The files of the old folder stay where they are.
 */
async function ensurePiWorkspace(runEnv) {
  const listed = await herdrJson(runEnv, ["workspace", "list"]);
  const existing = listed.workspaces ?? [];
  if (existing.length > 0) {
    const pom = existing.find((entry) => entry.label === "POM") ?? existing[0];
    const cwd = await workspaceCwd(runEnv, pom.workspace_id);
    if (!workspaceMoved(cwd, workspace)) {
      await restartPi(runEnv, pom.workspace_id);
      return;
    }
    log(`the POM workspace runs in ${cwd}, not in ${workspace}: making it again there`);
    await herdrJson(runEnv, ["workspace", "close", pom.workspace_id]);
  }
  mkdirSync(workspace, { recursive: true });
  const created = await herdrJson(runEnv, ["workspace", "create", "--cwd", workspace, "--label", "POM", "--focus"]);
  const pane = created.root_pane.pane_id;
  await startAgent(runEnv, "pi", pane);
  log(`started pi in herdr pane ${pane}`);
}

/**
 * herdr restores the POM workspace's tabs and panes, but each restored pane
 * runs a fresh shell: pi, which the plugin started in its tab, does not come
 * back by itself. Start it again in that tab's pane when no agent runs there.
 */
async function restartPi(runEnv, workspaceId) {
  const tabs = (await herdrJson(runEnv, ["tab", "list"])).tabs ?? [];
  const tab = piTab(tabs, workspaceId);
  if (!tab) return;
  const panes = (await herdrJson(runEnv, ["pane", "list"])).panes ?? [];
  const pane = panes.find((item) => item.tab_id === tab.tab_id)?.pane_id;
  if (!pane) return;
  const active = new Set((await herdrJson(runEnv, ["agent", "list"])).agents?.map((agent) => agent.pane_id) ?? []);
  if (active.has(pane)) return;
  await startAgent(runEnv, "pi", pane);
  log(`started pi again in restored herdr pane ${pane}`);
}

/** pi's tab in the POM workspace: the one named "pi", or the first tab before it was named. */
export function piTab(tabs, workspaceId) {
  const own = tabs.filter((tab) => tab.workspace_id === workspaceId);
  return own.find((tab) => tab.label === "pi") ?? own.find((tab) => tab.number === 1) ?? null;
}

/** Whether a pane's visible text ends at an empty PowerShell prompt. */
export function atPowerShellPrompt(text) {
  const last = String(text ?? "").split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? "";
  return /^(\(.+\) )?PS [^>]*>\s*$/.test(last);
}

const PROMPT_WAIT_MS = 30_000;
const AGENT_READY_MS = 60_000;
/** How long an agent stays idle before it counts as ready: herdr's own settle delay. */
const AGENT_SETTLE_MS = 3_000;

/**
 * Starts an agent in a Windows pane by typing its command. herdr's own
 * `agent start` takes a pane there only when its shell has no child process,
 * and the plugin's pane shell always has one: `pom-shell.cmd` (cmd.exe) runs
 * PowerShell to put the private PATH back, so every start was refused as
 * `agent_pane_busy`. The command is typed at an empty prompt; `fresh` says the
 * pane was just created or restored, where a prompt the user customized is
 * taken after the wait. Any other pane may be running something of the user's.
 */
export async function startByTyping({ readPane, run, agentIn, rename, sleep, now = Date.now, kind, pane, name, fresh }) {
  const promptDeadline = now() + PROMPT_WAIT_MS;
  while (!atPowerShellPrompt(await readPane(pane))) {
    if (now() >= promptDeadline) {
      if (fresh) break;
      throw new Error(`the ${kind} tab is busy: close what runs in it, then run pom-agents to try again`);
    }
    await sleep(500);
  }
  await run(pane, kind);
  const readyDeadline = now() + AGENT_READY_MS;
  let idleSince;
  for (;;) {
    const agent = await agentIn(pane);
    if (agent?.agent_status === "blocked") throw new Error(`${kind} is waiting for an answer in its tab`);
    if (agent && ["idle", "done"].includes(agent.agent_status)) {
      idleSince ??= now();
      if (now() - idleSince >= AGENT_SETTLE_MS) break;
    } else {
      idleSince = undefined;
    }
    if (now() >= readyDeadline) throw new Error(`${kind} did not start in its tab within ${AGENT_READY_MS / 1000} s`);
    await sleep(500);
  }
  // The name only labels the agent in herdr; one already taken is no failure.
  await rename(pane, name).catch(() => {});
}

/**
 * `herdr agent start` in a pane. A pane just created or restored may still be
 * starting its shell: wait for herdr to recognize it before handing it the
 * agent command. On Windows a refused pane goes to `startByTyping`.
 */
async function startAgent(runEnv, kind, pane, name = kind, fresh = true) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await herdrJson(runEnv, ["agent", "start", name, "--kind", kind, "--pane", pane, "--timeout", "60000"]);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("agent_pane_busy")) throw error;
      if (isWindows) break;
      if (attempt >= 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  await startByTyping({
    readPane: async (id) => paneText(await herdr(runEnv, ["pane", "read", id, "--source", "visible", "--format", "text"])),
    run: (id, command) => herdr(runEnv, ["pane", "run", id, command]),
    agentIn: async (id) => ((await herdrJson(runEnv, ["agent", "list"])).agents ?? []).find((agent) => agent.pane_id === id),
    rename: (id, label) => herdrJson(runEnv, ["agent", "rename", id, label]),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    kind, pane, name, fresh,
  });
}

// --- Terminal endpoint -------------------------------------------------------

function tokenMatches(candidate) {
  return secretMatches(candidate, token);
}

function secretMatches(candidate, secret) {
  if (typeof candidate !== "string") return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(candidate);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Terminal size from the attach URL, clamped to what a screen can show. */
export function terminalSize(rawUrl) {
  const url = new URL(rawUrl, "http://terminal.invalid");
  const clamp = (value, fallback, max) => {
    const number = Number.parseInt(value ?? "", 10);
    return Number.isFinite(number) && number >= 10 ? Math.min(number, max) : fallback;
  };
  return { cols: clamp(url.searchParams.get("cols"), 120, 500), rows: clamp(url.searchParams.get("rows"), 32, 300) };
}

/**
 * Browser messages: binary or text frames are keystrokes; a text frame that is
 * a JSON object with `type: "resize"` resizes the terminal.
 */
export function parseClientMessage(data, isBinary) {
  if (isBinary) return { type: "input", data: Buffer.from(data).toString("utf8") };
  const text = data.toString();
  if (text.startsWith("{")) {
    try {
      const message = JSON.parse(text);
      if (message?.type === "resize") {
        const cols = Math.trunc(Number(message.cols));
        const rows = Math.trunc(Number(message.rows));
        if (cols >= 10 && rows >= 5 && cols <= 500 && rows <= 300) return { type: "resize", cols, rows };
        return { type: "ignore" };
      }
    } catch {
      // not a control message: plain input that starts with "{"
    }
  }
  return { type: "input", data: text };
}

export function listWorkspaceProjects(root) {
  if (!root) return { status: "unavailable", projects: [] };
  try {
    const projects = readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    return projects.length ? { status: "ready", projects } : { status: "empty", projects: [] };
  } catch {
    return { status: "unavailable", projects: [] };
  }
}

function startTerminalServer(runEnv) {
  const pty = require("node-pty");
  const { WebSocketServer } = require("ws");
  const sockets = new WebSocketServer({ noServer: true });
  const httpServer = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://terminal.invalid");
    // An agent started through the tools presents its own per-pane token,
    // which names the caller; the shared agent token is the plugin's pi tab.
    const paneAgent = agentRegistry?.agentForToken(request.headers[AGENT_TOKEN_HEADER]);
    const scope = tokenMatches(request.headers[TOKEN_HEADER]) ? "plugin"
      : paneAgent || secretMatches(request.headers[AGENT_TOKEN_HEADER], agentToken) ? "agent" : undefined;
    if (scope && agentRegistry && (url.pathname.startsWith("/tools/") || url.pathname.startsWith("/agent-tools/") || url.pathname === "/notifications/answer")) {
      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
        return;
      }
      const reply = (scope === "plugin" && commandRunner && url.pathname.startsWith("/tools/commands")
        ? await routeCommands(commandRunner, request.method, url, body)
        : undefined) ?? await routeAgents(agentRegistry, request.method, url, body, scope, paneAgent);
      if (reply) {
        response.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
        return;
      }
    }
    if (scope !== "plugin") {
      response.writeHead(401, { "content-type": "text/plain" }).end("missing or invalid plugin token");
      return;
    }
    const pathname = new URL(request.url, "http://terminal.invalid").pathname;
    if (pathname === "/health") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"status":"ready"}');
      return;
    }
    if (request.method === "GET" && pathname === "/projects") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(listWorkspaceProjects(workspaceRoot)));
      return;
    }
    if (request.method === "GET" && pathname === "/agents") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(readJson(agentsStatusPath, { state: existsSync(agentsManifestPath) ? "installing" : "ready" })));
      return;
    }
    response.writeHead(404).end();
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const path = new URL(request.url, "http://terminal.invalid").pathname;
    if (!tokenMatches(request.headers[TOKEN_HEADER]) || path !== "/terminal") {
      socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const { cols, rows } = terminalSize(request.url);
      // One herdr client per browser tab; closing it only detaches.
      // The ConPTY bundled with node-pty: the one in Windows drops part of the
      // browser's mouse reports, so herdr's tabs and agents did not take clicks.
      const term = pty.spawn(herdrBin, [], { name: "xterm-256color", cols, rows, cwd: home, env: runEnv, useConptyDll: isWindows });
      term.onData((data) => {
        if (ws.readyState === ws.OPEN) ws.send(data);
      });
      term.onExit(() => ws.close(1000, "terminal closed"));
      ws.on("message", (data, isBinary) => {
        const message = parseClientMessage(data, isBinary);
        if (message.type === "input") term.write(message.data);
        else if (message.type === "resize") term.resize(message.cols, message.rows);
      });
      ws.on("close", () => term.kill());
      ws.on("error", () => term.kill());
    });
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve(httpServer.address().port));
  });
}

// --- Other agents (chosen on first use) --------------------------------------

const agentsDetectedPath = join(dataDir, "agents-detected.json");
const agentsChoicePath = join(dataDir, "agents-choice.json");
const agentsStatusPath = join(dataDir, "agents-status.json");

async function pomWorkspace(runEnv) {
  const listed = await herdrJson(runEnv, ["workspace", "list"]);
  return (listed.workspaces ?? []).find((entry) => entry.label === "POM") ?? listed.workspaces?.[0];
}

/** Create an agent tab through the same herdr tab API used by the terminal's New action. */
async function createAgentTab(runEnv, label) {
  const pom = await pomWorkspace(runEnv);
  if (!pom) throw new Error("no POM workspace in herdr");
  const created = await herdrJson(runEnv, [
    "tab", "create", "--workspace", pom.workspace_id, "--cwd", workspace, "--label", label, "--no-focus",
  ]);
  const tab = created.tab?.tab_id ?? created.tab_id;
  const pane = created.root_pane?.pane_id;
  if (!tab || !pane) throw new Error("herdr did not return the new tab and pane");
  return { tab, pane };
}

/**
 * An agent started through the tools gets a herdr workspace of its own (a
 * space in herdr's sidebar), not a tab of the POM workspace, so each one is a
 * terminal the person finds by name beside POM.
 */
async function createAgentSpace(runEnv, label) {
  const created = await herdrJson(runEnv, [
    "workspace", "create", "--cwd", workspace, "--label", label, "--no-focus",
  ]);
  const space = created.workspace?.workspace_id ?? created.workspace_id;
  const tab = created.tab?.tab_id ?? created.tab_id;
  const pane = created.root_pane?.pane_id;
  if (!space || !tab || !pane) throw new Error("herdr did not return the new workspace, tab and pane");
  return { space, tab, pane };
}

/** pi's tab carries herdr's numbered default label until it is named like the agent tabs. */
async function namePiTab(runEnv) {
  const pom = await pomWorkspace(runEnv);
  if (!pom) return;
  const tabs = await herdrJson(runEnv, ["tab", "list"]);
  const piTab = (tabs.tabs ?? []).find((entry) => entry.workspace_id === pom.workspace_id && entry.number === 1);
  if (piTab?.label === "1") await herdrJson(runEnv, ["tab", "rename", piTab.tab_id, "pi"]);
}

/**
 * Ensure each chosen agent has a tab in the POM workspace; herdr restores
 * existing tabs. `restored`: nobody used them since herdr brought them back.
 */
async function openAgentTabs(runEnv, kinds, restored) {
  const pom = await pomWorkspace(runEnv);
  if (!pom) return;
  const listed = await herdrJson(runEnv, ["tab", "list"]);
  const panes = await herdrJson(runEnv, ["pane", "list"]);
  const active = new Set((await herdrJson(runEnv, ["agent", "list"])).agents?.map((agent) => agent.pane_id) ?? []);
  const toStart = [];
  for (const agent of AGENTS.filter((entry) => kinds.includes(entry.kind))) {
    const existing = (listed.tabs ?? []).find((tab) => tab.workspace_id === pom.workspace_id && tab.label === agent.label);
    const created = existing ? undefined : await createAgentTab(runEnv, agent.label);
    const tab = existing ?? { tab_id: created.tab };
    const pane = existing ? (panes.panes ?? []).find((item) => item.tab_id === tab.tab_id)?.pane_id : created.pane;
    if (!pane) throw new Error(`${agent.label} tab has no pane`);
    if (!active.has(pane)) toStart.push({ agent, pane, fresh: !existing || restored });
  }
  await Promise.all(toStart.map(async ({ agent, pane, fresh }) => {
    await startAgent(runEnv, agent.kind, pane, agent.kind, fresh);
    // Process detection alone says "idle" while OpenCode's first-run TUI
    // is still blank. Keep the setup notice until the app actually draws.
    if (agent.kind === "opencode") await herdr(runEnv, [
      "pane", "wait-output", "--match", "█▀▀█", "--source", "visible", "--timeout", "120000", pane,
    ]);
  }));
}

async function closeLegacyTabs(runEnv) {
  const pom = await pomWorkspace(runEnv);
  if (!pom) return;
  const listed = await herdrJson(runEnv, ["tab", "list"]);
  for (const tab of listed.tabs ?? []) {
    if (tab.workspace_id === pom.workspace_id && ["Setup", "Claude Code", "Codex"].includes(tab.label)) {
      await herdr(runEnv, ["tab", "close", tab.tab_id]).catch((error) => log(error.message));
    }
  }
}

/** `pom-agents` on the panes' PATH lets the user adjust the automatic default. */
function writeSetupCommand() {
  const setup = join(here, "agent-setup.mjs");
  if (isWindows) {
    writeFileSync(join(binDir, "pom-agents.cmd"), `@"${nodeBin}" "${setup}" "${dataDir}" %*\r\n`);
    return;
  }
  const path = join(binDir, "pom-agents");
  writeFileSync(path, `#!/bin/sh\nexec "${nodeBin}" "${setup}" "${dataDir}" "$@"\n`);
  chmodSync(path, 0o755);
}

function writeAgentsStatus(savedAt, state, message) {
  // `at` tells one failure from the next: the screen lets the user close each.
  writeFileSync(agentsStatusPath, `${JSON.stringify({ savedAt, state, message, at: Date.now() })}\n`);
}

/**
 * OpenCode next to pi. On first use it is selected automatically:
 * a working host install is reused, otherwise the pinned release is bundled
 * from npm. `pom-agents` remains available for later changes.
 */
async function startAgents(runEnv, models) {
  const manifest = readJson(agentsManifestPath, undefined);
  if (!manifest) {
    log("no agents manifest in this build; only pi is available");
    return undefined;
  }
  const detected = await detectHostAgents({
    platform: process.platform,
    home: homedir(),
    pathEnv: env.PATH,
    nodeBin,
    exclude: [dataDir, here],
    baseEnv: env,
  });
  const found = Object.entries(detected).map(([kind, host]) => `${kind} ${host.version} (${host.path})`);
  log(found.length > 0 ? `already on this machine: ${found.join(", ")}` : "no agent installed on this machine");
  writeFileSync(agentsDetectedPath, `${JSON.stringify({ detected, versions: manifest.npm, home: homedir() }, null, 2)}\n`);
  writeSetupCommand();
  await closeLegacyTabs(runEnv).catch((error) => log(`old agent tabs: ${error.message}`));
  const existingChoice = readJson(agentsChoicePath, undefined);
  const obsolete = Object.keys(existingChoice?.agents ?? {}).some((kind) => !AGENTS.some((agent) => agent.kind === kind));
  if (!hasCurrentAgentsChoice(existingChoice) || obsolete) {
    const savedAt = new Date().toISOString();
    const choice = normalizeChoice(hasCurrentAgentsChoice(existingChoice) ? existingChoice : undefined, detected);
    writeFileSync(`${agentsChoicePath}.tmp`, `${JSON.stringify({ schema: 1, savedAt, agents: choice.agents }, null, 2)}\n`);
    renameSync(`${agentsChoicePath}.tmp`, agentsChoicePath);
    log(obsolete ? "migrated agent choice to opencode" : "selecting opencode automatically");
  }

  const context = { home, llmBaseUrl, pomMcpUrl: pomMcpEnabled ? pomMcpUrl : undefined };
  let latestModels = models;
  let applied;
  let queue = Promise.resolve();

  const apply = async () => {
    const saved = readJson(agentsChoicePath, undefined);
    if (!saved || saved.savedAt === applied) return;
    const firstPass = applied === undefined;
    applied = saved.savedAt;
    const choice = normalizeChoice(saved, detected);
    const kinds = AGENTS.filter((agent) => choice.agents[agent.kind].enabled).map((agent) => agent.kind);
    try {
      writeAgentsStatus(saved.savedAt, "installing", "Installing (the first time takes about a minute)...");
      await installAgents({
        manifest,
        choice,
        dataDir,
        runEnv,
        nodeBin,
        npmCli,
        binDir,
        windows: isWindows,
        log: (message) => {
          log(message);
          writeAgentsStatus(saved.savedAt, "installing", `${message[0].toUpperCase()}${message.slice(1)}...`);
        },
      });
      configureAgents({ ...context, models: latestModels });
      for (const kind of kinds) {
        await herdr(runEnv, ["integration", "install", kind]).catch((error) => log(error.message));
      }
      writeAgentsStatus(saved.savedAt, "installing", "Opening a tab for each agent...");
      await openAgentTabs(runEnv, kinds, firstPass);
      const labels = AGENTS.filter((agent) => kinds.includes(agent.kind)).map((agent) => agent.label);
      log(labels.length > 0 ? `${labels.join(", ")} ready` : "only pi chosen");
      writeAgentsStatus(saved.savedAt, "ready", labels.length > 0 ? `Ready: ${labels.join(", ")}.` : "Done.");
    } catch (error) {
      log(`agents unavailable: ${error.message}`);
      writeAgentsStatus(saved.savedAt, "error", `Could not set up the agents: ${error.message}`);
    }
  };
  const schedule = () => {
    queue = queue.then(apply);
  };
  watchFile(agentsChoicePath, { interval: 1000 }, schedule);
  if (existsSync(agentsChoicePath)) schedule();

  return {
    modelsChanged(nextModels) {
      latestModels = nextModels;
      queue = queue.then(() => {
        configureAgents({ ...context, models: nextModels });
      });
    },
    stop() {
      unwatchFile(agentsChoicePath);
    },
  };
}

// --- Goose (only while the Goose plugin is installed) --------------------------

const hostApiUrl = (env.HARNESS_POM_HOST_API_URL || "").replace(/\/+$/, "");
const hostApiToken = env.HARNESS_POM_HOST_API_TOKEN || "";
const installedPluginsPath = join(dataDir, "installed-plugins.json");
const pluginsStampPath = join(dataDir, "plugins-changed");

/** Reads the plugins installed on this machine from the POM into `installed-plugins.json`. */
async function refreshInstalledPlugins() {
  if (!hostApiUrl || !hostApiToken) return;
  const response = await fetch(`${hostApiUrl}/plugins`, { headers: { "x-pom-plugin-host-token": hostApiToken } });
  if (!response.ok) throw new Error(`plugin listing: HTTP ${response.status}`);
  const body = await response.json();
  const plugins = (Array.isArray(body?.plugins) ? body.plugins : []).map(({ code, version }) => ({ code, version }));
  writeFileSync(`${installedPluginsPath}.tmp`, `${JSON.stringify({ plugins }, null, 2)}\n`);
  renameSync(`${installedPluginsPath}.tmp`, installedPluginsPath);
}

/** A "goose" tab in the POM workspace running `goose session`; an open one is reused. */
async function openGooseTab(runEnv, restart) {
  const pom = await pomWorkspace(runEnv);
  if (!pom) return;
  const listed = await herdrJson(runEnv, ["tab", "list"]);
  const existing = (listed.tabs ?? []).find((tab) => tab.workspace_id === pom.workspace_id && tab.label === GOOSE_TAB);
  if (existing && !restart) return;
  const tab = existing ?? await herdrJson(runEnv, [
    "tab", "create", "--workspace", pom.workspace_id, "--cwd", workspace, "--label", GOOSE_TAB, "--no-focus",
  ]);
  const pane = existing
    ? ((await herdrJson(runEnv, ["pane", "list"])).panes ?? []).find((item) => item.tab_id === tab.tab_id)?.pane_id
    : tab.root_pane.pane_id;
  if (!pane) throw new Error("goose tab has no pane");
  await herdr(runEnv, ["pane", "run", pane, "goose", "session"]);
}

/**
 * Goose follows the Goose plugin: present, Harness installs its own pinned
 * copy and opens the tab; removed, the `goose` command goes away and an open
 * tab is left alone. herdr restores tabs with a fresh shell after a restart,
 * so the first pass starts Goose again in a restored tab.
 */
function startGoose(runEnv, models) {
  let latestModels = models;
  let firstPass = true;
  let binary;
  let queue = Promise.resolve();
  const apply = async () => {
    await refreshInstalledPlugins().catch((error) => log(`plugin listing unavailable: ${error.message}`));
    if (!gooseEnabled(installedPlugins(installedPluginsPath))) {
      removeGooseCommand({ binDir, windows: isWindows });
      binary = undefined;
      firstPass = false;
      return;
    }
    binary ??= await ensureGoose({ dir: join(dataDir, "goose"), log });
    configureGoose({
      root: join(dataDir, "goose-root"), binDir, binary, llmBaseUrl, models: latestModels, windows: isWindows,
      pomMcpUrl: pomMcpEnabled ? pomMcpUrl : undefined,
      yaml: require("yaml"),
    });
    await openGooseTab(runEnv, firstPass);
    firstPass = false;
    log(`goose ${binary ? "ready" : "unavailable"}`);
  };
  const schedule = () => {
    queue = queue.then(apply).catch((error) => log(`goose unavailable: ${error.message}`));
  };
  watchFile(pluginsStampPath, { interval: 1000 }, schedule);
  schedule();
  return {
    modelsChanged(next) {
      latestModels = next;
      queue = queue.then(() => {
        if (binary) configureGoose({
          root: join(dataDir, "goose-root"), binDir, binary, llmBaseUrl, models: next, windows: isWindows,
          pomMcpUrl: pomMcpEnabled ? pomMcpUrl : undefined,
          yaml: require("yaml"),
        });
      });
    },
    stop() {
      unwatchFile(pluginsStampPath);
    },
  };
}

// --- Agents on request (the plugin's MCP tools) --------------------------------

const agentToolsEndpointPath = join(dataDir, "agent-tools.json");
const agentToolsMcpPath = join(dataDir, "agent-tools-mcp.mjs");
const agentEnvDir = join(dataDir, "agent-env");
/** pane -> the token file its shell has not read yet */
const pendingTokenFiles = new Map();
let agentRegistry;

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("body too large"));
    });
    request.on("end", () => {
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    request.on("error", reject);
  });
}

/** `POST /api/plugin-host/event` on the node; `{notice_id}` back when `notify` is given. */
async function postPluginEvent(event) {
  if (!hostApiUrl || !hostApiToken) throw new Error("the POM gave no host API");
  const response = await fetch(`${hostApiUrl}/event`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pom-plugin-host-token": hostApiToken },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`event ${event.type}: HTTP ${response.status}`);
  return response.json().catch(() => ({}));
}

/** Pane text from `herdr pane read`: plain text, or the JSON reply's text when it answers in JSON. */
export function paneText(stdout) {
  const text = String(stdout ?? "");
  if (!text.trimStart().startsWith("{")) return text;
  try {
    const reply = JSON.parse(text);
    const result = reply.result ?? reply;
    return result.read?.text ?? result.text ?? text;
  } catch {
    return text;
  }
}

/** herdr's lifecycle state per pane from `herdr agent list`. */
export function agentStates(listed) {
  const states = new Map();
  for (const agent of listed?.agents ?? []) {
    const state = agent.agent_status ?? agent.status ?? agent.state;
    if (agent.pane_id) states.set(agent.pane_id, typeof state === "string" ? state : "unknown");
  }
  return states;
}

function startAgentRegistry(runEnv, models) {
  // Token files a previous run left behind (a start it never finished).
  rmSync(agentEnvDir, { recursive: true, force: true });
  // The workspace of each agent tab the tools created, closed and focused with it.
  const spaces = new Map();
  const ops = {
    async createTab(label) {
      const { space, tab, pane } = await createAgentSpace(runEnv, label);
      spaces.set(tab, space);
      return { tab, pane };
    },
    // The pane's shell gets the agent's own token before the agent starts, so
    // its notify_user/ask_user calls name it (herdr has no per-pane env).
    async startAgent(kind, name, pane, agentPaneToken) {
      // The token is never typed into the pane: the shell reads a mode-600
      // file and deletes it, so only the file's path shows on screen.
      mkdirSync(agentEnvDir, { recursive: true, mode: 0o700 });
      chmodSync(agentEnvDir, 0o700);
      const file = join(agentEnvDir, `${randomBytes(12).toString("hex")}.txt`);
      const setup = tokenSetup(file, agentPaneToken, isWindows);
      writeFileSync(file, setup.content, { mode: 0o600 });
      chmodSync(file, 0o600);
      pendingTokenFiles.set(pane, file);
      try {
        await herdr(runEnv, ["pane", "run", pane, setup.command]);
      } catch (error) {
        rmSync(file, { force: true });
        throw error;
      } finally {
        pendingTokenFiles.delete(pane);
      }
      await startAgent(runEnv, kind, pane, name);
    },
    // A cancelled start: its token file must not outlive it.
    cancelStart(pane) {
      const file = pendingTokenFiles.get(pane);
      if (file) rmSync(file, { force: true });
    },
    async exitCode(pane) {
      const reply = await herdrJson(runEnv, ["pane", "get", pane]).catch(() => undefined);
      const code = reply?.pane?.exit_code ?? reply?.exit_code;
      return Number.isInteger(code) ? code : undefined;
    },
    paneInfo: (pane) => herdrJson(runEnv, ["pane", "get", pane], ROUTE_HERDR_MS),
    // A tool call answers within 10 s: the herdr calls a tool route makes
    // give up after ROUTE_HERDR_MS (the start runs in the background).
    prompt: (pane, text) => herdrJson(runEnv, ["agent", "prompt", pane, text], ROUTE_HERDR_MS),
    async sendTabText(pane, text) {
      await herdrJson(runEnv, ["pane", "send-text", pane, text], ROUTE_HERDR_MS);
      await herdrJson(runEnv, ["pane", "send-keys", pane, "enter"], ROUTE_HERDR_MS);
    },
    // pi's session file, reported by its extension: only files under pi's
    // own sessions folder are read.
    sessionAllowed: (file) => insideSessions(file, join(home, ".pi", "agent", "sessions")),
    readSession: async (file) => readTranscript(file),
    readPane: async (pane) => paneText(await herdr(runEnv, ["pane", "read", pane, "--source", "recent", "--lines", "1000"], ROUTE_HERDR_MS)),
    async focusTab(tab) {
      const space = spaces.get(tab);
      if (space) await herdrJson(runEnv, ["workspace", "focus", space], ROUTE_HERDR_MS);
      return herdrJson(runEnv, ["tab", "focus", tab], ROUTE_HERDR_MS);
    },
    async closeTab(tab) {
      const space = spaces.get(tab);
      if (!space) return herdr(runEnv, ["tab", "close", tab], ROUTE_HERDR_MS);
      spaces.delete(tab);
      return herdr(runEnv, ["workspace", "close", space], ROUTE_HERDR_MS);
    },
  };
  const registry = createAgentRegistry({ ops, postEvent: postPluginEvent, log, models });
  let polling = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const pom = await pomWorkspace(runEnv);
      if (!pom) return;
      const [tabReply, paneReply, agentReply] = await Promise.all([
        herdrJson(runEnv, ["tab", "list", "--workspace", pom.workspace_id]),
        herdrJson(runEnv, ["pane", "list", "--workspace", pom.workspace_id]),
        herdrJson(runEnv, ["agent", "list"]),
      ]);
      registry.syncExternalAgents(discoverAgentTabs({
        workspaceId: pom.workspace_id,
        tabs: tabReply.tabs ?? [],
        panes: paneReply.panes ?? [],
        agents: agentReply.agents ?? [],
      }));
      await registry.observe(agentStates(agentReply));
    } catch (error) {
      log(`agent tabs unavailable: ${error.message}`);
    } finally {
      polling = false;
    }
  }, AGENT_POLL_MS);
  timer.unref();
  return registry;
}

/**
 * notify_user and ask_user for the agents: a pi extension in pi's private home
 * and a stdio MCP server OpenCode starts (its plugin-owned `mcp.pom-harness`
 * entry). Both read the launcher's address from `agent-tools.json` at each
 * call, written again by `writeAgentToolsEndpoint` on every start.
 */
function writeAgentTools() {
  const extension = join(home, ".pi", "agent", "extensions", "pom-harness-tools.ts");
  mkdirSync(dirname(extension), { recursive: true });
  writeIfDifferent(extension, piExtensionSource(agentToolsEndpointPath));
  writeIfDifferent(agentToolsMcpPath, mcpServerSource(agentToolsEndpointPath));
  const opencodeConfig = join(home, ".config", "opencode", "opencode.json");
  mkdirSync(dirname(opencodeConfig), { recursive: true });
  writeIfDifferent(opencodeConfig, `${JSON.stringify(withHarnessMcp(readJson(opencodeConfig, {}), [nodeBin, agentToolsMcpPath]), null, 2)}\n`);
}

function writeIfDifferent(path, text) {
  if (readFileSafe(path) !== text) writeFileSync(path, text);
}

function writeAgentToolsEndpoint(port) {
  writeFileSync(agentToolsEndpointPath, `${JSON.stringify({ url: `http://127.0.0.1:${port}`, token: agentToken })}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created.
  chmodSync(agentToolsEndpointPath, 0o600);
}

// --- Main -------------------------------------------------------------------

async function main() {
  if (!llmBaseUrl || !llmApiKey) throw new Error("the POM did not provide HARNESS_POM_LLM_BASE_URL and HARNESS_POM_LLM_API_KEY");
  for (const directory of [dataDir, home, workspace]) mkdirSync(directory, { recursive: true });
  const socket = socketPath(home);
  if (socket) mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const shell = pickShell();
  const runEnv = privateEnv({
    base: env, home, binDir, herdrBin, shell, apiKey: llmApiKey, socket,
    pomMcpUrl: pomMcpEnabled ? pomMcpUrl : undefined,
    pomMcpApiKey: pomMcpEnabled ? pomMcpApiKey : undefined,
  });
  writePiWrapper();
  installBrowserSkills();
  writeWindowsPaneShell(shell, runEnv);
  if (runEnv.LOCALAPPDATA) mkdirSync(runEnv.LOCALAPPDATA, { recursive: true });
  writeHerdrConfig(runEnv.HERDR_CONFIG_PATH, shell);
  writePiTrust();
  writeAgentTools();

  let models = [];
  let warning;
  try {
    models = await listPomModels();
    if (models.length === 0) warning = `${llmBaseUrl}/models listed no models yet`;
  } catch (error) {
    warning = `POM models unavailable: ${error.message}`;
  }
  if (warning) log(warning);
  writePiConfig(models);
  writePiCredential(home);
  if (models.length > 0) log(`POM models: ${describeModels(models)}`);

  // herdr's pi integration reports exact agent state (working, blocked, idle);
  // it installs into pi's private agent directory and is idempotent.
  await herdr(runEnv, ["integration", "install", "pi"]).catch((error) => log(error.message));
  startHerdrServer(runEnv);
  await waitForServer(runEnv);
  await ensurePiWorkspace(runEnv).catch((error) => {
    warning = [warning, error.message].filter(Boolean).join("; ");
    log(error.message);
  });
  await namePiTab(runEnv).catch((error) => log(error.message));
  // The tools' set_model read the POM's models as they are now.
  let currentModels = models;
  agentRegistry = startAgentRegistry(runEnv, () => currentModels);
  commandRunner = createCommandRunner({ workspace, env: runEnv, windows: isWindows, log });
  const port = await startTerminalServer(runEnv);
  writeAgentToolsEndpoint(port);
  let agents;
  startAgents(runEnv, models)
    .then((started) => {
      agents = started;
      stopAgents = () => started?.stop();
    })
    .catch((error) => log(`other agents unavailable: ${error.message}`));
  const goose = startGoose(runEnv, models);
  followPomModels(models, (next) => {
    currentModels = next;
    agents?.modelsChanged(next);
    goose.modelsChanged(next);
  });
  log(`terminal on 127.0.0.1:${port}; herdr socket ${socket ?? "default"}; ${models.length} POM model(s)`);
  report({ status: "ready", port, token, models: models.map((model) => model.id), warning });
}

/**
 * Whether Node was started with this file. On Windows the POM sandbox hands the
 * plugin its folder through a directory junction: Node resolves the module's
 * own URL and not `argv[1]`, so comparing the two as they come ended the
 * process in silence. `import.meta.main` needs Node 24.2.
 */
function startedDirectly() {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
}

if (startedDirectly()) {
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("error", () => shutdown(0));
  process.stdin.resume();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(0));
  main().catch(fail);
}
