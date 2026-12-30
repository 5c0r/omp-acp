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

> [!CAUTION]
> This is an unofficial integration. Users of OMP's separate Antigravity CLI provider have [reported account suspensions with `403 TOS_VIOLATION`](https://github.com/can1357/oh-my-pi/issues/19343). Check that your account permits third-party clients before connecting. If you see that error, stop retrying and contact the provider.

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

Type `/acp` followed by a space to see the available actions. Keep typing to filter them, or press Tab to complete the selected action. After `/acp doctor `, the menu suggests enabled server IDs. Running `/acp` without arguments shows status.

| In OMP | What it does |
| --- | --- |
| `/acp status` | Shows configuration paths, missing binaries, active and idle processes, and the last discovery error. |
| `/acp usage [id]` | Checks one quota-enabled ACP server. Shows remaining percentages and reset times, or explains why no report is available. |
| `/acp add [id]` | Walks you through saving a new server in the active profile and asks when to load it. |
| `/acp doctor` | Checks the bridge and probes model discovery for enabled servers. Add a server ID to check just one. It does not send a chat prompt. |
| `/acp reload` | Rereads YAML, closes changed or disabled servers and refreshes the model catalog. |
| `/login agy` | Runs the configured login flow. Replace `agy` with your server ID. |

If `/acp` is missing, check `omp plugin list` and restart OMP. If the command works but the model list is empty, check the executable and login first. Disable unused entries with `enabled: false` under the server ID. For the generated Antigravity TCP preset, `nc` must also be on `PATH`.

## Add another ACP server

Run `/acp add` in interactive OMP. You can also supply the provider ID up front, for example `/acp add my-agent`. Enter the executable by itself, then its arguments. Use spaces for simple arguments (`acp --stdio`), a JSON array for arguments containing spaces (`["--label","two words"]`), or press Enter for none. This is not a shell. Don't paste credentials into either prompt.

Review the command and destination before saving. The default destination is `~/.omp/agent/acp.yml`. The command does not edit project settings or replace an existing provider.

- **Save and load now** starts discovery for the new provider. Choose a discovered model with `/model`. If discovery fails, the entry stays saved. Check `/acp doctor my-agent`.
- **Save and prepare `/restart`** puts OMP's native command in the empty composer. Press Enter to submit it yourself. If there's already a draft, OMP leaves it alone.
- **Save only** defers activation until `/acp reload` or the next restart. Cancel the review to leave the file unchanged.

### Configure by hand

Use YAML for advanced settings such as login arguments, environment variables and model overrides.

The key under `servers` becomes the provider ID. Choose one that doesn't conflict with an existing OMP provider. Replace the example executable, arguments and model ID with values your server supports:

```yaml
servers:
  local:
    command: my-agent
    name: "[ACP] Local"
    modelNamePrefix: "[ACP]"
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

### Recognize ACP models

`name` is the provider label for `/login` and `/acp status`. `modelNamePrefix` puts a short marker on model display names, including names from `modelOverrides`. For example, `[ACP] Gemini Helium` appears in the main status line and the session picker when they show model names. The selector stays `agy/gemini-helium`, so roles, credentials and concurrency limits keep using `agy`.

Both settings are per server. Quote labels that start with `[` in YAML. Leave `modelNamePrefix` out to keep the original model names, or use `""` to clear an inherited prefix. After changing labels, run `/acp reload` and reselect the model if the current session still shows a cached name.

Stock OMP 19.8.14 uses the provider ID for custom providers in the `/models` sidebar. It does not read the login label there. Views configured to show raw model IDs also keep their original text.

If you build OMP from source, the [optional provider-label patch](patches/omp-19.8.14-provider-labels.patch) uses the registered login name for providers without a built-in catalog label in the `/models` sidebar, the session picker's provider list and model search. From a clean OMP `v19.8.14` checkout, run `git apply --check /path/to/omp-acp/patches/omp-19.8.14-provider-labels.patch`, then repeat without `--check` and rebuild OMP. Installing `omp-acp` never patches OMP.

### Models and tools

- Discovery uses the server's model options and reads context capacity from `usage_update.size` when available. The fallback is 200,000 context tokens and 64,000 maximum output tokens. Use `modelOverrides` to correct a known model, or `models: [{ id: my-model }]` to add a model the server doesn't advertise. Adding an ID does not grant access to it.
- `mcpTransport` controls how the server reaches OMP tools, not the ACP connection. `auto` prefers HTTP when the server advertises it, otherwise stdio. Use `tcp` only for servers that accept a bridge port via `{mcpPort}`.
- `stageFiles` writes relative paths under `{stateDir}` (by default `~/.omp/agent/cache/omp-acp/<server-id>`). Edit the YAML, not the generated files. Use `{systemPrompt}` in `sessionMeta` only if the server supports that metadata.

See [the configuration types](src/types.ts) for the full list of server and model settings.

### Account quota in `/usage`

OMP's native `/usage` dashboard can show five-hour and weekly account limits, grouped by model pool, with reset times when available. For Antigravity, merge this block into the existing `agy` entry in your **user** `acp.yml`. Replace any old `usage.command` and `usage.format` settings.

```yaml
servers:
  agy:
    usage:
      enabled: true
      format: command-json
      args: [usage, "--json"]
      onDemandOnly: true
      showIndicator: true
      cacheTtlMs: 300000
      timeoutMs: 10000
```

`command-json` runs the configured executable with **only** `usage.args` and the server's environment. For this example that is [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/#checking-usage-from-your-shell), not an ACP prompt. The reader validates the `SUCCESS` response, zero turns, `command.name: usage` and `command.data.groups[].buckets[]`. It uses `window`, `remaining_fraction` and optional `reset_time` rather than the formatted text or session token counts. A failed JSON check never falls back to a model request.

Restart OMP after updating the extension, or run `/acp reload` for configuration changes. Open `/usage` and look for the provider ID (`agy` on stock OMP). The dashboard shows **used** percentages, so 80% remaining appears as 20% used.

For a single server, run `/acp usage agy`. Unlike OMP's `/usage`, this command checks only the named ACP server. Without an ID it uses the active provider if eligible, or the only quota-enabled server. It shares the same cache as the extension's native dashboard hook.

The `ACP agy` status line shows **remaining** quota, not usage. It starts at `not checked`, changes to `checking quota…`, then shows each pool's five-hour and weekly percentages with the local check time. If the check fails, the line shows a reason instead of a blank or a guessed percentage. `/acp status` shows the last result without making a request. Expiry clears the figures without polling. Set `usage.showIndicator: false` to hide the line, or check `statusLine.showHookStatus` in OMP if all extension indicators are missing.

For an ACP server that only offers a [non-inference `/usage` slash command](https://antigravity.google/docs/cli/commands/usage/#using-usage-in-acp-editors), omit `usage.args` and use `format: markdown-quota` with `command: /usage` (the defaults). This reader starts a temporary, tool-free ACP session and sends the command only when advertised. It recognizes `### Quota` and `### Quota Limits` percentage rows. Standard ACP `usage_update` reports context occupancy, **not** account quota.

Both readers use a temporary working directory and share concurrent requests. By default, the extension caches successful results for five minutes and never polls on its own. OMP can request an on-demand report after a turn as well as when you open the dashboard. Invalid, missing or unsupported data yields no report, not an unlimited allowance.

Optional `usage.modelGroups` maps group labels (case-insensitive) to exact model IDs, without the provider prefix. See the example for separate Gemini and Claude/GPT pools. Unmapped groups still get distinct dashboard rows. Project files cannot enable usage or redirect an enabled probe by overriding its launch settings. Remove `usage` or set `enabled: false` to turn it off.

### Subagents and rate limits

OMP's model roles and concurrency limits belong in `~/.omp/agent/config.yml`, **not** `acp.yml`. For example, if your catalog includes Gemini Helium, merge these settings to use it for the `smol` role and limit concurrent `agy` requests:

```yaml
modelRoles:
  smol: agy/gemini-helium
providers:
  maxInFlightRequests:
    agy: 4
```

Four is an example, not a server limit. Lower it if concurrent requests start failing. If the server already retries 429s internally, set `serverRetriesRateLimits: true` in its `acp.yml` entry to tell OMP those retries are exhausted.

## Quirks and caveats

### A 429 can look like a hang

`agy` can [retry for over two minutes without sending ACP progress updates](https://github.com/google-antigravity/antigravity-cli/issues/2116). Sending the prompt again during that pause can add another request. A successful `/acp doctor` checks discovery, not whether the next prompt will be accepted.

If the error names a specific quota and reset time, follow that guidance. A generic `RESOURCE_EXHAUSTED` alone does not identify the cause. Users have [reported 429s in OMP while the same account worked in the CLI](https://github.com/can1357/oh-my-pi/issues/20351). Changing MCP transport does not change your quota.

`promptCloak` is an optional rewrite of the outgoing system prompt. It does not redact user messages or tool results. Don't rely on it to protect secrets or resolve rate limits.

### Four concurrent requests can leave more than four processes

`maxInFlightRequests` limits requests, not subprocesses. In `/acp status`, `active` counts live session processes outside the pool, including ones waiting for another turn. `idle` counts spare workers in the pool.

| Setting under `servers.<id>` | What it controls |
| --- | --- |
| `idleTimeoutMs` | How long to keep an inactive session process alive (default 10 minutes). |
| `runtime.idleTimeoutMs` | How long a spare worker stays in the pool (default 5 minutes). |
| `runtime.maxIdleProcesses` | How many spare workers to keep per server (default 2). |

Pooling is off unless `runtime.reuse: true`. Only eligible one-off requests without tools can share a worker. Tool-using subagents can keep separate processes even with pooling enabled.

### A model is listed but a tool is missing

The bridge exposes the tools OMP supplies for that turn. It does not forward your entire MCP configuration or give subagents the parent session's permissions. Check whether the tool is available to that agent in OMP first. The ACP server must also support client-provided MCP tools. Discovery alone doesn't test tool execution.

If an edit fails with a stale hashline tag, have the model read the file again and use the new `[PATH#TAG]` header. Retrying the identical patch will keep failing.

### Resuming a session can resend history

If an ACP session can't be resumed or loaded, the extension may need to send the conversation to a new session. This can consume input tokens. The optional `servers.<id>.maxReplayBytes` caps the **UTF-8 text bytes in that replay**, not the model's context window. For example, a replay can exceed a 188,000-byte cap well before a 500,000-token window fills up. Turns that send only new messages aren't subject to this cap.

If a replay would exceed `maxReplayBytes`, the extension first shortens historical tool arguments and result text, oldest first, and marks each cut with `[... omitted]`. It stops as soon as the replay fits. This doesn't shorten your messages, inline instructions, or pending tool results.

If the remaining history still causes an overflow, the extension asks OMP to compact the session before retrying. This requires an OMP version with `errorRequiresCompaction` support and a usable compaction method. If automatic recovery stops, try `/compact` or `/new`. If the current input, pending tool output and inline instructions alone exceed the cap, shorten them instead.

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
bun install --frozen-lockfile  # standalone tests use the same ACP client OMP provides at runtime
omp plugin link "$PWD"
bun test
bun run typecheck  # requires tsc on PATH
```

## Credits and references

- [ackneal/pi-agy-bridge](https://github.com/ackneal/pi-agy-bridge) showed how to keep the host in charge of tool execution while an ACP turn waits for results. See its [turn handling](https://github.com/ackneal/pi-agy-bridge/blob/eebe610a75707744ee74b8cd59c31f83f76f75a7/src/extension/provider/turn.ts).
- [oh-my-pi's Antigravity provider](https://github.com/can1357/oh-my-pi/tree/v19.8.10/packages/ai/src/providers/antigravity-cli) informed how we [hold tool calls between OMP steps](https://github.com/can1357/oh-my-pi/blob/v19.8.10/packages/ai/src/providers/antigravity-cli/host.ts). The generated agent profile adapts its [bridge template](https://github.com/can1357/oh-my-pi/blob/v19.8.10/packages/ai/src/providers/antigravity-cli/agent.md). OMP's [hashline instructions](https://github.com/can1357/oh-my-pi/blob/v19.8.10/packages/coding-agent/src/edit/hashline-compact.md) are the reference for the edit tool syntax.
- [SenCha930511/omp-antigravity-acp-provider](https://github.com/SenCha930511/omp-antigravity-acp-provider), derived from [zacbemis/pi-antigravity-acp-provider](https://github.com/zacbemis/pi-antigravity-acp-provider), inspired the [worker pool](https://github.com/SenCha930511/omp-antigravity-acp-provider/blob/v0.5.1/extension/runtime-pool.ts), [prompt inactivity checks](https://github.com/SenCha930511/omp-antigravity-acp-provider/blob/v0.5.1/extension/runtime/acp/prompt-watchdog.ts) and [optional prompt rewriting](https://github.com/SenCha930511/omp-antigravity-acp-provider/blob/v0.5.1/extension/prompt-cloak.ts). [Issue #92](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/92) helped explain missing tool descriptions.
- The same project's [isolated quota request](https://github.com/SenCha930511/omp-antigravity-acp-provider/blob/v0.5.1/extension/runtime/runtime.ts#L1173-L1247) and [usage report mapping](https://github.com/SenCha930511/omp-antigravity-acp-provider/blob/v0.5.1/extension/quota-usage.ts#L127-L186) informed the on-demand quota reader.
- [T3 Code's ACP adapter](https://github.com/pingdotgg/t3code/blob/719a641eda87658a0775f12934f82979340f8ecf/apps/server/src/provider/acp/AntigravityAcpSupport.ts) and [cold-start report](https://github.com/pingdotgg/t3code/issues/44262) provided a comparison for process startup, authentication and MCP loading.

## License

[MIT](LICENSE)

The bridge template is also [MIT-licensed](https://github.com/can1357/oh-my-pi/blob/v19.8.10/LICENSE). Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
