# Subagent Forge

Give each [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) subagent a name, a role, and an explicit choice about whether it can delegate. Start a fresh conversation or fork the parent's completed turns. Follow up by name, even after restarting DSH.

## Install

Requires **DSH 0.3.0-rc.4 or later**. No build step or runtime dependencies.

In **Plugins**, click **Add plugin** and enter `github:00wz/dsh-subagent-forge` or the absolute path to a [release tarball](https://github.com/00wz/dsh-subagent-forge/releases). For a local checkout, select its directory and keep it in place. Follow any restart prompt.

For the Web profile, the equivalent GitHub installation is:

```sh
dsh plugin --profile web add github:00wz/dsh-subagent-forge
```

Using Forge 1.x? See the [2.0 upgrade notes](https://github.com/00wz/dsh-subagent-forge/blob/main/CHANGELOG.md#upgrading-from-1x) before updating.

## Try it

Ask the lead agent:

> Start a reviewer named `network-review`. Have it check the synchronization code without editing files. Let it delegate one independent check to `checker`, but don't let `checker` delegate further. When both finish, summarize where they disagree.

The lead can start the reviewer with `spawn_agent`:

```json
{
  "name": "network-review",
  "can_delegate": true,
  "system_prompt": "Review network code. Report findings with file and line references. Do not edit files.",
  "prompt": "Check player synchronization. Ask checker to verify the most important finding independently."
}
```

The reviewer can then call `fork_agent`:

```json
{
  "name": "checker",
  "can_delegate": false,
  "prompt": "Independently verify the ordering of player updates. Report the first failing case."
}
```

The lead can use DSH's `list_agents` to inspect the tree and `send_message` to continue a specific conversation:

```json
{
  "agent": "network-review/checker",
  "message": "Does the same problem occur when a player reconnects?"
}
```

## Tools

| Tool | What the child receives |
| --- | --- |
| `spawn_agent` | A fresh conversation, an optional `system_prompt`, and the initial task. |
| `fork_agent` | The parent's completed turns and Forge role, not the turn currently in progress. Pass any findings from that turn in `prompt`. A fork does not accept `system_prompt`. |

Both launches return the child's full name immediately. DSH reports completion separately. The local name doubles as the display label; Trajectory records it in the call arguments and the full path in the result. For example, `network-review/checker` and `editor/checker` are different agents.

| Argument | Meaning |
| --- | --- |
| `name` **required** | Unique among siblings, including inactive ones. Use 1–32 lowercase ASCII letters, digits or hyphens, starting with a letter. `lead` is reserved. |
| `can_delegate` **required** | A boolean for this child only. `false` blocks Forge's launch and discovery tools, the built-in delegation tools and, by default, `workflow`. `true` lets the child choose separately for each of its children. |
| `prompt` | First task. If omitted, Forge uses the configured starter message. |
| `cwd` | Existing absolute directory or a path relative to the parent's current directory. Omit to inherit it. This does not switch sidebar projects, grant access, or create an isolated worktree. |
| `model_id` | Exact `provider/model` from `list_forge_models`. Omit to inherit the parent's model and reasoning effort. |
| `reasoning_effort` | An effort supported by the selected model. Requires an explicit model. |

### Choosing models

Call `list_forge_models` with `{}` to see allowed routes, their descriptions, and reasoning efforts advertised by providers. Skip the lookup when inheriting the parent model. Forge checks explicit choices at launch; inclusion in the list does not guarantee that the provider is online.

Open **Plugins → Installed → Subagent forge** as the local owner. With no saved list, Forge discovers models in memory. **Add models from my providers** adds new routes without overwriting existing descriptions. Remove obsolete routes manually. **Save** records the list through DSH Config Editor. Saving an empty list allows inheritance only.

### Delegation limits

By default, Forge replaces `subagent`, `subagent_fork`, and `list_subagent_models`. It sets the shared DSH capacity default to 64 active descendants across the whole tree. User overrides take precedence. If a launch returns `ACTIVATION_LIMIT_REACHED`, reuse an existing agent or wait for capacity. Forge adds no fixed depth limit. Delegation never overrides DSH permissions or sandbox rules.

A depth warning for a hidden built-in launcher does not apply to Forge. Forge removes those hints from the agent's current runtime context, not from saved history. With `blockBuiltinDelegation: false`, agents allowed to delegate can see both sets of tools and the native depth limit still applies to the native pair. A child without a grant cannot use either pair.

## What survives a restart

Forge records the role and delegation choice in the child's own session log. A short notice tells the child whether it may delegate. A fork gets its own choice, independent of the parent's. Keep secrets out of prompts: the log and exports contain the role text.

DSH Credentials stores one local integrity key for Forge assignments. A session export does **not** contain that key. A copy in the same DSH home can retain the assignment when the importer preserves the original message, creation time, descriptor and inherited boundary, and correctly remaps the DSH tree. A different home without the key cannot resume a signed assignment. This check covers the assignment, not the entire archive. Forge is not a session importer.

## Development

Run `npm test` from the checkout with Node.js 22 or 24. No dependency installation is needed. See [RELEASING.md](https://github.com/00wz/dsh-subagent-forge/blob/main/RELEASING.md) for the isolated DSH integration tests and release procedure.

[MIT license](LICENSE)
