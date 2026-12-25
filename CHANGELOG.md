# Changelog

## 2.0.1

- Fixed conflicting depth instructions in delegated sessions. Forge now hides the built-in launchers' runtime hints in the same agent scope as their tool schemas. Visible native launchers keep their own limits. This does not change `can_delegate`, capacity, or DSH permissions.
- No migration from 2.0.0. Existing history is not edited; DSH refreshes the current runtime context on the next step. For upgrades from 1.x, follow the 2.0.0 instructions below.

## 2.0.0

### Upgrading from 1.x

**Existing conversations keep their names and history.** Finish active tasks and back up your DSH home before switching versions. Keep `subagent-forge/children/`: Forge 2 reads the original per-child files for older agents. It does not rewrite old logs, rename agents or migrate those files automatically. Copying an old log alone will not preserve its external assignment.

1. Update `dsh-subagent-forge` in place if DSH offers **Update**. If your installation source has no update action, remove the old bundle, keep its data, and install the new one. Do not enable both versions together. Restart if prompted.
2. Check the models on the plugin page. The old list stays in use until you edit and save it. Before the first save, move any custom tool names or policy settings from the old `subagent-forge/config.json` into the Forge configuration in DSH. **Save** transfers only the model list to DSH Config Editor. Once `models` is set, Forge stops reading the old configuration file. A deliberately empty list means inherit-only.
3. Update skills and scripts that call `spawn_agent` or `fork_agent`. Replace `description` with a **sibling-unique `name`**, not a free-form sentence. Move task details into `prompt`. Keep `can_delegate` explicit. For example, `{"description":"Check network code","can_delegate":false}` becomes `{"name":"network-check","prompt":"Check network code.","can_delegate":false}`.
4. Read `name` instead of `subagentId` from a successful launch. Use the full returned path for `send_message`. The `model` and `effort` aliases are still accepted.
5. In a new conversation, test a named child and a follow-up. For older conversations, `list_agents` shows the original addresses to reuse.

**Rollback:** Forge 1.x cannot enforce roles or grants created by 2.x. Do not resume 2.x children under 1.x. If you must revert, preserve your newer data separately and use the pre-upgrade backup with the matching plugin.

### Changes

- A single task name now identifies the child in DSH, the UI label, launch metadata and follow-up paths.
- `list_forge_models` exposes configured model descriptions and advertised reasoning efforts on demand instead of repeating the catalog in two tool schemas.
- New assignments live in the child's own session history, not in new JSON files per agent. A local DSH credential authenticates the assignment. Changing the session ID alone no longer loses the role. Moving only the logs to another installation does not transfer trust.
- A fork inherits the parent's Forge role but gets an independent delegation choice. Malformed or unverifiable new assignments fail closed. A delegated session with neither a recorded assignment nor a legacy file cannot delegate through Forge.
- The settings page uses DSH Config Editor for the model list and restricts access to the local owner.

## 1.4.1

Restored the Forge settings page for DSH 0.3.0-rc.4. This is the last version before the named-launch API and log-based assignments.
