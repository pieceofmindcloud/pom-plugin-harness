import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentRegistry,
  discoverAgentTabs,
  finishedOutput,
  mcpServerSource,
  outputSince,
  redactTokens,
  tokenSetup,
  piExtensionSource,
  routeAgents,
  withHarnessMcp,
} from "../../runtime/agents-api.mjs";

function fakeHerdr() {
  const calls = [];
  const panes = new Map();
  const tokens = new Map();
  let next = 0;
  return {
    calls,
    panes,
    tokens,
    ops: {
      async createTab(label) {
        next += 1;
        calls.push(["createTab", label]);
        panes.set(`p${next}`, "");
        return { tab: `t${next}`, pane: `p${next}` };
      },
      async startAgent(kind, name, pane, token) {
        calls.push(["startAgent", kind, name, pane]);
        tokens.set(pane, token);
      },
      async prompt(pane, text) {
        calls.push(["prompt", pane, text]);
        panes.set(pane, `${panes.get(pane)}> ${text}\n`);
      },
      async readPane(pane) {
        return panes.get(pane);
      },
      async focusTab(tab) {
        calls.push(["focusTab", tab]);
      },
      async sendTabText(pane, text) {
        calls.push(["sendTabText", pane, text]);
        panes.set(pane, `${panes.get(pane)}${text}\n`);
      },
      async paneInfo(pane) {
        calls.push(["paneInfo", pane]);
        return { process_info: { foreground_processes: [{ argv0: "goose" }] } };
      },
      async closeTab(tab) {
        calls.push(["closeTab", tab]);
      },
    },
  };
}

function setup(options = {}) {
  const herdr = fakeHerdr();
  const events = [];
  let notice = 0;
  const registry = createAgentRegistry({
    ops: herdr.ops,
    postEvent: async (event) => {
      events.push(event);
      if (event.notify) {
        notice += 1;
        return { notice_id: `n${notice}` };
      }
      return {};
    },
    ...options,
  });
  return { herdr, events, registry };
}

test("start then read returns the pane output", async () => {
  const { herdr, registry } = setup();
  const started = await registry.start({ kind: "pi", task: "fix the tests", name: "fixer" });
  assert.equal(started.name, "fixer");
  assert.equal(started.status, "starting");
  assert.deepEqual(await registry.read(started.id), { status: "starting", output: "", cursor: 0 });
  await registry.whenStarted(started.id);
  assert.deepEqual(herdr.calls.slice(0, 2), [["createTab", "fixer"], ["startAgent", "pi", started.id, "p1"]]);
  herdr.panes.set("p1", "line one\nline two\n");
  const first = await registry.read(started.id);
  assert.deepEqual(first, { status: "working", source: "screen", output: "line one\nline two", cursor: 2 });
  herdr.panes.set("p1", "line one\nline two\nline three\n");
  assert.equal((await registry.read(started.id, first.cursor)).output, "line three");
  assert.deepEqual(registry.list().agents.map((agent) => agent.id), [started.id]);
  await assert.rejects(registry.start({ kind: "vim", task: "x" }), /kind must be/);
});

test("herdr discovery includes external pi, opencode, goose and later agent tabs", () => {
  const discovered = discoverAgentTabs({
    workspaceId: "w1",
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", label: "pi" },
      { tab_id: "w1:t2", workspace_id: "w1", label: "opencode" },
      { tab_id: "w1:t3", workspace_id: "w1", label: "goose" },
      { tab_id: "w1:t4", workspace_id: "w1", label: "review" },
      { tab_id: "w2:t1", workspace_id: "w2", label: "other" },
    ],
    panes: [
      { pane_id: "w1:p1", tab_id: "w1:t1" },
      { pane_id: "w1:p2", tab_id: "w1:t2" },
      { pane_id: "w1:p3", tab_id: "w1:t3" },
      { pane_id: "w1:p4", tab_id: "w1:t4" },
      { pane_id: "w2:p1", tab_id: "w2:t1" },
    ],
    agents: [
      { pane_id: "w1:p1", name: "pi", kind: "pi", status: "idle" },
      { pane_id: "w1:p2", name: "opencode", kind: "opencode", agent_status: "working" },
      { pane_id: "w1:p4", name: "reviewer", kind: "claude", state: "blocked" },
      { pane_id: "w2:p1", name: "outside", kind: "pi", status: "working" },
    ],
  });
  assert.deepEqual(discovered.map(({ id, kind, name, status }) => ({ id, kind, name, status })), [
    { id: "w1:p1", kind: "pi", name: "pi", status: "idle" },
    { id: "w1:p2", kind: "opencode", name: "opencode", status: "working" },
    { id: "w1:p3", kind: "goose", name: "goose", status: "unknown" },
    { id: "w1:p4", kind: "claude", name: "reviewer", status: "blocked" },
  ]);
});

test("external tabs can be listed, read, messaged, focused and stopped", async () => {
  const { herdr, registry } = setup();
  registry.syncExternalAgents([
    { id: "w1:p1", name: "pi", kind: "pi", status: "idle", pane: "p1", tab: "t1" },
    { id: "w1:p2", name: "goose", kind: "goose", status: "unknown", pane: "p2", tab: "t2" },
  ]);
  assert.deepEqual(registry.list().agents.map((agent) => agent.id), ["w1:p1", "w1:p2"]);
  await registry.message("w1:p1", "continue the work");
  assert.deepEqual(herdr.calls.at(-1), ["prompt", "p1", "continue the work"]);
  await registry.message("w1:p2", "look for a fix");
  assert.deepEqual(herdr.calls.at(-1), ["sendTabText", "p2", "look for a fix"]);
  herdr.panes.set("p1", "first line\nsecond line\n");
  assert.deepEqual(await registry.read("w1:p1", 1), { status: "working", source: "screen", output: "second line", cursor: 2 });
  await registry.focus("w1:p2");
  assert.deepEqual(herdr.calls.at(-1), ["focusTab", "t2"]);
  await registry.stop("w1:p2");
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t2"]);
  assert.deepEqual(registry.list().agents.map((agent) => agent.id), ["w1:p1"]);
});

test("messages to a discovered Goose tab require Goose to be foreground", async () => {
  const { herdr, registry } = setup();
  herdr.ops.paneInfo = async (pane) => {
    herdr.calls.push(["paneInfo", pane]);
    return { process_info: { foreground_processes: [{ argv0: "bash" }] } };
  };
  registry.syncExternalAgents([
    { id: "w1:p2", name: "goose", kind: "goose", status: "unknown", pane: "p2", tab: "t2" },
  ]);
  await assert.rejects(registry.message("w1:p2", "unsafe input"), (error) => error.status === 409);
  assert.deepEqual(herdr.calls, [["paneInfo", "p2"]]);
});

test("a managed start hides its duplicate discovered tab", async () => {
  const { registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  registry.syncExternalAgents([{ id: "p1", name: "fixer", kind: "pi", status: "working", pane: "p1", tab: "t1" }]);
  assert.deepEqual(registry.list().agents.map((agent) => agent.id), [id]);
});

test("send_message writes to the agent pane", async () => {
  const { herdr, registry } = setup();
  const { id } = await registry.start({ kind: "opencode", task: "first" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.message(id, "now the docs");
  assert.deepEqual(herdr.calls.at(-1), ["prompt", "p1", "now the docs"]);
  await registry.focus(id);
  assert.deepEqual(herdr.calls.at(-1), ["focusTab", "t1"]);
});

test("stop removes the agent", async () => {
  const { herdr, registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.stop(id);
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t1"]);
  assert.deepEqual(registry.list(), { agents: [] });
  await assert.rejects(registry.read(id), /no agent/);
});

test("an exit posts agent.finished", async () => {
  const { events, registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map());
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "agent.finished");
  assert.deepEqual(events[0].payload, { agent: id, name: "pi-1", summary: "the agent exited", closed_by: "agent" });
  assert.ok(events[0].notify);
});

test("a tab the person closed in herdr says so", async () => {
  const { herdr, events, registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "working"]]));
  herdr.ops.paneInfo = async () => {
    throw new Error("pane not found");
  };
  await registry.observe(new Map());
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "agent.finished");
  assert.equal(events[0].payload.agent, id);
  assert.equal(events[0].payload.closed_by, "person");
});

test("stop_agent posts agent.stopped closed by a tool, with no notice", async () => {
  const { events, registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  await registry.stop(id);
  assert.equal(events.at(-1).type, "agent.stopped");
  assert.equal(events.at(-1).payload.closed_by, "tool");
  assert.equal(events.at(-1).notify, undefined);
});

test("a finished turn carries the end of the agent's screen", async () => {
  const { herdr, events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  herdr.ops.readPane = async () => "\n Último commit: ae3d9c2\n\n── ⠼ Working ──\n────────\n Ele adicionou closed_by aos eventos.\nHARNESS_AGENT_TOKEN=abc\n";
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.at(-1).type, "agent.finished");
  assert.equal(events.at(-1).payload.output, " Último commit: ae3d9c2\n── ⠼ Working ──\n Ele adicionou closed_by aos eventos.\nHARNESS_AGENT_TOKEN=[redacted]");
});

test("finishedOutput keeps the last lines within its size", () => {
  const long = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
  const tail = finishedOutput(long).split("\n");
  assert.equal(tail.length, 40);
  assert.equal(tail.at(-1), "line 99");
  assert.ok(finishedOutput("x".repeat(5000)).length <= 3000);
});

test("a finished turn notifies only when the agent did not call notify_user", async () => {
  const { herdr, events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.at(-1).type, "agent.finished");
  assert.ok(events.at(-1).notify);
  await registry.message("pi-1", "again");
  await registry.notifyFromAgent(registry.agentForToken(herdr.tokens.get("p1")), { title: "done" });
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.at(-1).type, "agent.finished");
  assert.equal(events.at(-1).notify, undefined);
});

test("needs_input carries notify", async () => {
  const { events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "blocked"]]));
  assert.equal(events[0].type, "agent.needs_input");
  assert.equal(events[0].notify.level, "warning");
});

test("a failed start posts agent.failed with notify", async () => {
  const { herdr, events, registry } = setup();
  herdr.ops.startAgent = async () => {
    throw new Error("agent_not_ready");
  };
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  assert.match((await registry.read(id)).output, /agent_not_ready/);
  assert.equal(events[0].type, "agent.failed");
  assert.equal(events[0].notify.level, "error");
});

test("ask_user returns the option the operator clicked", async () => {
  const { events, registry } = setup();
  const pending = registry.ask(undefined, { question: "Merge it?", options: ["Yes", "No"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events[0].type, "agent.needs_input");
  assert.deepEqual(events[0].notify.actions, [{ id: "opt_1", label: "Yes" }, { id: "opt_2", label: "No" }]);
  assert.equal(registry.deliverAnswer({ notice_id: "n1", action: "opt_2", by: "admin" }), true);
  assert.deepEqual(await pending, { status: "answered", option: "No" });
});

test("ask_user returns expired after the notice expires", async () => {
  const { registry } = setup();
  const pending = registry.ask(undefined, { question: "Go?", options: ["Go"] });
  await new Promise((resolve) => setImmediate(resolve));
  registry.deliverAnswer({ notice_id: "n1", action: "expired" });
  assert.deepEqual(await pending, { status: "expired" });
});

test("ask_user answers waiting after one poll, then the answer on the next call", async () => {
  const { registry } = setup({ askPollMs: 20 });
  const first = await registry.ask(undefined, { question: "Go?", options: ["Go"] });
  assert.deepEqual(first, { status: "waiting", notice_id: "n1" });
  registry.deliverAnswer({ notice_id: "n1", action: "opt_1" });
  assert.deepEqual(await registry.answer(undefined, "n1"), { status: "answered", option: "Go" });
});

test("routes map to the registry and keep the two tokens apart", async () => {
  const { registry } = setup();
  const url = (path) => new URL(path, "http://launcher.invalid");
  const started = await routeAgents(registry, "POST", url("/tools/agents"), { kind: "pi", task: "x" }, "plugin");
  assert.equal(started.status, 200);
  assert.equal((await routeAgents(registry, "GET", url("/tools/agents/pi-1/output?since=0"), undefined, "plugin")).status, 200);
  assert.equal((await routeAgents(registry, "GET", url("/tools/agents/nope/output"), undefined, "plugin")).status, 404);
  assert.equal(await routeAgents(registry, "POST", url("/agent-tools/notify"), { title: "x" }, "plugin"), undefined);
  assert.equal(await routeAgents(registry, "GET", url("/tools/agents"), undefined, "agent"), undefined);
  assert.equal((await routeAgents(registry, "DELETE", url("/tools/agents/pi-1"), undefined, "plugin")).body.status, "stopped");
});

test("output since a cursor past the end starts over", () => {
  assert.deepEqual(outputSince("a\nb", 5), { output: "a\nb", cursor: 2 });
  assert.deepEqual(outputSince("", 0), { output: "", cursor: 0 });
});

test("opencode gets the plugin-owned mcp entry and keeps the others", () => {
  const next = withHarnessMcp({ mcp: { mine: { type: "local", command: ["x"] } }, model: "m" }, ["node", "/s.mjs"]);
  assert.deepEqual(next.mcp.mine, { type: "local", command: ["x"] });
  assert.deepEqual(next.mcp["pom-harness"], { type: "local", command: ["node", "/s.mjs"], enabled: true });
  assert.equal(next.model, "m");
});

/** A launcher stand-in serving the agent routes over HTTP, as the real one does. */
async function agentServer(registry) {
  const token = "agent-secret";
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const caller = registry.agentForToken(request.headers["x-harness-agent-token"]);
    if (!caller && request.headers["x-harness-agent-token"] !== token) return response.writeHead(401).end();
    const reply = await routeAgents(registry, request.method, new URL(request.url, "http://x"), raw ? JSON.parse(raw) : undefined, "agent", caller);
    response.writeHead(reply?.status ?? 404, { "content-type": "application/json" }).end(JSON.stringify(reply?.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "harness-agent-tools-"));
  const endpoint = join(dir, "agent-tools.json");
  writeFileSync(endpoint, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token }));
  return { server, dir, endpoint };
}

test("notify_user from an agent posts an event with notify", async () => {
  const { herdr, events, registry } = setup();
  await registry.start({ kind: "opencode", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  const { server, dir, endpoint } = await agentServer(registry);
  const script = join(dir, "mcp.mjs");
  writeFileSync(script, mcpServerSource(endpoint));
  const child = spawn(process.execPath, [script], { env: { ...process.env, HERDR_PANE_ID: "p9", HARNESS_AGENT_TOKEN: herdr.tokens.get("p1") }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let index; (index = buffer.indexOf("\n")) >= 0; ) {
      replies.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const until = async (count) => {
    while (replies.length < count) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
  await until(1);
  assert.deepEqual(replies[0].result.tools.map((tool) => tool.name), ["notify_user", "ask_user"]);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "notify_user", arguments: { title: "Tests pass", level: "info" } } })}\n`);
  await until(2);
  child.kill();
  server.close();
  assert.equal(replies[1].result.content[0].text, "The person was notified.");
  assert.equal(events.at(-1).type, "agent.notify");
  assert.deepEqual(events.at(-1).notify, { title: "Tests pass", level: "info" });
  assert.equal(events.at(-1).payload.agent, "opencode-1");
});

test("the pi extension registers both tools and ask_user waits for the answer", async () => {
  const { registry } = setup();
  const { server, endpoint } = await agentServer(registry);
  const source = piExtensionSource(endpoint);
  const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  const tools = {};
  module.default({ registerTool: (tool) => (tools[tool.name] = tool) });
  assert.deepEqual(Object.keys(tools), ["notify_user", "ask_user"]);
  assert.equal(tools.ask_user.parameters.required[1], "options");
  const pending = tools.ask_user.execute("call", { question: "Ship?", options: ["Yes", "Later"] });
  while (!registry.deliverAnswer({ notice_id: "n1", action: "opt_1" })) await new Promise((resolve) => setTimeout(resolve, 10));
  const result = await pending;
  server.close();
  assert.equal(result.content[0].text, "Yes");
});

test("pi exposes dynamic POM plugin tools and adds tools for @plugin mentions", async () => {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: request.method, headers: request.headers, body });
    if (request.method === "DELETE") return response.writeHead(200).end();
    if (body?.method === "initialize") {
      return response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "pom-session" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }));
    }
    if (body?.method === "notifications/initialized") return response.writeHead(202).end();
    if (body?.method === "tools/call") {
      const { name, arguments: args } = body.params;
      const text = name === "pom.plugins"
        ? "openmausbot - Talk to the bot team (6 tools)"
        : name === "pom.plugin_tools"
          ? "openmausbot.list_bots\nLists the bots.\ninput schema:\n{\\\"type\\\":\\\"object\\\"}"
          : JSON.stringify({ name, args });
      const reply = { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } };
      return response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "pom-session" })
        .end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previousUrl = process.env.POM_MCP_URL;
  const previousKey = process.env.POM_MCP_API_KEY;
  process.env.POM_MCP_URL = `http://127.0.0.1:${server.address().port}/mcp`;
  process.env.POM_MCP_API_KEY = "plugin-tools-key";
  try {
    const source = piExtensionSource(join(tmpdir(), "agent-tools.json"));
    const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
    const tools = {};
    const handlers = {};
    module.default({
      registerTool: (tool) => (tools[tool.name] = tool),
      on: (event, handler) => (handlers[event] = handler),
    });
    assert.ok(tools.pom_plugins && tools.pom_plugin_tools && tools.pom_call);
    const input = await handlers.input({ type: "input", text: "Use @openmausbot to list bots" });
    assert.equal(input.action, "transform");
    assert.match(input.text, /openmausbot\.list_bots - Lists the bots/);
    const called = await tools.pom_call.execute("call", { tool: "openmausbot.list_bots", arguments: {} });
    assert.match(called.content[0].text, /openmausbot\.list_bots/);
    assert.equal(requests[0].body.method, "initialize");
    assert.equal(requests.every((request) => request.headers.authorization === "Bearer plugin-tools-key"), true);
    assert.equal(requests.find((request) => request.body?.method === "tools/call").body.params.name, "pom.plugins");
    assert.equal(requests.some((request) => request.body?.method === "tools/call" && request.body.params.name === "pom.plugin_tools"), true);
    assert.equal(requests.at(-1).headers["mcp-session-id"], "pom-session");
    await handlers.session_shutdown();
  } finally {
    if (previousUrl === undefined) delete process.env.POM_MCP_URL; else process.env.POM_MCP_URL = previousUrl;
    if (previousKey === undefined) delete process.env.POM_MCP_API_KEY; else process.env.POM_MCP_API_KEY = previousKey;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a settle right after a prompt is not a finished turn until herdr saw it working", async () => {
  const { events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.length, 0);
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.at(-1).type, "agent.finished");
  await registry.message("pi-1", "more");
  const count = events.length;
  await registry.observe(new Map([["p1", "idle"]]));
  assert.equal(events.length, count);
});

test("a pane blocked on ask_user does not post a second notice", async () => {
  const { herdr, events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  const caller = registry.agentForToken(herdr.tokens.get("p1"));
  const pending = registry.ask(caller, { question: "Go?", options: ["Go"] });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "blocked"]]));
  assert.equal(events.filter((event) => event.type === "agent.needs_input").length, 1);
  registry.deliverAnswer({ notice_id: "n1", action: "opt_1" });
  await pending;
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "blocked"]]));
  assert.equal(events.filter((event) => event.type === "agent.needs_input").length, 2);
});

test("the caller is the agent its per-pane token names, never the body", async () => {
  const { herdr, events, registry } = setup();
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.start({ kind: "opencode", task: "y" });
  await new Promise((resolve) => setImmediate(resolve));
  const url = new URL("http://x/agent-tools/notify");
  const caller = registry.agentForToken(herdr.tokens.get("p2"));
  assert.equal(caller.id, "opencode-2");
  assert.equal(registry.agentForToken("forged"), undefined);
  await routeAgents(registry, "POST", url, { title: "hi", pane: "p1" }, "agent", caller);
  assert.equal(events.at(-1).payload.agent, "opencode-2");
  // Another agent cannot collect this agent's answer.
  const pending = registry.ask(caller, { question: "Go?", options: ["Go"] });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(registry.answer(registry.agentForToken(herdr.tokens.get("p1")), "n2"), /no question/);
  assert.equal(registry.deliverAnswer({ notice_id: "n2", action: "opt_1" }), true);
  await pending;
});

test("notify_user and ask_user are limited to six calls a minute per agent", async () => {
  let clock = 0;
  const { herdr, registry } = setup({ now: () => clock });
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  const caller = registry.agentForToken(herdr.tokens.get("p1"));
  for (let index = 0; index < 6; index += 1) await registry.notifyFromAgent(caller, { title: "t" });
  const url = new URL("http://x/agent-tools/notify");
  assert.equal((await routeAgents(registry, "POST", url, { title: "t" }, "agent", caller)).status, 429);
  assert.equal((await routeAgents(registry, "POST", url, { title: "t" }, "agent", undefined)).status, 200);
  clock += 61_000;
  assert.equal((await routeAgents(registry, "POST", url, { title: "t" }, "agent", caller)).status, 200);
});

test("a question nobody collects is dropped ten minutes after its notice expires", async () => {
  let clock = 0;
  const { registry } = setup({ now: () => clock, askPollMs: 5 });
  assert.equal((await registry.ask(undefined, { question: "Go?", options: ["Go"] })).status, "waiting");
  clock += (3600 + 601) * 1000;
  await assert.rejects(registry.answer(undefined, "n1"), /no question/);
});

test("start_agent fails before the node's time limit when herdr hangs", async () => {
  const { herdr, events, registry } = setup({ startDeadlineMs: 20 });
  herdr.ops.startAgent = () => new Promise(() => {});
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  assert.match((await registry.read(id)).output, /no answer from herdr/);
  assert.equal(events[0].type, "agent.failed");
});

test("an exited agent reads cleanly and a non-zero exit posts agent.failed", async () => {
  const { herdr, events, registry } = setup();
  herdr.ops.exitCode = async (pane) => (pane === "p2" ? 3 : 0);
  await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.start({ kind: "pi", task: "y" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.observe(new Map([["p1", "working"], ["p2", "working"]]));
  await registry.observe(new Map());
  assert.deepEqual(await registry.read("pi-1", 4), { status: "exited", output: "the agent exited", cursor: 4 });
  assert.equal(events.find((event) => event.payload.agent === "pi-2").type, "agent.failed");
  await assert.rejects(registry.message("pi-1", "x"), /exited/);
});

test("start_agent answers at once and a stop while starting closes the tab later", async () => {
  const { herdr, registry } = setup();
  let release;
  herdr.ops.createTab = () => new Promise((resolve) => (release = () => resolve({ tab: "t7", pane: "p7" })));
  const started = await registry.start({ kind: "pi", task: "x" });
  assert.equal(started.status, "starting");
  await assert.rejects(registry.message(started.id, "hi"), /starting/);
  const done = registry.whenStarted(started.id);
  await registry.stop(started.id);
  release();
  await done;
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t7"]);
});

test("a start past its deadline is cancelled: no agent is started and its tab is closed", async () => {
  const { herdr, events, registry } = setup({ startDeadlineMs: 20 });
  let release;
  herdr.ops.createTab = () => new Promise((resolve) => (release = () => resolve({ tab: "t5", pane: "p5" })));
  const { id } = await registry.start({ kind: "pi", task: "x" });
  const started = registry.whenStarted(id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await started;
  release();
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(herdr.calls.some((call) => call[0] === "startAgent"), false);
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t5"]);
  assert.equal(events.filter((event) => event.type === "agent.failed").length, 1);
});

test("a stopped start posts no agent.failed and stops before the agent starts", async () => {
  const { herdr, events, registry } = setup({ startDeadlineMs: 20 });
  let release;
  herdr.ops.createTab = () => new Promise((resolve) => (release = () => resolve({ tab: "t6", pane: "p6" })));
  const { id } = await registry.start({ kind: "pi", task: "x" });
  const started = registry.whenStarted(id);
  await registry.stop(id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await started;
  release();
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(herdr.calls.some((call) => call[0] === "startAgent"), false);
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t6"]);
  assert.deepEqual(events.map((event) => event.type), ["agent.stopped"]);
});

test("read_agent never shows an agent token", async () => {
  const { herdr, registry } = setup();
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  herdr.panes.set("p1", "$ env\nHARNESS_AGENT_TOKEN=abc123 HOME=/h\n");
  assert.equal((await registry.read(id)).output, "$ env\nHARNESS_AGENT_TOKEN=[redacted] HOME=/h");
  assert.equal(redactTokens("x HARNESS_AGENT_TOKEN='q'"), "x HARNESS_AGENT_TOKEN=[redacted]");
});

test("the token file path is quoted for each shell, quotes included", () => {
  const posix = tokenSetup("/d/it's/a.txt", "tok", false);
  assert.equal(posix.content, "tok\n");
  assert.equal(posix.command, "HARNESS_AGENT_TOKEN=$(cat '/d/it'\\''s/a.txt'); export HARNESS_AGENT_TOKEN; rm -f '/d/it'\\''s/a.txt'; clear");
  const windows = tokenSetup("C:\\it's\\a.txt", "tok", true);
  assert.equal(windows.command, "$env:HARNESS_AGENT_TOKEN=(Get-Content -LiteralPath 'C:\\it''s\\a.txt' -Raw).Trim(); Remove-Item -LiteralPath 'C:\\it''s\\a.txt' -Force; Clear-Host");
  assert.doesNotMatch(windows.command + posix.command, /tok/);
});

test("the POSIX token command loads the token and deletes the file", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync, mkdirSync } = await import("node:fs");
  const dir = join(mkdtempSync(join(tmpdir(), "harness-token-")), "it's here");
  mkdirSync(dir);
  const file = join(dir, "t.txt");
  const setup = tokenSetup(file, "s3cret", false);
  writeFileSync(file, setup.content);
  const out = execFileSync("/bin/sh", ["-c", `${setup.command.replace("; clear", "")}; printf %s "$HARNESS_AGENT_TOKEN"`]).toString();
  assert.equal(out, "s3cret");
  assert.equal(existsSync(file), false);
});

test("a stop while starting closes an existing tab at once and drops the token file", async () => {
  const { herdr, registry } = setup({ startDeadlineMs: 30 });
  const cancelled = [];
  herdr.ops.cancelStart = (pane) => cancelled.push(pane);
  herdr.ops.startAgent = () => new Promise(() => {});
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await new Promise((resolve) => setImmediate(resolve));
  await registry.stop(id);
  assert.deepEqual(herdr.calls.at(-1), ["closeTab", "t1"]);
  assert.deepEqual(cancelled, ["p1"]);
});

test("discoverAgentTabs reads herdr's agent field as the kind", async () => {
  const { discoverAgentTabs } = await import("../../runtime/agents-api.mjs");
  const found = discoverAgentTabs({
    workspaceId: "w5",
    tabs: [{ tab_id: "w5:t8", label: "pi-notificacao", workspace_id: "w5" }],
    panes: [{ pane_id: "w5:p8", tab_id: "w5:t8" }],
    agents: [{ agent: "pi", agent_status: "done", name: "pi-1", pane_id: "w5:p8" }],
  });
  assert.deepEqual(found.map(({ id, kind, name, status }) => ({ id, kind, name, status })), [{ id: "w5:p8", kind: "pi", name: "pi-1", status: "done" }]);
});

const POM_MODELS = [
  { id: "Qwen3.8-Flash", contextWindow: 200000, maxTokens: 32768, vision: true },
  { id: "deepseek-v4-pro@deepseek", vision: false },
];

test("start_agent with a model switches pi before the task", async () => {
  const { herdr, registry } = setup({ models: () => POM_MODELS });
  const { id } = await registry.start({ kind: "pi", task: "last commit?", model: "deepseek-v4-pro@deepseek" });
  await registry.whenStarted(id);
  assert.deepEqual(herdr.calls.filter(([op]) => op === "prompt"), [
    ["prompt", "p1", "/model pom/deepseek-v4-pro@deepseek"],
    ["prompt", "p1", "last commit?"],
  ]);
  await assert.rejects(registry.start({ kind: "pi", task: "x", model: "gpt-9@openai" }), /no model gpt-9@openai/);
  await assert.rejects(registry.start({ kind: "opencode", task: "x", model: "Qwen3.8-Flash" }), /only a pi agent/);
});

test("set_model switches an idle pi agent and refuses a busy one", async () => {
  const { herdr, registry } = setup({ models: () => POM_MODELS });
  const { id } = await registry.start({ kind: "pi", task: "first" });
  await registry.whenStarted(id);
  await assert.rejects(registry.setModel(id, "Qwen3.8-Flash"), /is working/);
  await registry.observe(new Map([["p1", "working"]]));
  await registry.observe(new Map([["p1", "idle"]]));
  assert.deepEqual(await registry.setModel(id, " Qwen3.8-Flash "), { status: "model_changed", agent: id, model: "Qwen3.8-Flash" });
  assert.deepEqual(herdr.calls.at(-1), ["prompt", "p1", "/model pom/Qwen3.8-Flash"]);
  await assert.rejects(registry.setModel(id, "nope"), (error) => error.status === 404);
  await assert.rejects(registry.setModel(id, ""), (error) => error.status === 400);
  const other = await registry.start({ kind: "opencode", task: "x" });
  await registry.whenStarted(other.id);
  await assert.rejects(registry.setModel(other.id, "Qwen3.8-Flash"), (error) => error.status === 409);
});

test("the model routes reach the registry", async () => {
  const { registry } = setup({ models: () => POM_MODELS });
  const url = (path) => new URL(path, "http://launcher.invalid");
  await routeAgents(registry, "POST", url("/tools/agents"), { kind: "pi", task: "x" }, "plugin");
  const busy = await routeAgents(registry, "POST", url("/tools/agents/pi-1/model"), { model: "Qwen3.8-Flash" }, "plugin");
  assert.equal(busy.status, 409);
});

test("a discovered agent a tool messaged posts agent.finished when that turn ends", async () => {
  const { herdr, events, registry } = setup();
  const snapshot = (status) => registry.syncExternalAgents([{ id: "p7", name: "pi", kind: "pi", status, pane: "p7", tab: "t7" }]);
  snapshot("idle");
  // A turn the person started in the tab is not followed.
  await registry.observe(new Map([["p7", "working"]]));
  await registry.observe(new Map([["p7", "idle"]]));
  assert.equal(events.length, 0);
  await registry.message("p7", "status?");
  assert.deepEqual(herdr.calls.at(-1), ["prompt", "p7", "status?"]);
  // herdr may still report the previous idle right after the prompt.
  snapshot("idle");
  await registry.observe(new Map([["p7", "idle"]]));
  snapshot("working");
  await registry.observe(new Map([["p7", "working"]]));
  assert.equal(events.length, 0);
  snapshot("idle");
  await registry.observe(new Map([["p7", "idle"]]));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "agent.finished");
  assert.equal(events[0].payload.agent, "p7");
  // The next turn is followed only if a tool asks again.
  snapshot("idle");
  await registry.observe(new Map([["p7", "working"]]));
  await registry.observe(new Map([["p7", "idle"]]));
  assert.equal(events.length, 1);
});

test("a discovered agent a tool messaged posts agent.needs_input", async () => {
  const { events, registry } = setup();
  registry.syncExternalAgents([{ id: "p7", name: "pi", kind: "pi", status: "idle", pane: "p7", tab: "t7" }]);
  await registry.message("p7", "go");
  await registry.observe(new Map([["p7", "blocked"]]));
  assert.equal(events.at(-1).type, "agent.needs_input");
  assert.equal(events.at(-1).payload.agent, "p7");
});
