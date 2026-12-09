// An agent's conversation read from its session file instead of its screen.
//
// pi writes each session as JSON lines (`~/.pi/agent/sessions/<cwd>/<id>.jsonl`):
// one entry per message, appended as the turn goes. The harness pi extension
// reports the file of each agent started through the tools
// (`POST /agent-tools/session`), and `read_agent` renders it as text, one
// block per message, so a reader gets the whole conversation in order without
// the terminal's redraws and scrollback. The rendering only grows while the
// session goes on, so `read_agent`'s line cursor stays valid between reads.

import { readFileSync, realpathSync } from "node:fs";
import { sep } from "node:path";

/** A tool result longer than this is cut; the agent's own text never is. */
export const RESULT_CHARS = 1_500;
const ARGUMENT_CHARS = 400;

const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}... (${text.length - limit} more characters)` : text);

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n")
      : "";

const argumentsOf = (value) => {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return clip(text.replace(/\s+/g, " "), ARGUMENT_CHARS);
};

/** The text of one session entry, or undefined for entries a reader does not need (thinking, model changes). */
export function renderEntry(entry) {
  if (entry?.type !== "message" || !entry.message) return undefined;
  const { message } = entry;
  if (message.role === "user") {
    const text = textOf(message.content).trim();
    return text ? `## user\n${text}` : undefined;
  }
  if (message.role === "assistant") {
    const parts = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "text" && block.text?.trim()) parts.push(block.text.trim());
      else if (block?.type === "toolCall") parts.push(`[tool ${block.name}] ${argumentsOf(block.arguments)}`.trimEnd());
    }
    if (message.errorMessage) parts.push(`[error] ${message.errorMessage}`);
    return parts.length ? `## assistant\n${parts.join("\n")}` : undefined;
  }
  if (message.role === "toolResult") {
    const text = clip(textOf(message.content).trim(), RESULT_CHARS);
    return `## ${message.isError ? "tool error" : "tool result"} (${message.toolName ?? "tool"})${text ? `\n${text}` : ""}`;
  }
  return undefined;
}

/** A session file's JSON lines as the conversation text. A last line still being written is skipped. */
export function transcriptText(jsonl) {
  const blocks = [];
  for (const line of String(jsonl).split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const block = renderEntry(entry);
    if (block) blocks.push(block);
  }
  return blocks.join("\n\n");
}

/** Whether `file` is a session file inside `sessionsDir` (after links are resolved). */
export function insideSessions(file, sessionsDir) {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) return false;
  try {
    const real = realpathSync(file);
    const root = realpathSync(sessionsDir);
    return real.startsWith(root + sep);
  } catch {
    return false;
  }
}

/** The conversation text of a session file, or undefined when it cannot be read. */
export function readTranscript(file) {
  try {
    return transcriptText(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
