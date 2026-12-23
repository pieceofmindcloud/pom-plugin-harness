import assert from "node:assert/strict";
import { test } from "node:test";
import { dismissedFailure, dismissFailure, failureKey } from "../../ui/src/terminal/agent-notice.ts";

test("a closed failure stays closed and the next one shows again", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const first = { at: 1, message: "busy" };
  assert.equal(dismissedFailure(), null);
  dismissFailure(first);
  assert.equal(dismissedFailure(), failureKey(first));
  assert.notEqual(dismissedFailure(), failureKey({ at: 2, message: "busy" }));
  delete globalThis.localStorage;
});
