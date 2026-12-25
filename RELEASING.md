# Releasing Subagent Forge

Keep the package name `dsh-subagent-forge`. Publish from a reviewed commit on `main`. Never move a published tag or reuse a package version. Use a new patch version for fixes.

## Check the candidate

1. Update `version` in `package.json` and add a `## X.Y.Z` heading to `CHANGELOG.md`. Put migration steps and rollback warnings in that section. Keep the README focused on the current interface.
2. Run `npm test` and `node scripts/release-notes.mjs vX.Y.Z`. Inspect `npm pack --dry-run` for missing runtime files or accidental uploads. There is no dependency install or build step.
3. Run the DSH integration suite from the checkout. It uses the installed DSH packages with an offline model adapter and temporary storage. It does not open a user's sessions or install the plugin. For the upgrade test, use a trusted unpacked Forge 1.4.1 release, **not** a directory containing user data.

From PowerShell inside DSH Desktop, with `DSH_INSTALL_DIR` and `DSH_NODE_EXECUTABLE` available:

```powershell
$legacy = 'C:\path\to\unpacked\1.4.1\package'
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE 'test/runtime-v2.mjs' | Out-String
if ($LASTEXITCODE) { throw 'DSH runtime test failed' }
& $env:DSH_NODE_EXECUTABLE 'test/runtime-v2.mjs' --legacy $legacy | Out-String
if ($LASTEXITCODE) { throw 'Upgrade test failed' }
```

The first run covers creation, nested forks, cold resume, a re-keyed test tree, coexistence with native delegation and hot unload. The second runs 1.4.1, then restores its child and creates a 2.x child under the same isolated home. To test the 1.x maintenance package instead, run the second command with `--backport $legacy 'C:\path\to\unpacked\1.4.2\package'` in place of `--legacy $legacy`. These tests do not replace a manual smoke test of the Plugins page, model-list save, restart and Trajectory in a disposable Desktop profile.

### Delegation compatibility check

Run the standalone suite on each target DSH update, not just `npm test`. Both the default and `--backport` suites exercise `lead → A → B → C` through real spawn and fork calls: A and B may delegate, C must be denied a fourth launch. They inspect every model request in that chain, not only the resulting tree. It compares real model requests with and without the preset's native launchers to identify their context contributions independently of Forge. It checks the latest snapshot because older messages are immutable. If the control changes, review the installed `dsh-tool-subagent` registration and the scoped adapter in `lib/registration.js` before releasing. `systemPrompt.context` is public; the `tool:<name>:depth` key convention belongs to the native plugin. If DSH starts filtering those contexts by tool visibility itself, test without the adapter and retire redundant overrides. Do not mask an entire context order or match the warning text.

## GitHub Releases

`.github/workflows/release.yml` tests pull requests, pushes to `main` and `release/**`, and stable release tags on Node 22 and 24. After merging, push an annotated `vX.Y.Z` tag pointing to the tested commit. If the tag already exists locally, check its target and push it; do not recreate it. The workflow rejects a version mismatch or a missing changelog entry. A tag push publishes GitHub release notes from that version's section and attaches the `.tgz`. The repository must allow GitHub Actions to write release contents. A branch push alone never publishes anything.

For the 2.0.0 rollout, also push the historical `v1.4.1` tag once. That commit predates this workflow. It is a source reference, not an instruction to publish an old package to npm.

## npm and DSH updates

A GitHub Release does not publish to npm. Check the registry and ownership first. If the package is not yet registered, the maintainer must authenticate to the public npm registry and complete its first publication from the reviewed release tarball. Never check authentication material into this repository.

```sh
npm whoami --registry=https://registry.npmjs.org/
npm publish ./dsh-subagent-forge-2.0.0.tgz --access public --ignore-scripts --dry-run
# Only after checking the account, version and package contents:
npm publish ./dsh-subagent-forge-2.0.0.tgz --access public --ignore-scripts
npm view dsh-subagent-forge@2.0.0 version dist.integrity --registry=https://registry.npmjs.org/
```

For subsequent releases, configure an [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) with publish permission for `00wz/dsh-subagent-forge`, workflow `release.yml`, environment `npm`. Protect that GitHub environment with release-tag restrictions and approval as appropriate. Trusted publishing requires npm 11.5.1+ and Node.js 22.14.0+; the publishing job uses Node.js 24.

Once the workflow is on `main` and the GitHub release exists, dispatch it against the release **tag**, not a branch. Replace `vX.Y.Z` with the actual tag:

```sh
gh workflow run release.yml --ref vX.Y.Z -f publish_npm=true
```

The job compares the GitHub asset to a fresh `npm pack` of the tag before using OIDC to publish. A mismatch stops the job; investigate rather than bypassing the check. No npm token is stored in this workflow.

After publication, verify a registry installation by package name in a disposable DSH profile. Registry installations can use **Versions** for subsequent compatible releases. A local tarball or Git installation does not switch to the registry automatically. Users who want this channel must select the package name when installing it after publication.
