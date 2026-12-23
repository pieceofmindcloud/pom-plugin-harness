/** The agent setup failure the user closed, kept so reopening the screen does not bring it back. */
const KEY = "pom-harness.closed-agent-failure";

/** One failure: the next attempt that fails has another `at`, so its notice shows again. */
export function failureKey(status: { at?: number; message?: string }): string {
  return `${status.at ?? ""}|${status.message ?? ""}`;
}

export function dismissedFailure(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** Remembers the closed failure and returns its key; without storage it stays closed in this mount. */
export function dismissFailure(status: { at?: number; message?: string }): string {
  const key = failureKey(status);
  try {
    localStorage.setItem(KEY, key);
  } catch {
    // storage blocked
  }
  return key;
}
