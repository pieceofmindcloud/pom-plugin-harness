// Shell commands for the MCP tools (`run_command`, `read_command`,
// `stop_command`): a bot runs `git status` or `cargo check` on the machine the
// harness runs on without opening a coding agent for it.
//
// A tool call answers within 10 s, so `run` waits at most `MAX_WAIT_MS` for
// the command; one still running keeps going in the background and its output
// is read with `read` (a byte cursor, like `read_agent`'s line cursor). Several
// commands run at once, one per call; the last `KEEP` are remembered.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const MAX_WAIT_MS = 7_000;
const DEFAULT_WAIT_MS = 5_000;
/** The output kept per command; older output is dropped from the front. */
export const MAX_OUTPUT_BYTES = 1 << 20;
/** The output one reply carries; the rest is read with the cursor. */
export const MAX_REPLY_BYTES = 64 * 1024;
/** A command not finished after this long is killed. */
export const MAX_RUN_MS = 2 * 60 * 60 * 1000;
const KEEP = 50;

export class CommandError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The shell that runs one command line. */
export function shellFor(command, windows = process.platform === "win32") {
  return windows
    ? { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] }
    : { file: "/bin/bash", args: ["-lc", command] };
}

/**
 * The output of a command from byte `since` on, at most `MAX_REPLY_BYTES`;
 * `cursor` is where the next read starts. Output dropped from the front of a
 * long command moves `dropped` on, and a cursor behind it starts there.
 */
export function outputFrom(buffer, dropped, since, limit = MAX_REPLY_BYTES) {
  const end = dropped + buffer.length;
  const from = Number.isInteger(since) && since >= dropped && since <= end ? since : since > end ? end : dropped;
  const to = Math.min(end, from + limit);
  return {
    output: buffer.subarray(from - dropped, to - dropped).toString("utf8"),
    cursor: to,
    ...(to < end && { more: true }),
    ...(Number.isInteger(since) && since < dropped && { skipped: dropped - since }),
  };
}

export function createCommandRunner({ workspace, env = process.env, windows = process.platform === "win32", spawnImpl = spawn, now = () => Date.now(), log = () => {} }) {
  const commands = new Map();
  let counter = 0;

  const get = (id) => {
    const command = commands.get(String(id ?? ""));
    if (!command) throw new CommandError(404, `no command ${id}`);
    return command;
  };
  const describe = (command, since) => ({
    id: command.id,
    status: command.status,
    ...(command.exitCode !== undefined && { exit_code: command.exitCode }),
    ...(command.signal && { signal: command.signal }),
    cwd: command.cwd,
    ...outputFrom(command.buffer, command.dropped, since),
  });
  const append = (command, chunk) => {
    command.buffer = Buffer.concat([command.buffer, chunk]);
    const over = command.buffer.length - MAX_OUTPUT_BYTES;
    if (over > 0) {
      command.buffer = command.buffer.subarray(over);
      command.dropped += over;
    }
  };
  const forget = () => {
    const finished = [...commands.values()].filter((command) => command.status !== "running");
    for (const command of finished.slice(0, Math.max(0, commands.size - KEEP))) commands.delete(command.id);
  };
  const kill = (command) => {
    if (command.status !== "running") return;
    try {
      // The shell leads its own process group: the whole tree goes.
      if (!windows && command.child.pid) process.kill(-command.child.pid, "SIGTERM");
      else command.child.kill();
    } catch {
      command.child.kill();
    }
  };

  return {
    list() {
      return {
        commands: [...commands.values()].map((command) => ({
          id: command.id,
          command: command.command,
          status: command.status,
          ...(command.exitCode !== undefined && { exit_code: command.exitCode }),
          started_at: new Date(command.startedAt).toISOString(),
        })),
      };
    },

    async run({ command, cwd, wait_s } = {}) {
      if (typeof command !== "string" || !command.trim()) throw new CommandError(400, "command is required");
      const dir = cwd === undefined || cwd === "" ? workspace : isAbsolute(String(cwd)) ? String(cwd) : resolve(workspace, String(cwd));
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new CommandError(400, `no folder ${dir}`);
      const waitMs = Number.isFinite(Number(wait_s)) && wait_s !== null ? Math.min(MAX_WAIT_MS, Math.max(0, Number(wait_s) * 1000)) : DEFAULT_WAIT_MS;
      counter += 1;
      const id = `cmd-${counter}`;
      const { file, args } = shellFor(command, windows);
      let child;
      try {
        child = spawnImpl(file, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], detached: !windows, windowsHide: true });
      } catch (error) {
        throw new CommandError(500, `could not start the command: ${error.message}`);
      }
      const entry = { id, command, cwd: dir, child, status: "running", buffer: Buffer.alloc(0), dropped: 0, startedAt: now() };
      commands.set(id, entry);
      forget();
      let settle;
      const finished = new Promise((done) => (settle = done));
      child.stdout?.on("data", (chunk) => append(entry, chunk));
      child.stderr?.on("data", (chunk) => append(entry, chunk));
      child.on("error", (error) => {
        append(entry, Buffer.from(`\n${error.message}\n`));
        entry.status = "failed";
        settle();
      });
      child.on("close", (code, signal) => {
        if (entry.status === "running") entry.status = "exited";
        if (Number.isInteger(code)) entry.exitCode = code;
        if (signal) entry.signal = signal;
        clearTimeout(entry.limit);
        settle();
      });
      entry.limit = setTimeout(() => {
        append(entry, Buffer.from(`\nstopped after ${MAX_RUN_MS / 60000} minutes\n`));
        kill(entry);
      }, MAX_RUN_MS);
      entry.limit.unref?.();
      log(`command ${id} in ${dir}: ${command.slice(0, 200)}`);
      let timer;
      await Promise.race([finished, new Promise((done) => (timer = setTimeout(done, waitMs)))]);
      clearTimeout(timer);
      return describe(entry, 0);
    },

    read(id, since) {
      return describe(get(id), since === undefined ? 0 : Number(since));
    },

    stop(id) {
      const command = get(id);
      kill(command);
      return { id: command.id, status: command.status === "running" ? "stopping" : command.status };
    },

    stopAll() {
      for (const command of commands.values()) kill(command);
    },
  };
}

/**
 * The loopback routes (plugin token): `GET/POST /tools/commands`,
 * `GET /tools/commands/:id?since=`, `DELETE /tools/commands/:id`.
 */
export async function routeCommands(runner, method, url, body) {
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] !== "tools" || parts[1] !== "commands") return undefined;
  const run = async (work) => {
    try {
      return { status: 200, body: await work() };
    } catch (error) {
      return { status: error instanceof CommandError ? error.status : 500, body: { error: error.message } };
    }
  };
  const id = parts[2];
  if (!id && method === "GET") return run(() => runner.list());
  if (!id && method === "POST") return run(() => runner.run(body ?? {}));
  if (id && method === "GET") {
    const since = url.searchParams.get("since");
    return run(() => runner.read(id, since === null ? undefined : Number(since)));
  }
  if (id && method === "DELETE") return run(() => runner.stop(id));
  return undefined;
}
