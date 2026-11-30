# Harness plugin documentation

This directory contains guides shipped with the Harness plugin and shown in the POM plugin documentation view.

- [Shared workspace guide](guia-workspace.md)
- [Development guide](guia-desenvolvimento.md)

The files are registered in `ui/manifest.json` under `documentation` and embedded as Markdown assets during the native build.

## POM plugin tools

POM supplies Harness a dedicated node-local `/mcp` URL and plugin-tools API key through `host.configure.mcp`. It is distinct from the cluster connection key and the inference-only model key. The node keeps the secret in its local vault, passes it only to the Harness host, and never returns it through RPC. Harness passes it to local agent processes without writing it to their configs. pi, OpenCode and Goose can then call the node's `/mcp` tools. pi also accepts `@plugin-code` in a prompt to add that plugin's available tools to the request context.
