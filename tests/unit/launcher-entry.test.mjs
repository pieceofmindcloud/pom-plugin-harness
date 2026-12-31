import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runtime = fileURLToPath(new URL("../../runtime", import.meta.url));

// The POM sandbox on Windows hands the plugin its folder through a directory
// junction ("junction" is a plain symlink on the other systems).
test("the launcher runs when it is started through a linked folder", () => {
  const root = mkdtempSync(join(tmpdir(), "pom-launcher-entry-"));
  try {
    const link = join(root, "runtime");
    symlinkSync(runtime, link, "junction");
    // With nothing configured it must still answer its one line: the error.
    const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root, USERPROFILE: root, TEMP: root, TMP: root };
    const run = spawnSync(process.execPath, [join(link, "launcher.mjs")], { cwd: root, env, input: "", encoding: "utf8", timeout: 20_000 });
    assert.equal(JSON.parse(run.stdout.trim() || "{}").status, "error", run.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
