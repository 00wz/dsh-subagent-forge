# Subagent forge

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-green)](https://github.com/topics/dsh-plugin)

Replaces the built-in delegation tools with one configurable tool: the calling
agent writes the child's system prompt, optionally its first user message, picks
its model from a configurable allowlist (with descriptions the agent reads), sets
a reasoning effort, and decides whether that child may start subagents of its own.
The allowlist is seeded from the providers the profile configures, so it always
matches the installation.

```bash
# from a GitHub repository
dsh plugin --profile <profile> add "github:<owner>/dsh-subagent-forge"

# from a local checkout
dsh plugin --profile <profile> add /absolute/path/to/dsh-subagent-forge
```

Requires DeepSeek Harness `>=0.2.2-rc.2` (`engines.dsh`). Only the new
`startActivation` API is supported: `parent`, `prompt`, `cwd` and `agentOptions`
are top-level activation fields. DSH `0.2.2-rc.1` and earlier used the nested
`request` contract and are not supported; upgrade DSH before installing.
There is no legacy fallback or retry with another API shape.

The API contract was checked for DSH `0.2.2-rc.2` through `0.2.2-rc.5`;
live spawn/fork smoke tests were run on `0.2.2-rc.5`.

No build step: the package ships plain ESM and declares no runtime dependencies
or peer dependencies.

## Tools

Two symmetric tools replace the built-in pair:

| Tool | Provider | Child |
|---|---|---|
| `spawn_agent` | `spawn` | fresh session, gets your `system_prompt` |
| `fork_agent` | `fork` | seeded with this conversation's completed turns; inherits the system prompt and tool set, so it takes no `system_prompt` |

Shared parameters:

| Parameter | Meaning |
|---|---|
| `description` | short label, required |
| `prompt` | first user message / task; omitted uses `emptyPrompt` |
| `system_prompt` | only `spawn_agent`: durable role and rules for this child |
| `model_id` | one of the `model_id` values listed in the tool description (`provider/model`); pass the value verbatim, not its description. Omit to inherit the parent route |
| `reasoning_effort` | reasoning effort advertised for that model (`effort` is an alias) |
| `can_delegate` | **required**: whether the child may start its own subagents. Pass `true` when the task may need decomposition; pass `false` only for a terminal, single-shot task |
| `cwd` | initial child working directory |

`model` remains accepted as a deprecated alias of `model_id`, for prompts and
scripts written before the rename.

## Recursion

There is no depth counter. Delegation is gated per child by the `can_delegate`
flag the parent states on every call; a child that receives the grant decides
the same question for its own children. Children without the grant also lose
`workflow`, because it can start agents indirectly.

The flag bounds recursion; it is not a default to opt out of delegation. A task
that spans files, needs research, or would be split by the parent itself should
give the child the grant, and that child decides in turn whether to delegate.

The plugin hides the delegation tools from a child without the grant where the
runtime allows it, and refuses the call otherwise.

## Built-in delegation is blocked twice

The plugin replaces the whole tool surface of `@deepseek-ai/dsh-tool-subagent`:
`subagent`, `subagent_fork` and `list_subagent_models` (`REPLACED_TOOLS` in
`index.js`). One list, one mechanism:

1. `tools.guard` denies execution of those names in every scope, including
   steps whose tool list was resolved before this plugin loaded.
2. `tools.restrict` hides them from each agent's tool list, so the model does
   not see a tool it cannot use.

The route-discovery tool is part of that surface: it reports the built-in
tool's routes, which are not this allowlist, so the model would get a second,
disagreeing answer right after reading the tool description. The allowed routes
live in the `spawn_agent` / `fork_agent` descriptions.

`blockedTools` adds extra names for a deployment that has another delegator to
replace; the replaced surface itself is not configurable. The single switch is
`blockBuiltinDelegation`, which turns the guard and the restriction off.

## Activation capacity

Installing this bundle sets the shared DSH subagent service's default
`maxActiveSubagents` to **64** instead of 8. No separate settings change is needed
on a standard profile without an explicit override. The bundle targets the
existing `subagent` Host row; it does not create a second service or bypass the
activation manager. This patch was checked against DSH `0.2.2-rc.5`.

The limit counts all live or materializing descendants of one main agent across
all levels, not only Forge children; the main agent consumes no slot. Finished
activations release their slots after cleanup. This is a concurrency limit, not
a limit on the number of children created over the conversation's lifetime.

Saved user settings and higher-priority profile patches still win. If a user
previously saved 8, installing or updating Forge does not overwrite that choice.
The effective value can be changed or reset on **Plugins → Subagent → Limits →
Subagent parallelism limit**. The Host's default recursion depth stays at 1;
Forge's per-child `can_delegate` grant is unchanged.

Capacity is still finite. If the effective pool is full, DSH rejects a new
activation with `ACTIVATION_LIMIT_REACHED`; the agent should wait for completion,
reuse existing agents, or finish the work itself rather than repeatedly retrying.
Forge does not add a blocking retry queue: recursive parents waiting for children
could otherwise occupy all available slots. More parallel children can increase
memory use, token spend, and provider rate-limit pressure.

## Settings

The page lives in **Settings → Built-in plugins → Subagent forge** (a tab in the
Plugins settings section). It edits the model allowlist: one row per route with
the `description` the agent reads when it chooses.

On the first start the allowlist is seeded from the providers the profile
configures, so a fresh install can choose models immediately and never offers a
route the installation does not have. A model whose catalog entry has no
description is seeded with a one-line summary of what the catalog proves:
modalities, context window and output limit, for example
`text+image · 1M context · 384k output`. A model that declares no input is
treated as text-only, never as image-capable. The model name is not used, so a
route whose provider states nothing gets `text only` rather than a copy of its
id. That snapshot is persisted: edit it on the page, press **Add models from my
providers** to re-read the live catalog, or delete
`$DSH_HOME/subagent-forge/config.json` to seed again on the next start. A blank
row is dropped and a repeated route keeps its first row.

Edits are validated, applied to the live tool at once, and stored in
`$DSH_HOME/subagent-forge/config.json`, which takes precedence over the bundle
patch on the next start. A saved file always wins — including an empty list, which
is honoured as-is: the tool then only inherits the parent route. Updating or
reinstalling the package does not reset that file. If it still lists a removed
provider, the routes come from the saved snapshot, not hardcoded defaults.
Discovery adds current models; remove obsolete rows in Settings and save when
replacing the old snapshot. The write path is:

```
page → POST /subagent-forge/config (loopback only)
     → reconfigure(value): sanitize → file → re-register the tool
page → GET /subagent-forge/catalog
     → discoverModels(ctx): llm.listProviders → llm.listModels
```

The route is registered by the plugin itself through the optional `webServer`
service, so a headless profile keeps the tools and loses the page.

## Durability

Each child's spec is stored as JSON under
`$DSH_HOME/subagent-forge/children/<sessionId>.json` and re-applied when the
child resumes (the plugin re-registers the persona section and the restrictions
on `agent/created`, which fires for resumes too). Losing that directory does not
break a child; it only loses the custom persona on later resumes.

## Repository checks

```bash
npm run check   # encoding guard for shipped text files
npm test        # behaviour tests for the plugin
```

Both scripts use Node built-ins only; neither `test/` nor `scripts/` is part of
the published package.

## Known limits

- The child's composition (tool set) is inherited from the parent; only the
  persona and the delegation grant are overridden per child.
- `workflow` is not blocked for agents that hold the grant.
- The seeded allowlist is a snapshot of the providers registered at that moment;
  after changing the provider configuration, run the discovery again or delete
  `config.json`.
- Changing code of the installed package needs an application restart; the
  settings page itself needs one page refresh after installation.
- After installation the browser must be reloaded once to load the client half.
