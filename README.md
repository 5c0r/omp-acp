# omp-acp

Use a local [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) server as a model provider in [oh-my-pi](https://github.com/can1357/oh-my-pi) (OMP). Pick a model in `/model` or assign it to a subagent. OMP runs the conversation and exposes its tools to the server through an MCP bridge.

The server controls which models, reasoning levels and input types are available. You sign in with the server's CLI and use that account's quota.

## Install

You need `omp`, [Bun](https://bun.sh/) and an ACP v1 server that speaks JSON-RPC over stdio. Install the server separately and make sure OMP can find its executable on `PATH`. The examples below use the default OMP profile.

```sh
omp plugin install github:5c0r/omp-acp
```

Choose a configuration **before starting OMP**. If `~/.omp/agent/acp.yml` does not exist when the extension loads, it creates a [starter file](src/config/defaults.ts) with Antigravity and Hermes enabled. It never replaces an existing file or adds missing entries to it.

> [!WARNING]
> The generated starter uses `--dangerously-skip-permissions` for Antigravity and `--accept-hooks` for Hermes. These automatically approve tool requests and unseen shell hooks respectively. The examples below omit those flags. Only run servers and project configurations you trust.

### Antigravity

1. Install the Antigravity CLI (`agy`) and run `agy acp --login` in a terminal.
2. Save [examples/agy.yml](examples/agy.yml) as `~/.omp/agent/acp.yml`. If the file exists, merge the `agy` entry under `servers`, replacing only the old `agy` entry. Keep the `stageFiles` block: the extension writes `omp-bridge.md` for you.
3. Start `omp` in a trusted directory. Run `/acp doctor agy` and check that it lists model IDs. If you edited the configuration while OMP was open, run `/acp reload` first.
4. Open `/model` and select a model under `agy`. You can also start a session with `omp --model agy/gemini-helium` if that ID appears in your report.

Check `modelOverrides` in the example against your account. Antigravity may report a context size only when it changes, so some models can fall back to 200,000 tokens. The example pins sizes for eight model IDs. Remove any limits you cannot confirm. An override changes OMP's compaction estimate, not the server's actual capacity.

The example uses automatic MCP transport. You do not need to register another MCP server, edit `models.yml`, copy a system prompt or install a separate edit tool. When OMP provides its hashline editor, the bridge includes the patch syntax in the tool schema.

### Hermes

Run `hermes-acp --setup` in a terminal. Use this as `~/.omp/agent/acp.yml`, or add just the `hermes` entry to your existing `servers` map:

```yaml
servers:
  hermes:
    command: hermes-acp
    loginArgs: [--setup]
```

Start OMP and run `/acp doctor hermes`. If your setup requires interactive authorization, finish it in the server's terminal before reloading.

## Check the connection

| In OMP | What it does |
| --- | --- |
| `/acp status` | Shows configuration paths, missing binaries, active and idle processes, and the last discovery error. |
| `/acp doctor` | Checks the bridge and probes model discovery for enabled servers. Add a server ID to check just one. It does not send a chat prompt. |
| `/acp reload` | Rereads YAML, closes changed or disabled servers and refreshes the model catalog. |
| `/login agy` | Runs the configured login flow. Replace `agy` with your server ID. |

If `/acp` is missing, check `omp plugin list` and restart OMP. If the command works but the model list is empty, check the executable and login first. Disable unused entries with `enabled: false` under the server ID. For the generated Antigravity TCP preset, `nc` must also be on `PATH`.

## Add another ACP server

The key under `servers` becomes the provider ID. Choose one that doesn't conflict with an existing OMP provider. Replace the example executable, arguments and model ID with values your server supports:

```yaml
servers:
  local:
    command: my-agent
    args: [acp, --stdio]
    env:
      API_KEY: "${MY_AGENT_API_KEY}"
    modelOverrides:
      my-model:
        contextWindow: 262144
        maxTokens: 8192
```

`command` is the executable, not a shell command. Each argument gets its own entry in `args`. The server inherits OMP's environment. `${NAME}` expands in `env` values only, and an unset variable expands to an empty string. Keep credentials out of YAML and version control.

The extension also reads `.omp/acp.yml` in the current working directory. Project settings override user settings by server ID, including the executable and arguments. Review that file before opening an unfamiliar checkout. `promptCloak` rules are accepted only in the user file.

### Models and tools

- Discovery uses the server's model options and reads context capacity from `usage_update.size` when available. The fallback is 200,000 context tokens and 64,000 maximum output tokens. Use `modelOverrides` to correct a known model, or `models: [{ id: my-model }]` to add a model the server doesn't advertise. Adding an ID does not grant access to it.
- `mcpTransport` controls how the server reaches OMP tools, not the ACP connection. `auto` prefers HTTP when the server advertises it, otherwise stdio. Use `tcp` only for servers that accept a bridge port via `{mcpPort}`.
- `stageFiles` writes relative paths under `{stateDir}` (by default `~/.omp/agent/cache/omp-acp/<server-id>`). Edit the YAML, not the generated files. Use `{systemPrompt}` in `sessionMeta` only if the server supports that metadata.

See [the configuration types](src/types.ts) for the full list of server and model settings.

### Subagents and rate limits

OMP's model roles and concurrency limits belong in `~/.omp/agent/config.yml`, **not** `acp.yml`. For example, if your catalog includes Gemini Helium, merge these settings to use it for the `smol` role and limit concurrent `agy` requests:

```yaml
modelRoles:
  smol: agy/gemini-helium
providers:
  maxInFlightRequests:
    agy: 4
```

Four is an example, not a server limit. Lower it if you see HTTP 429s. When a server already retries rate limits internally, `serverRetriesRateLimits: true` in its `acp.yml` entry tells OMP those retries are exhausted. It cannot reset upstream quotas.

The Antigravity example also enables reuse for eligible requests. `runtime.maxIdleProcesses` limits spare workers, not running requests or retained sessions. Use `/acp status` to distinguish active processes from the idle pool. Omit the `runtime` block to leave pooling off.

## Update or remove

```sh
omp plugin upgrade omp-acp
# Or uninstall the extension:
omp plugin uninstall omp-acp
```

Restart OMP after changing the installed extension. User configuration and server authentication are separate from the plugin.

## Develop locally

Use a local link **instead of** the GitHub installation. Keep the checkout in place while linked. The extension loads TypeScript directly and uses OMP's runtime packages. No build step is required.

```sh
git clone https://github.com/5c0r/omp-acp.git
cd omp-acp
omp plugin link "$PWD"
bun test
bun run typecheck  # requires tsc on PATH
```

## License

[MIT](LICENSE)
