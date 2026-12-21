import { randomBytes, timingSafeEqual } from "node:crypto";
import { PROVIDER } from "./agents.mjs";
import { gooseProcessRunning } from "./goose.mjs";

// Coding agents run on request (the plugin's MCP tools) and the tools those
// agents get to reach the operator (notify_user, ask_user).
//
// The launcher builds one registry with herdr operations (`ops`) and a way to
// post plugin events to the POM (`postEvent`, `POST /api/plugin-host/event`).
// Both are injected so this file is unit tested without herdr or a node.
//
// - Each started agent gets its own tab in the POM workspace; its output is
//   read from that tab's pane.
// - `observe(states)` gets herdr's agent state per pane (polled by the
//   launcher) and posts `agent.finished`, `agent.needs_input` and
//   `agent.failed` on transitions. `needs_input` and `failed` always notify
//   the operator; `finished` only when the agent did not call `notify_user`
//   in that turn.
// - `ask` posts `agent.needs_input` with `notify.actions` (one per option) and
//   resolves when the node delivers `notification.answer` (`answer`).

export const AGENT_KINDS = ["pi", "opencode"];
const SETTLED = new Set(["idle", "done"]);
/** One long-poll of `ask`/`answer`: well under any HTTP client's own timeout. */
export const ASK_POLL_MS = 100_000;
const MAX_OUTPUT_CHARS = 100_000;
/** start_agent errors before the node's 120 s limit for one tool call. */
export const START_DEADLINE_MS = 100_000;
/** How long the operator's notice for an ask_user stays open. */
export const ASK_EXPIRES_S = 3600;
/** notify_user + ask_user calls one agent may make per minute. */
export const AGENT_CALLS_PER_MINUTE = 6;

export class AgentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A tab label: what the caller asked for, else `<kind>-<n>`. */
export function agentLabel(kind, name, index) {
  const cleaned = typeof name === "string" ? name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40) : "";
  return cleaned || `${kind}-${index}`;
}

/** A pane's text with any agent token blanked (defense in depth: it is never typed). */
/** Lines and characters of the pane an `agent.finished` carries as `output`. */
const FINISHED_LINES = 40;
const FINISHED_CHARS = 3000;

/**
 * The end of an agent's screen, for the event of a finished turn: so whoever
 * started it learns the answer without a read_agent. Blank lines and the
 * TUI's rules (lines of box drawing only) are left out, the token redacted.
 */
export function finishedOutput(text) {
  const lines = redactTokens(text)
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim() && !/^[\s\u2500-\u257f\u2580-\u259f]+$/.test(line));
  const tail = lines.slice(-FINISHED_LINES).join("\n");
  return tail.length > FINISHED_CHARS ? tail.slice(-FINISHED_CHARS) : tail;
}

export function redactTokens(text) {
  return String(text ?? "").replace(/HARNESS_AGENT_TOKEN=\S+/g, "HARNESS_AGENT_TOKEN=[redacted]");
}

/** `value` as a single-quoted POSIX shell word. */
export function posixQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** `value` as a single-quoted PowerShell string. */
export function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * The file a pane reads its agent token from (plain text, mode 600) and the
 * command that loads it into the shell and deletes it. PowerShell reads the
 * file instead of dot-sourcing a script, which the default execution policy
 * blocks.
 */
export function tokenSetup(file, token, windows) {
  if (windows) {
    const path = powershellQuote(file);
    return { content: `${token}\r\n`, command: `$env:HARNESS_AGENT_TOKEN=(Get-Content -LiteralPath ${path} -Raw).Trim(); Remove-Item -LiteralPath ${path} -Force; Clear-Host` };
  }
  const path = posixQuote(file);
  return { content: `${token}\n`, command: `HARNESS_AGENT_TOKEN=$(cat ${path}); export HARNESS_AGENT_TOKEN; rm -f ${path}; clear` };
}

/** The lines of `output` after line `since` (a cursor from an earlier read). */
export function outputSince(output, since) {
  const lines = redactTokens(output).replace(/\s+$/, "").split("\n");
  const total = lines.length === 1 && lines[0] === "" ? 0 : lines.length;
  const from = Number.isInteger(since) && since >= 0 && since <= total ? since : 0;
  let text = lines.slice(from, total).join("\n");
  if (text.length > MAX_OUTPUT_CHARS) text = text.slice(-MAX_OUTPUT_CHARS);
  return { output: text, cursor: total };
}

/** Agent tabs the launcher can expose, including pi/OpenCode/Goose tabs started outside its tools. */
export function discoverAgentTabs({ workspaceId, tabs = [], panes = [], agents = [] } = {}) {
  const labels = new Map([["pi", "pi"], ["opencode", "opencode"], ["goose", "goose"]]);
  const tabById = new Map(tabs
    .filter((tab) => !workspaceId || tab.workspace_id === workspaceId)
    .map((tab) => [tab.tab_id, tab]));
  const agentsByPane = new Map(agents.filter((agent) => agent?.pane_id).map((agent) => [agent.pane_id, agent]));
  const discovered = [];
  for (const pane of panes) {
    const tab = tabById.get(pane.tab_id);
    if (!tab?.tab_id || !pane?.pane_id) continue;
    const agent = agentsByPane.get(pane.pane_id);
    const label = typeof tab.label === "string" ? tab.label : "";
    if (!agent && !labels.has(label.toLowerCase())) continue;
    const kind = (typeof agent?.agent === "string" ? agent.agent : undefined) ?? agent?.kind ?? agent?.agent_kind ?? labels.get(label.toLowerCase()) ?? "unknown";
    const status = agent?.agent_status ?? agent?.status ?? agent?.state ?? "unknown";
    discovered.push({
      id: pane.pane_id,
      kind: String(kind),
      name: String(agent?.name ?? label ?? pane.pane_id),
      status: String(status),
      pane: pane.pane_id,
      tab: tab.tab_id,
    });
  }
  return discovered;
}

/** `[option, ...]` (1-3 strings) as notice actions `opt_1`..`opt_3`. */
export function askActions(options) {
  if (!Array.isArray(options) || options.length < 1 || options.length > 3) {
    throw new AgentError(400, "options must be 1 to 3 strings");
  }
  return options.map((label, index) => {
    if (typeof label !== "string" || !label.trim()) throw new AgentError(400, "options must be 1 to 3 strings");
    return { id: `opt_${index + 1}`, label: label.trim().slice(0, 60) };
  });
}

function deadline(work, ms) {
  let timer;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from herdr after ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]);
}

/** The caller of the shared token: the plugin's own pi tab, not a started agent. */
const SHARED_CALLER = { id: "harness", name: "agent" };

export function createAgentRegistry({
  ops,
  postEvent,
  log = () => {},
  /** The POM's models now (`parsePomModels` rows): what `set_model` accepts (`pom.list_models` shows them). */
  models = () => [],
  askPollMs = ASK_POLL_MS,
  startDeadlineMs = START_DEADLINE_MS,
  newToken = () => randomBytes(32).toString("base64url"),
  now = () => Date.now(),
}) {
  const agents = new Map();
  /** Live agent tabs discovered in herdr, including tabs started outside these tools. */
  const externalAgents = new Map();
  /**
   * Discovered agents a tool sent a message to, followed until that turn
   * ends: `observe` posts their `agent.*` events like a started agent's, so
   * whoever sent the message (a phone, a Chat) hears the answer is ready.
   */
  const followed = new Map();
  /** notice_id -> { actions, agentId, droppedAt, answer?, waiters: Set<fn> } */
  const questions = new Map();
  /** caller id -> timestamps of its recent notify_user/ask_user calls */
  const calls = new Map();
  let counter = 0;

  const limit = (caller) => {
    const recent = (calls.get(caller.id) ?? []).filter((at) => now() - at < 60_000);
    if (recent.length >= AGENT_CALLS_PER_MINUTE) throw new AgentError(429, "too many notify_user/ask_user calls; wait a minute");
    recent.push(now());
    calls.set(caller.id, recent);
  };
  // A question whose agent went away (no answer, nobody polling) is dropped
  // ten minutes after its notice expired.
  const sweep = () => {
    for (const [id, question] of questions) if (now() > question.droppedAt) questions.delete(id);
  };
  const openQuestions = (agentId) => [...questions.values()].some((question) => question.agentId === agentId && !question.answer);

  const get = (id) => {
    const key = String(id ?? "");
    const agent = agents.get(key) ?? externalAgents.get(key);
    if (!agent) throw new AgentError(404, `no agent ${id}`);
    return agent;
  };
  // A model the POM offers, by its exact id (`model@provider`, a deployment...).
  const knownModel = (model) => {
    if (typeof model !== "string" || !model.trim()) throw new AgentError(400, "model is required");
    const id = model.trim();
    if (!models().some((entry) => entry.id === id)) throw new AgentError(404, `the POM offers no model ${id}; see pom.list_models`);
    return id;
  };
  // pi changes its model from the prompt (`/model <provider>/<id>`); OpenCode
  // and Goose have no command a tool can type reliably.
  const modelCommand = (kind, id) => {
    if (kind !== "pi") throw new AgentError(409, `only a pi agent can change its model; ${kind} keeps the one it started with`);
    return `/model ${PROVIDER}/${id}`;
  };
  const describe = (agent) => ({
    id: agent.id,
    name: agent.name,
    kind: agent.kind,
    status: agent.status,
    ...(agent.startedAt && { started_at: agent.startedAt }),
  });
  // `extra` adds fields such as `closed_by` ("person", "agent" or "tool").
  const send = async (type, agent, summary, notify, extra) => {
    const payload = { agent: agent.id, name: agent.name, summary, ...extra };
    try {
      return await postEvent({ type, payload, ...(notify && { notify }) });
    } catch (error) {
      log(`event ${type} not posted: ${error.message}`);
      return undefined;
    }
  };

  return {
    /** The started agent a per-pane token belongs to, or undefined. */
    agentForToken(token) {
      if (typeof token !== "string") return undefined;
      const candidate = Buffer.from(token);
      return [...agents.values()].find((agent) => {
        const expected = Buffer.from(agent.token);
        return expected.length === candidate.length && timingSafeEqual(expected, candidate);
      });
    },

    list() {
      const managedPanes = new Set([...agents.values()].map((agent) => agent.pane).filter(Boolean));
      const external = [...externalAgents.values()].filter((agent) => !managedPanes.has(agent.pane));
      return { agents: [...agents.values(), ...external].map(describe) };
    },

    /** Replace the discoverable tabs with the latest herdr snapshot. */
    syncExternalAgents(records) {
      externalAgents.clear();
      for (const record of records ?? []) {
        if (!record || typeof record.id !== "string" || !record.id || typeof record.pane !== "string" || !record.pane) continue;
        if (agents.has(record.id)) continue;
        // A followed agent keeps the state `observe` tracks for its turn.
        const kept = followed.get(record.id);
        if (kept && kept.pane === record.pane) {
          kept.name = String(record.name ?? kept.name);
          kept.tab = record.tab;
          externalAgents.set(record.id, kept);
          continue;
        }
        if (kept) followed.delete(record.id);
        externalAgents.set(record.id, {
          ...record,
          external: true,
          name: String(record.name ?? record.id),
          kind: String(record.kind ?? "unknown"),
          status: String(record.status ?? "unknown"),
        });
      }
    },

    async start({ kind, task, name, model } = {}) {
      if (!AGENT_KINDS.includes(kind)) throw new AgentError(400, `kind must be one of ${AGENT_KINDS.join(", ")}`);
      if (typeof task !== "string" || !task.trim()) throw new AgentError(400, "task is required");
      const switchModel = model === undefined || model === null || model === "" ? undefined : modelCommand(kind, knownModel(model));
      counter += 1;
      const id = `${kind}-${counter}`;
      const label = agentLabel(kind, name, counter);
      const agent = { id, name: label, kind, tab: undefined, pane: undefined, token: newToken(), status: "starting", startedAt: new Date().toISOString(), notified: false, seen: false, sawWorking: false };
      agents.set(id, agent);
      // A tool call must answer within seconds (the plugin host serves one
      // request at a time): the tab and the agent start in the background,
      // the status goes from `starting` to `working`, or `failed` with an event.
      // The deadline (or a stop) only marks the start cancelled; the herdr
      // calls already running finish, so each step checks the flag and a
      // cancelled start closes its tab instead of leaving an agent nobody sees.
      const closeIfCancelled = async () => {
        if (!agent.cancelled) return false;
        if (agent.tab && !agent.closed) {
          agent.closed = true;
          await ops.closeTab(agent.tab).catch(() => {});
        }
        return true;
      };
      const work = (async () => {
        const { tab, pane } = await ops.createTab(label);
        agent.tab = tab;
        agent.pane = pane;
        if (await closeIfCancelled()) return;
        await ops.startAgent(kind, id, pane, agent.token);
        if (await closeIfCancelled()) return;
        if (switchModel) {
          await ops.prompt(pane, switchModel);
          if (await closeIfCancelled()) return;
        }
        await ops.prompt(pane, task);
        await closeIfCancelled();
      })();
      agent.started = (async () => {
        try {
          await deadline(work, startDeadlineMs);
          if (agent.cancelled) await closeIfCancelled();
          else agent.status = "working";
        } catch (error) {
          const stopped = agent.cancelled;
          agent.cancelled = true;
          agent.status = "failed";
          agent.error = error.message;
          log(`could not start ${kind}: ${error.message}`);
          // The steps still running close whatever they made when they end
          // (a herdr call that never returns must not hold this up).
          ops.cancelStart?.(agent.pane);
          await closeIfCancelled();
          work.catch(() => {}).then(closeIfCancelled);
          if (!stopped) await send("agent.failed", agent, error.message, { title: `${label} failed to start`, body: error.message, level: "error" });
        }
      })();
      return describe(agent);
    },

    /** Resolves once a `start` finished in the background (tests, logs). */
    whenStarted(id) {
      return get(id).started;
    },

    async message(id, text) {
      const agent = get(id);
      if (typeof text !== "string" || !text.trim()) throw new AgentError(400, "text is required");
      if (agent.status === "exited" || agent.status === "failed" || agent.status === "starting") throw new AgentError(409, `agent ${agent.id} is ${agent.status}`);
      if (agent.external && agent.kind === "goose") {
        const pane = await ops.paneInfo?.(agent.pane);
        if (!gooseProcessRunning(pane)) throw new AgentError(409, "Goose is not the foreground process in this tab");
        await ops.sendTabText(agent.pane, text);
      } else await ops.prompt(agent.pane, text);
      agent.status = "working";
      agent.notified = false;
      agent.sawWorking = false;
      if (agent.external) {
        agent.seen = true;
        followed.set(agent.id, agent);
      }
      return { status: "sent", agent: agent.id };
    },

    /** Switches a running pi agent to another POM model; it applies to its next turn. */
    async setModel(id, model) {
      const agent = get(id);
      const command = modelCommand(agent.kind, knownModel(model));
      if (agent.status === "exited" || agent.status === "failed" || agent.status === "starting") throw new AgentError(409, `agent ${agent.id} is ${agent.status}`);
      // Typed while it works, the command would go into its queue of messages.
      if (agent.status === "working") throw new AgentError(409, `agent ${agent.id} is working; change its model once it is idle`);
      await ops.prompt(agent.pane, command);
      return { status: "model_changed", agent: agent.id, model: model.trim() };
    },

    async read(id, since) {
      const agent = get(id);
      if (agent.status === "exited" || agent.status === "failed") {
        return { status: agent.status, output: agent.status === "exited" ? "the agent exited" : `the agent failed${agent.error ? `: ${agent.error}` : ""}`, cursor: Number.isInteger(since) ? since : 0 };
      }
      if (agent.status === "starting") return { status: "starting", output: "", cursor: 0 };
      const cursor = since === undefined ? undefined : Number(since);
      // pi's session file, when the agent reported it: the whole conversation
      // in order, without the screen's redraws and scrollback.
      if (agent.sessionFile && ops.readSession) {
        const transcript = await ops.readSession(agent.sessionFile);
        if (transcript !== undefined) return { status: agent.status, source: "session", ...outputSince(transcript, cursor) };
      }
      const output = await ops.readPane(agent.pane);
      return { status: agent.status, source: "screen", ...outputSince(output, cursor) };
    },

    /** An agent's pi extension reports its session file (`POST /agent-tools/session`). */
    setSession(caller, body) {
      if (!caller) throw new AgentError(403, "only an agent started through the tools reports its session");
      const file = body?.file;
      if (typeof file !== "string" || !file) throw new AgentError(400, "file is required");
      if (ops.sessionAllowed && !ops.sessionAllowed(file)) throw new AgentError(400, "not a session file of this harness");
      caller.sessionFile = file;
      return { ok: true };
    },

    async focus(id) {
      const agent = get(id);
      if (!agent.tab) throw new AgentError(409, `agent ${agent.id} is still starting`);
      await ops.focusTab(agent.tab);
      return { status: "focused", agent: agent.id };
    },

    async stop(id) {
      const agent = get(id);
      if (agent.external) {
        externalAgents.delete(agent.id);
        followed.delete(agent.id);
      } else agents.delete(agent.id);
      agent.cancelled = true;
      // Still starting: close the tab if it exists already; the background
      // start also checks the flag at its next step.
      if (agent.status === "starting") ops.cancelStart?.(agent.pane);
      if (agent.tab && !agent.closed) {
        agent.closed = true;
        await ops.closeTab(agent.tab).catch((error) => log(`close tab ${agent.tab}: ${error.message}`));
      }
      // Whoever called the tool already knows: an event, no notice.
      await send("agent.stopped", agent, "stopped through the stop_agent tool", undefined, { closed_by: "tool" });
      return { status: "stopped", agent: agent.id };
    },

    /** herdr's agent state per pane; a pane with no agent is missing from `states`. */
    async observe(states) {
      for (const agent of [...agents.values(), ...followed.values()]) {
        if (agent.status === "starting" || agent.status === "failed" || agent.status === "exited") {
          followed.delete(agent.id);
          continue;
        }
        const state = states.get(agent.pane);
        const previous = agent.status;
        if (state === undefined) {
          if (!agent.seen) continue;
          // A pane herdr no longer knows was closed in herdr by the person
          // (stop_agent removes the agent before closing its tab); a pane
          // still there lost its agent because the agent's process exited.
          const pane = ops.paneInfo ? await Promise.resolve(ops.paneInfo(agent.pane)).catch(() => null) : undefined;
          if (pane === null) {
            agent.status = "exited";
            await send("agent.finished", agent, "the person closed the agent's tab in herdr", { title: `${agent.name} closed`, level: "info" }, { closed_by: "person" });
            continue;
          }
          const code = await Promise.resolve(ops.exitCode?.(agent.pane)).catch(() => undefined);
          if (Number.isInteger(code) && code !== 0) {
            agent.status = "failed";
            await send("agent.failed", agent, `the agent exited with code ${code}`, { title: `${agent.name} failed`, body: `exit code ${code}`, level: "error" }, { closed_by: "agent" });
          } else {
            agent.status = "exited";
            await send("agent.finished", agent, "the agent exited", { title: `${agent.name} exited`, level: "info" }, { closed_by: "agent" });
          }
          continue;
        }
        agent.seen = true;
        if (state === "working" || state === "blocked") agent.sawWorking = true;
        if (state === previous) continue;
        if (state === "blocked") {
          agent.status = "blocked";
          // ask_user already put a notice in front of the operator.
          if (!openQuestions(agent.id)) {
            await send("agent.needs_input", agent, "the agent waits for an answer", { title: `${agent.name} needs input`, level: "warning" });
          }
        } else if (SETTLED.has(state) && (previous === "working" || previous === "blocked")) {
          // Only a turn herdr saw running after the last prompt is finished:
          // right after a prompt herdr may still report the previous idle.
          if (!agent.sawWorking) continue;
          agent.status = "idle";
          const notify = agent.notified ? undefined : { title: `${agent.name} finished`, level: "info" };
          const screen = await Promise.resolve(ops.readPane(agent.pane)).catch(() => "");
          const output = finishedOutput(screen);
          await send("agent.finished", agent, "the agent finished its turn", notify, output ? { output } : undefined);
          agent.notified = false;
          // A discovered agent is followed for the turn a tool asked for only.
          followed.delete(agent.id);
        } else if (state === "working") {
          agent.status = "working";
        } else if (SETTLED.has(state)) {
          agent.status = "idle";
        }
      }
    },

    /**
     * `notify_user` from `caller`: the agent its per-pane token names, or
     * undefined for the shared token. The pane is never taken from the body.
     */
    async notifyFromAgent(caller, { title, body, level } = {}) {
      if (typeof title !== "string" || !title.trim()) throw new AgentError(400, "title is required");
      const agent = caller ?? SHARED_CALLER;
      limit(agent);
      if (agents.has(agent.id)) agent.notified = true;
      const notify = { title: title.slice(0, 120), ...(typeof body === "string" && { body: body.slice(0, 2000) }), ...(["info", "warning", "error"].includes(level) && { level }) };
      await send("agent.notify", agent, notify.title, notify);
      return { status: "notified" };
    },

    /** `ask_user` called by an agent in `pane`: posts the notice, then waits like `answer`. */
    async ask(caller, { question, options } = {}) {
      if (typeof question !== "string" || !question.trim()) throw new AgentError(400, "question is required");
      const actions = askActions(options);
      const agent = caller ?? SHARED_CALLER;
      limit(agent);
      sweep();
      const reply = await postEvent({
        type: "agent.needs_input",
        payload: { agent: agent.id, name: agent.name, summary: question.slice(0, 500) },
        notify: { title: `${agent.name} asks`, body: question.slice(0, 2000), level: "warning", actions, expires_in_s: ASK_EXPIRES_S },
      });
      const noticeId = reply?.notice_id;
      if (!noticeId) throw new AgentError(502, "the POM returned no notice_id");
      questions.set(noticeId, { actions, agentId: agent.id, droppedAt: now() + (ASK_EXPIRES_S + 600) * 1000, answer: undefined, waiters: new Set() });
      return this.answer(caller, noticeId);
    },

    /**
     * Waits up to one poll for the operator's answer to `noticeId`:
     * `{status: "answered", option}`, `{status: "expired"}`, or
     * `{status: "waiting", notice_id}` (call again).
     */
    answer(caller, noticeId) {
      sweep();
      const question = questions.get(noticeId);
      if (!question || question.agentId !== (caller ?? SHARED_CALLER).id) return Promise.reject(new AgentError(404, `no question ${noticeId}`));
      const settle = () => {
        questions.delete(noticeId);
        return question.answer;
      };
      if (question.answer) return Promise.resolve(settle());
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          question.waiters.delete(waiter);
          resolve({ status: "waiting", notice_id: noticeId });
        }, askPollMs);
        const waiter = () => {
          clearTimeout(timer);
          resolve(settle());
        };
        question.waiters.add(waiter);
      });
    },

    /** `notification.answer {notice_id, action, by}` from the node. */
    deliverAnswer({ notice_id: noticeId, action } = {}) {
      const question = questions.get(noticeId);
      if (!question) return false;
      if (action === "expired") question.answer = { status: "expired" };
      else {
        const chosen = question.actions.find((entry) => entry.id === action);
        question.answer = chosen ? { status: "answered", option: chosen.label } : { status: "answered", option: String(action ?? "") };
      }
      for (const waiter of [...question.waiters]) waiter();
      return true;
    },
  };
}

/**
 * The loopback routes over the registry. `url` is a URL object, `body` the
 * parsed JSON body. Returns `{status, body}`; unknown paths are `undefined`.
 *
 * Plugin token: `GET/POST /tools/agents`, `POST /tools/agents/:id/message`,
 * `GET /tools/agents/:id/output?since=`, `POST /tools/agents/:id/focus`,
 * `DELETE /tools/agents/:id`, `POST /tools/agents/:id/model`,
 * `POST /notifications/answer`.
 * Agent token (`caller` is the agent a per-pane token names, undefined for
 * the shared token): `POST /agent-tools/notify`, `POST /agent-tools/ask`,
 * `GET /agent-tools/answer?notice_id=`, `POST /agent-tools/session {file}`
 * (pi's session file, read by `read_agent` instead of the screen).
 */
export async function routeAgents(registry, method, url, body, scope, caller) {
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const run = async (work) => {
    try {
      return { status: 200, body: await work() };
    } catch (error) {
      return { status: error instanceof AgentError ? error.status : 500, body: { error: error.message } };
    }
  };
  if (scope === "plugin") {
    if (parts[0] === "notifications" && parts[1] === "answer" && method === "POST") {
      return run(async () => ({ delivered: registry.deliverAnswer(body ?? {}) }));
    }
    if (parts[0] !== "tools" || parts[1] !== "agents") return undefined;
    const [, , id, action] = parts;
    if (!id && method === "GET") return run(() => registry.list());
    if (!id && method === "POST") return run(() => registry.start(body ?? {}));
    if (id && !action && method === "DELETE") return run(() => registry.stop(id));
    if (action === "message" && method === "POST") return run(() => registry.message(id, body?.text));
    if (action === "output" && method === "GET") {
      const since = url.searchParams.get("since");
      return run(() => registry.read(id, since === null ? undefined : Number(since)));
    }
    if (action === "focus" && method === "POST") return run(() => registry.focus(id));
    if (action === "model" && method === "POST") return run(() => registry.setModel(id, body?.model));
    return undefined;
  }
  if (scope === "agent" && parts[0] === "agent-tools") {
    if (parts[1] === "notify" && method === "POST") return run(() => registry.notifyFromAgent(caller, body ?? {}));
    if (parts[1] === "ask" && method === "POST") return run(() => registry.ask(caller, body ?? {}));
    if (parts[1] === "answer" && method === "GET") return run(() => registry.answer(caller, url.searchParams.get("notice_id")));
    if (parts[1] === "session" && method === "POST") return run(() => registry.setSession(caller, body ?? {}));
  }
  return undefined;
}

// --- The tools each harness agent gets -----------------------------------------

const TOOL_DESCRIPTIONS = {
  notify_user:
    "Tell the person running this machine something worth their attention (work finished, a result, a problem). Use it once at the end of a task you were asked to report on; do not use it for routine progress.",
  ask_user:
    "Ask the person running this machine a question with 1 to 3 short answer options, and wait for the option they pick. Returns the chosen option, or 'expired' when nobody answered in time.",
};
const TOOL_SCHEMAS = {
  notify_user: {
    type: "object",
    properties: {
      title: { type: "string", description: "One line" },
      body: { type: "string" },
      level: { type: "string", enum: ["info", "warning", "error"] },
    },
    required: ["title"],
  },
  ask_user: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
    },
    required: ["question", "options"],
  },
};
const POM_MCP_TOOLS = {
  pom_plugins: {
    description: "List the plugins on this POM node that offer tools.",
    parameters: { type: "object", properties: {} },
    name: "pom.plugins",
  },
  pom_plugin_tools: {
    description: "Describe a plugin's tools and schemas without opening it. Use pom_call to call one.",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "The plugin code from pom_plugins" } },
      required: ["code"],
    },
    name: "pom.plugin_tools",
  },
  pom_call: {
    description: "Call a POM plugin tool by its full name, such as openmausbot.list_bots.",
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string", description: "The full tool name from pom_plugin_tools" },
        arguments: { type: "object", description: "The tool arguments" },
      },
      required: ["tool"],
    },
    name: "pom.call",
  },
};

/**
 * The code shared by the pi extension and the MCP server: reads the
 * launcher's address from `endpointFile` at each call (the launcher rewrites it
 * on every start) and calls `/agent-tools/*`. `ask_user` polls until answered.
 */
export function agentToolsClientSource(endpointFile) {
  return `const ENDPOINT_FILE = ${JSON.stringify(endpointFile)};
async function harnessCall(method, path, body) {
  const { readFileSync } = await import("node:fs");
  const endpoint = JSON.parse(readFileSync(ENDPOINT_FILE, "utf8"));
  const url = endpoint.url;
  const token = process.env.HARNESS_AGENT_TOKEN || endpoint.token;
  const response = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json", "x-harness-agent-token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.error || ("HTTP " + response.status));
  return reply;
}
async function runHarnessTool(name, args) {
  if (name === "notify_user") {
    await harnessCall("POST", "/agent-tools/notify", args);
    return "The person was notified.";
  }
  let reply = await harnessCall("POST", "/agent-tools/ask", args);
  while (reply.status === "waiting") {
    reply = await harnessCall("GET", "/agent-tools/answer?notice_id=" + encodeURIComponent(reply.notice_id));
  }
  return reply.status === "expired" ? "expired" : reply.option;
}
`;
}

/** `~/.pi/agent/extensions/pom-harness-tools.ts`: notify_user and ask_user for pi. */
export function pomMcpClientSource() {
  const specs = Object.fromEntries(Object.entries(POM_MCP_TOOLS).map(([key, tool]) => [key, { name: tool.name }]));
  return `const POM_MCP_TOOL_SPECS = ${JSON.stringify(specs)};
const POM_MCP_URL = process.env.POM_MCP_URL || "";
const POM_MCP_KEY = process.env.POM_MCP_API_KEY || "";
class PomMcpClient {
  constructor() { this.sessionId = undefined; this.protocolVersion = "2025-06-18"; this.nextId = 0; this.connecting = undefined; }
  get enabled() { return Boolean(POM_MCP_URL && POM_MCP_KEY); }
  async send(message) {
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: "Bearer " + POM_MCP_KEY,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.sessionId && this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    const response = await fetch(POM_MCP_URL, { method: "POST", headers, body: JSON.stringify(message) });
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
    const body = await response.text();
    if (!response.ok) {
      const error = new Error("POM MCP HTTP " + response.status + (body ? ": " + body.slice(0, 500) : ""));
      error.status = response.status;
      throw error;
    }
    if (!body.trim()) return undefined;
    const data = body.split(/\\r?\\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
    const messages = (data.length ? data : [body]).map((text) => { try { return JSON.parse(text); } catch { return undefined; } }).filter(Boolean);
    const value = messages.find((entry) => message.id !== undefined && entry.id === message.id) ?? messages.at(-1);
    if (!value) throw new Error("POM MCP returned no JSON-RPC response");
    if (value.error) throw new Error(value.error.message || "POM MCP request failed");
    return value.result;
  }
  async initialize() {
    if (this.sessionId) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const result = await this.send({
        jsonrpc: "2.0", id: ++this.nextId, method: "initialize",
        params: { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: "pom-harness-pi", version: "1" } },
      });
      if (!this.sessionId) throw new Error("POM MCP did not return a session id");
      if (result?.protocolVersion) this.protocolVersion = result.protocolVersion;
      await this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    try { await this.connecting; } finally { this.connecting = undefined; }
  }
  async callTool(name, args) {
    if (!this.enabled) throw new Error("POM plugin tools are not configured");
    const call = () => this.send({ jsonrpc: "2.0", id: ++this.nextId, method: "tools/call", params: { name, arguments: args } });
    await this.initialize();
    try { return await call(); }
    catch (error) {
      if (!this.sessionId || ![400, 404].includes(error.status)) throw error;
      this.sessionId = undefined;
      await this.initialize();
      return call();
    }
  }
  async close() {
    if (!this.sessionId) return;
    try {
      await fetch(POM_MCP_URL, { method: "DELETE", headers: { authorization: "Bearer " + POM_MCP_KEY, "mcp-session-id": this.sessionId, "mcp-protocol-version": this.protocolVersion }, signal: AbortSignal.timeout(1500) });
    } catch {}
    this.sessionId = undefined;
  }
}
const pomMcp = new PomMcpClient();
async function pomMcpText(name, args) {
  const result = await pomMcp.callTool(name, args);
  return (result?.content || []).filter((block) => block.type === "text").map((block) => block.text).join("\\n");
}
async function runPomMcpTool(name, params) {
  const spec = POM_MCP_TOOL_SPECS[name];
  const args = name === "pom_plugin_tools" ? { code: params.code }
    : name === "pom_call" ? { tool: params.tool, arguments: params.arguments ?? {} }
      : {};
  const result = await pomMcp.callTool(spec.name, args);
  return { content: result?.content?.length ? result.content : [{ type: "text", text: "POM returned no content." }], details: {} };
}
async function pomPluginMention(event) {
  if (typeof event.text !== "string") return { action: "continue" };
  const mentions = [...new Set((event.text.match(/@([a-z][a-z0-9_-]{0,47})/gi) || []).map((match) => match.slice(1).toLowerCase()))];
  if (!pomMcp.enabled || mentions.length === 0) return { action: "continue" };
  try {
    const listing = await pomMcpText("pom.plugins", {});
    const available = new Set([...listing.matchAll(/^([a-z][a-z0-9_-]{0,47})\\s+-/gmi)].map((match) => match[1].toLowerCase()));
    const sections = [];
    for (const code of mentions.filter((mention) => available.has(mention))) {
      const described = await pomMcpText("pom.plugin_tools", { code });
      const tools = described.split(/\\n\\s*\\n/).map((block) => block.split(/\\r?\\n/).slice(0, 2).join(" - ")).filter(Boolean).slice(0, 8);
      if (tools.length) sections.push(code + ": " + tools.join("; "));
    }
    if (!sections.length) return { action: "continue" };
    return { action: "transform", text: "POM plugin tools for this request (call with pom_call):\\n" + sections.join("\\n") + "\\n\\n" + event.text, ...(event.images && { images: event.images }) };
  } catch {
    return { action: "continue" };
  }
}
`;
}

export function piExtensionSource(endpointFile) {
  const tools = Object.keys(TOOL_SCHEMAS).map((name) => `  pi.registerTool({
    name: ${JSON.stringify(name)},
    label: ${JSON.stringify(name)},
    description: ${JSON.stringify(TOOL_DESCRIPTIONS[name])},
    parameters: ${JSON.stringify(TOOL_SCHEMAS[name])},
    async execute(_id, params) {
      return { content: [{ type: "text", text: await runHarnessTool(${JSON.stringify(name)}, params) }], details: {} };
    },
  });`).join("\n");
  const pomTools = Object.entries(POM_MCP_TOOLS).map(([name, tool]) => `    pi.registerTool({
      name: ${JSON.stringify(name)},
      label: ${JSON.stringify(name)},
      description: ${JSON.stringify(tool.description)},
      parameters: ${JSON.stringify(tool.parameters)},
      async execute(_id, params) { return await runPomMcpTool(${JSON.stringify(name)}, params); },
    });`).join("\n");
  return `// Written by the POM harness plugin on every start; edits are replaced.
${agentToolsClientSource(endpointFile)}
${pomMcpClientSource()}
export default function (pi) {
${tools}
  // An agent started through the tools tells the harness where its session
  // file is, so read_agent reads the conversation instead of the screen.
  pi.on?.("session_start", async (_event, ctx) => {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (!process.env.HARNESS_AGENT_TOKEN || !file) return;
    try { await harnessCall("POST", "/agent-tools/session", { file }); } catch {}
  });
  if (pomMcp.enabled) {
${pomTools}
    pi.on("input", async (event) => pomPluginMention(event));
    pi.on("session_shutdown", async () => pomMcp.close());
  }
}
`;
}

/**
 * A stdio MCP server with notify_user and ask_user, for OpenCode (its
 * `mcp.pom-harness` entry). Newline-delimited JSON-RPC 2.0.
 */
export function mcpServerSource(endpointFile) {
  const tools = Object.keys(TOOL_SCHEMAS).map((name) => ({ name, description: TOOL_DESCRIPTIONS[name], inputSchema: TOOL_SCHEMAS[name] }));
  return `// Written by the POM harness plugin on every start; edits are replaced.
import { createInterface } from "node:readline";
${agentToolsClientSource(endpointFile)}
const TOOLS = ${JSON.stringify(tools)};
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined) return;
  if (request.method === "initialize") {
    write({ id: request.id, result: { protocolVersion: request.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pom-harness", version: "1" } } });
  } else if (request.method === "tools/list") {
    write({ id: request.id, result: { tools: TOOLS } });
  } else if (request.method === "tools/call") {
    try {
      const text = await runHarnessTool(request.params?.name, request.params?.arguments ?? {});
      write({ id: request.id, result: { content: [{ type: "text", text }] } });
    } catch (error) {
      write({ id: request.id, result: { content: [{ type: "text", text: error.message }], isError: true } });
    }
  } else if (request.method === "ping") {
    write({ id: request.id, result: {} });
  } else {
    write({ id: request.id, error: { code: -32601, message: "method not found" } });
  }
});
`;
}

/** OpenCode's config with the plugin-owned `mcp.pom-harness` entry; other entries kept. */
export function withHarnessMcp(config, command) {
  const next = { ...(config ?? {}) };
  next.mcp = { ...(next.mcp ?? {}), "pom-harness": { type: "local", command, enabled: true } };
  return next;
}
