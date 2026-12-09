import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandRunner, outputFrom, routeCommands } from "../../runtime/commands.mjs";
import { insideSessions, transcriptText } from "../../runtime/transcript.mjs";
import { createAgentRegistry } from "../../runtime/agents-api.mjs";

const windows = process.platform === "win32";
const workspace = mkdtempSync(join(tmpdir(), "harness-commands-"));

test("a quick command answers with its output and exit code", { skip: windows }, async () => {
  const runner = createCommandRunner({ workspace });
  const reply = await runner.run({ command: "pwd; echo out; echo err >&2; exit 3" });
  assert.equal(reply.status, "exited");
  assert.equal(reply.exit_code, 3);
  assert.match(reply.output, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(reply.output, /out/);
  assert.match(reply.output, /err/);
});

test("a long command keeps running and is read later with the cursor, then stopped", { skip: windows }, async () => {
  const runner = createCommandRunner({ workspace });
  const first = await runner.run({ command: "echo one; sleep 30", wait_s: 0.3 });
  assert.equal(first.status, "running");
  assert.match(first.output, /one/);
  const next = runner.read(first.id, first.cursor);
  assert.equal(next.output, "");
  assert.equal(runner.stop(first.id).status, "stopping");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.notEqual(runner.read(first.id).status, "running");
});

test("several commands run at once", { skip: windows }, async () => {
  const runner = createCommandRunner({ workspace });
  const started = Date.now();
  const replies = await Promise.all([1, 2, 3].map((n) => runner.run({ command: `sleep 0.5; echo ${n}` })));
  assert.ok(Date.now() - started < 1400);
  assert.deepEqual(replies.map((reply) => reply.output.trim()), ["1", "2", "3"]);
});

test("a relative cwd is inside the workspace and a missing folder is refused", { skip: windows }, async () => {
  mkdirSync(join(workspace, "repo"), { recursive: true });
  const runner = createCommandRunner({ workspace });
  const reply = await runner.run({ command: "pwd", cwd: "repo" });
  assert.match(reply.output.trim(), /repo$/);
  const routed = await routeCommands(runner, "POST", new URL("http://x/tools/commands"), { command: "pwd", cwd: "nope" });
  assert.equal(routed.status, 400);
  assert.equal((await routeCommands(runner, "POST", new URL("http://x/tools/commands"), {})).status, 400);
  assert.equal((await routeCommands(runner, "GET", new URL("http://x/tools/commands/cmd-99"))).status, 404);
  assert.equal(await routeCommands(runner, "GET", new URL("http://x/tools/agents")), undefined);
});

test("output is read in pieces, and output dropped from the front moves the cursor on", () => {
  const buffer = Buffer.from("abcdef");
  assert.deepEqual(outputFrom(buffer, 0, 0, 4), { output: "abcd", cursor: 4, more: true });
  assert.deepEqual(outputFrom(buffer, 0, 4, 4), { output: "ef", cursor: 6 });
  assert.deepEqual(outputFrom(buffer, 10, 2, 100), { output: "abcdef", cursor: 16, skipped: 8 });
});

const session = [
  { type: "session", id: "s" },
  { type: "model_change", modelId: "m" },
  { type: "message", message: { role: "user", content: [{ type: "text", text: "run the tests" }] } },
  { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Running them." }, { type: "toolCall", name: "bash", arguments: { command: "cargo test" } }] } },
  { type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "1 failed" }] } },
].map((entry) => JSON.stringify(entry)).join("\n");

test("a pi session renders as the conversation, without thinking, and a partial last line is skipped", () => {
  const text = transcriptText(`${session}\n{"type":"mess`);
  assert.equal(text, "## user\nrun the tests\n\n## assistant\nRunning them.\n[tool bash] {\"command\":\"cargo test\"}\n\n## tool error (bash)\n1 failed");
  assert.doesNotMatch(text, /hidden/);
});

test("only files under the sessions folder are accepted", { skip: windows }, () => {
  const root = mkdtempSync(join(tmpdir(), "harness-sessions-"));
  const sessions = join(root, "sessions");
  mkdirSync(join(sessions, "cwd"), { recursive: true });
  writeFileSync(join(sessions, "cwd", "a.jsonl"), "");
  writeFileSync(join(root, "outside.jsonl"), "");
  symlinkSync(join(root, "outside.jsonl"), join(sessions, "cwd", "link.jsonl"));
  assert.equal(insideSessions(join(sessions, "cwd", "a.jsonl"), sessions), true);
  assert.equal(insideSessions(join(root, "outside.jsonl"), sessions), false);
  assert.equal(insideSessions(join(sessions, "cwd", "link.jsonl"), sessions), false);
  assert.equal(insideSessions(join(sessions, "cwd", "a.txt"), sessions), false);
});

test("read_agent reads the session an agent reported instead of the screen", async () => {
  const files = new Map([["/s/a.jsonl", transcriptText(session)]]);
  const ops = {
    createTab: async () => ({ tab: "t1", pane: "p1" }),
    startAgent: async () => {},
    prompt: async () => {},
    readPane: async () => "screen text",
    sessionAllowed: (file) => files.has(file),
    readSession: async (file) => files.get(file),
  };
  const registry = createAgentRegistry({ ops, postEvent: async () => {}, newToken: () => "agent-token" });
  const { id } = await registry.start({ kind: "pi", task: "x" });
  await registry.whenStarted(id);
  assert.deepEqual(await registry.read(id), { status: "working", source: "screen", output: "screen text", cursor: 1 });
  const caller = registry.agentForToken("agent-token");
  assert.throws(() => registry.setSession(undefined, { file: "/s/a.jsonl" }), /only an agent/);
  assert.throws(() => registry.setSession(caller, { file: "/etc/passwd" }), /not a session file/);
  registry.setSession(caller, { file: "/s/a.jsonl" });
  const read = await registry.read(id);
  assert.equal(read.source, "session");
  assert.match(read.output, /## user\nrun the tests/);
  const after = await registry.read(id, read.cursor);
  assert.equal(after.output, "");
});
