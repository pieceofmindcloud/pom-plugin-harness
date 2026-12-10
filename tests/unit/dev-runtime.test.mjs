import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shellPath = (file) => process.platform === "win32"
  ? execFileSync("cygpath", ["-u", file], { encoding: "utf8" }).trim()
  : file;

test("dev rebuild replaces stale agent pins and scripts rather than repackaging removed agents", async () => {
  const build = join(root, "build");
  mkdirSync(build, { recursive: true });
  const stage = mkdtempSync(join(build, "runtime-test-"));
  const platform = stage.slice(join(build, "runtime-").length);
  const out = mkdtempSync(join(tmpdir(), "pom-harness-dev-runtime-"));
  try {
    writeFileSync(join(stage, "agents.json"), JSON.stringify({
      npm: { "opencode-ai": "1.2.3", "chrome-devtools-axi": "0.1.44", "@openai/codex": "1.0.0" },
      uv: { version: "old" }, fcc: { commit: "old" },
    }));
    writeFileSync(join(stage, "runtime.json"), JSON.stringify({ pi_version: "0.87.1", agents: { old: true } }));
    for (const name of ["launcher.mjs", "agent-shim.mjs", "agents.mjs"]) writeFileSync(join(stage, name), "old script");
    const shellOut = shellPath(out);
    execFileSync("bash", ["./scripts/dev-runtime.sh"], {
      cwd: root,
      env: { ...process.env, POM_PLUGIN_OUT_DIR: shellOut, POM_PLUGIN_PLATFORM: platform },
    });
    const archive = shellPath(join(out, `runtime-${platform}.tar.gz`));
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n");
    assert.equal(entries.some((entry) => entry.endsWith("agent-shim.mjs")), false);
    assert.equal(entries.filter((entry) => /(?:^|\/)launcher\.mjs$/.test(entry)).length, 1);
    const extracted = join(out, "extracted");
    mkdirSync(extracted);
    execFileSync("tar", ["-xzf", archive, "-C", shellPath(extracted), "launcher.mjs", "agents.mjs", "agents-api.mjs", "commands.mjs", "transcript.mjs", "goose.mjs"]);
    const { withPomProvider } = await import(pathToFileURL(join(extracted, "launcher.mjs")));
    assert.deepEqual(withPomProvider({}, "http://pom/v1", [{ id: "qwen", contextWindow: 32768, maxTokens: 4096 }]).providers.pom.models,
      [{ id: "qwen", input: ["text"], contextWindow: 32768, maxTokens: 4096 }]);
    const agents = JSON.parse(execFileSync("tar", ["-xOf", archive, "agents.json"], { encoding: "utf8" }));
    assert.deepEqual(agents, { npm: { "opencode-ai": "1.2.3", "chrome-devtools-axi": "0.1.44" } });
    const runtime = JSON.parse(execFileSync("tar", ["-xOf", archive, "runtime.json"], { encoding: "utf8" }));
    assert.deepEqual(runtime.agents, agents);
    assert.equal(runtime.pi_version, "0.87.1");
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("fresh checkout bootstraps into prepare output, then reuses only the successful stage", () => {
  const work = mkdtempSync(join(tmpdir(), "pom-harness-bootstrap-"));
  const checkout = join(work, "checkout");
  const out = join(work, "out");
  const log = join(work, "fetches");
  const platform = "linux-x86_64";
  try {
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    cpSync(join(root, "runtime"), join(checkout, "runtime"), { recursive: true });
    cpSync(join(root, "scripts", "dev-runtime.sh"), join(checkout, "scripts", "dev-runtime.sh"));
    writeFileSync(join(checkout, "scripts", "fetch-runtime.sh"), `#!/usr/bin/env bash
set -eu
[[ "$1" == --platform && "$2" == linux-x86_64 && "$3" == --output ]]
[[ "$4" == "$POM_PLUGIN_OUT_DIR/"* ]]
echo fetch >> "$TEST_FETCH_LOG"
stage="$4/runtime-$2"
mkdir -p "$stage"
printf '%s\\n' '{"npm":{"opencode-ai":"1.2.3"}}' > "$stage/agents.json"
if [[ "$TEST_FETCH_FAIL" == 1 ]]; then exit 9; fi
printf '%s\\n' '{"pi_version":"1.9.0"}' > "$stage/runtime.json"
`);
    const run = (fail) => spawnSync("bash", ["./scripts/dev-runtime.sh"], {
      cwd: checkout, encoding: "utf8",
      env: { ...process.env, POM_PLUGIN_OUT_DIR: shellPath(out), POM_PLUGIN_PLATFORM: platform,
        TEST_FETCH_LOG: shellPath(log), TEST_FETCH_FAIL: fail ? "1" : "0" },
    });
    assert.equal(run(true).status, 9);
    assert.equal(existsSync(join(out, "runtime-cache")), false);
    assert.equal(existsSync(join(out, `runtime-${platform}.tar.gz`)), false);
    const built = run(false);
    assert.equal(built.status, 0, built.stderr);
    assert.equal(existsSync(join(out, "runtime-cache", `runtime-${platform}`, "runtime.json")), true);
    assert.equal(existsSync(join(checkout, "build")), false);
    const cached = run(true);
    assert.equal(cached.status, 0, cached.stderr);
    assert.equal(readFileSync(log, "utf8"), "fetch\nfetch\n");
    const archive = shellPath(join(out, `runtime-${platform}.tar.gz`));
    const runtime = JSON.parse(execFileSync("tar", ["-xOf", archive, "runtime.json"], { encoding: "utf8" }));
    assert.deepEqual(runtime, { pi_version: "1.9.0", agents: { npm: { "opencode-ai": "1.2.3" } } });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
