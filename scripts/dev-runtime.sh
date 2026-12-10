#!/usr/bin/env bash
# Rebuild step of the POM's local development rebuild (`development.rebuild`
# in ui/manifest.json): the runtime archive build.rs embeds, written to
# $POM_PLUGIN_OUT_DIR. Reuse a complete staged runtime when available, or
# fetch it into the writable prepare cache on a fresh checkout. Always pack
# the current source's launcher, agents and setup scripts.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
out="${POM_PLUGIN_OUT_DIR:?dev-runtime: POM_PLUGIN_OUT_DIR is not set}"
platform="${POM_PLUGIN_PLATFORM:?dev-runtime: POM_PLUGIN_PLATFORM is not set}"
mkdir -p "$out"
work=$(mktemp -d "$out/runtime-prepare.XXXXXX")
trap 'rm -rf "$work"' EXIT

ready_stage() {
  [[ -s "$1/agents.json" && -s "$1/runtime.json" ]] &&
    [[ ! -x "$1/bin/node" || -d "$1/app/node_modules/yaml" ]]
}

stage="$root/build/runtime-$platform"
if ! ready_stage "$stage"; then
  cache="$out/runtime-cache"
  stage="$cache/runtime-$platform"
  if ! ready_stage "$stage"; then
    echo "dev-runtime: fetching the runtime for $platform" >&2
    bash "$root/scripts/fetch-runtime.sh" --platform "$platform" --output "$work/bootstrap"
    ready_stage "$work/bootstrap/runtime-$platform"
    mkdir -p "$cache"
    # Only publish the stage after the full fetch and verification succeeded.
    mv "$work/bootstrap/runtime-$platform" "$cache" || ready_stage "$stage"
  fi
fi

scripts=(launcher.mjs agents.mjs agents-api.mjs commands.mjs transcript.mjs agent-setup.mjs goose.mjs browser-skill.md)
excludes=()
for name in "${scripts[@]}" agent-shim.mjs agents.json runtime.json; do excludes+=("--exclude=./$name"); done
archive="$out/runtime-$platform.tar.gz"
metadata="$work/metadata"
mkdir "$metadata"
# An older staged runtime may still pin removed agents; never ship those pins again.
jq '{npm: (.npm | with_entries(select(.key == "opencode-ai" or .key == "chrome-devtools-axi")))}' \
  "$stage/agents.json" > "$metadata/agents.json"
jq --slurpfile agents "$metadata/agents.json" '.agents = $agents[0]' \
  "$stage/runtime.json" > "$metadata/runtime.json"
# --exclude also applies to later operands on both GNU tar and bsdtar.
# Append the updated files separately, then compress the complete archive.
COPYFILE_DISABLE=1 tar -cf "$work/runtime.tar" "${excludes[@]}" -C "$stage" .
COPYFILE_DISABLE=1 tar -rf "$work/runtime.tar" -C "$root/runtime" "${scripts[@]}" -C "$metadata" agents.json runtime.json
gzip -c "$work/runtime.tar" > "$work/runtime.tar.gz"
mv "$work/runtime.tar.gz" "$archive"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$archive" | cut -d' ' -f1 > "$archive.sha256"
else
  shasum -a 256 "$archive" | cut -d' ' -f1 > "$archive.sha256"
fi
echo "dev-runtime: $archive" >&2
