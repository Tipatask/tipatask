<p align="center">
  <img src="docs/social-preview.jpg" alt="TipΔTask — a control plane for Claude, Codex, and every agent that comes next." width="720">
</p>

# TipΔTask App

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Test](https://github.com/Tipatask/tipatask/actions/workflows/test.yml/badge.svg)](https://github.com/Tipatask/tipatask/actions/workflows/test.yml)
[![Latest release](https://img.shields.io/github/v/release/Tipatask/tipatask?include_prereleases)](https://github.com/Tipatask/tipatask/releases)

TipΔTask is project management toolkit for teams and developers working with AI coding agents: it
turns plans into tasks that Claude Code, Codex or Pi carry out, with one shared view of the
development pipeline for everyone involved. This repository is the desktop app: plan tasks on
a board, hand them to an agent, and watch the work happen in one place. It also keeps a small
knowledge base about your project, so agents start each task with real context instead of
rediscovering your codebase every time.

<p align="center">
  <img src="docs/tipatask-demo-10s-cropped.gif" alt="Animated demonstration of the TipΔTask desktop app interface" width="960">
</p>

Created by Anton Matiienko and Apppixies — <https://tipatask.com>.

## Download

Grab the installer for your system from the
[latest release](https://github.com/Tipatask/tipatask/releases).

| System | File | How to install |
|---|---|---|
| macOS (Apple Silicon) | `TipATask-<version>-arm64.dmg` | Open it and drag TipATask to Applications. |
| macOS (Intel) | `TipATask-<version>-x64.dmg` | Same as above, using the x64 file. |
| Windows | `TipATask.Setup.<version>.exe` | Run the installer. |
| Linux (x64, glibc 2.35+) | `TipATask-<version>.AppImage` | Make it executable and run it. |
| Debian / Ubuntu | `tipatask-app_<version>_amd64.deb` | `sudo apt install ./<file>.deb` |
| Arch / Artix | `tipatask-app-<version>.pacman` | `sudo pacman -U ./<file>.pacman` |

Linux builds need glibc 2.35 or newer. TipΔTask uses the
[`claude`](https://code.claude.com/docs/en/quickstart) and
[`codex`](https://learn.chatgpt.com/docs/codex/cli) command-line
tools you definitely already have, so install and sign in to the ones you want. Pi is included.

## Getting started

These steps are for the installed desktop app: install the package for your system from
[Download](#download), then open TipΔTask. To run or build the app from source, see
[Build from source](#build-from-source).

### Open your project

Choose **Project ▸ Open Project…** and select your project folder. If TipΔTask has not set it
up yet, a setup wizard walks you through it: sign in to TipΔTask in your browser, create or
select a project, name this device and choose your agents.

Claude and Codex use the command-line tools mentioned above, so install and sign in to the
ones you want first. To use the bundled Pi agent, choose **Other Model** in the wizard and set
its provider and model, plus an API key if the provider needs one.

A new project set up this way starts with an empty board and builds its knowledge base as
tasks run. To start a new project from a preset instead, use **Project ▸ Create Project…**.

### Run your first task

The first time a new project opens, it asks whether to start with an objective or a project
discussion. Choose **Dismiss** to follow the steps below; both stay in the left menu, under
**Create** and **Start Chat**.

1. Click **Create** in the left menu, then choose **New Task** in the menu that opens beside
   it. On an empty board, **+ New Task** opens the same form.
2. Fill in **Title** and **Description**. Start with a small change and say what done looks
   like, for example a specific bug fixed or a missing test added.
3. Pick the coding agent under **Agent**. If the form has a **Priority / Batch** field (its
   name follows how your project groups tasks, such as Sprint), choose an existing group or
   a new one so the task shows up on the board.
4. Click **Preview**, check the task, then click **Confirm** to add it to the board.
5. Click **Start** on the task's card. The task window opens on **Agent Terminal**, where you
   can watch the agent work and answer it when it needs input.
6. When the agent is done, read its report under **Edit ▸ Comments** in the task window
   (double-click the card to reopen it), and review the code changes in your editor or Git
   tool. Whether the agent commits or merges is up to your project's settings.

### Project files, import and export

TipΔTask adds the files your agents need to your project folder. They are yours to edit, and
reopening the project keeps them up to date. Tasks are stored on <https://web.tipatask.com>
by default; to use your own server, set `API_BASE_URL` in the project's
`.tipatask/config.json`.

**Project ▸ Export…** saves the open project as one `.zip`: its knowledge base (`CLAUDE.md`,
`AGENTS.md`, `ai/CONVENTIONS.md`, `ai/architecture/*.md`) and every task that is not closed,
with the sprints, tags and statuses those tasks use.

**Project ▸ Import…** turns such a `.zip` into a new project. Once the archive checks out, you
name the project and pick its folder and agents; TipΔTask then creates the project, writes the
knowledge base files into the folder (files already there are kept) and adds the tasks to their
sprints. If an import fails partway, the project it started is removed, so you can import again.

### macOS permissions

On macOS the first launch explains, then asks once for notification, microphone and folder
access (Desktop, Documents, Downloads and your open projects), so an agent never stops mid-task
waiting on a system prompt. Agents also need Screen Recording and Accessibility for computer use,
to see the screen and work in apps when they check their changes: while either is off, each
launch shows one prompt that names it and opens its System Settings pane, until you turn it on or
choose Don't Ask Again. You can change all of these later in System Settings.

### Updating

To update, install a newer release (or pull and rebuild) and reopen your project.

## Build from source

Every installer in the [Download](#download) table is produced by
[electron-builder](https://www.electron.build) from the scripts in `package.json`. Output
lands in `dist-electron/`.

### Requirements

- **Node.js** `>=22.19.0` (`engines.node`; `.nvmrc` pins 22.22.1, so `nvm use` picks it up) and
  **npm** `>=10`. `npm ci` fails fast on an older Node (`preinstall` runs
  `scripts/check-node-version.js`).
- **A C/C++ toolchain**, because `node-pty` is a native module:
  Xcode Command Line Tools on macOS; Visual Studio Build Tools (C++ workload) and Python on
  Windows; `build-essential` and `python3` on Linux.
- **Linux only, for the pacman package:** `libarchive-tools` and `zstd`
  (`sudo apt-get install libarchive-tools zstd` on Debian/Ubuntu). AppImage and deb need nothing
  extra.

### Run the app from source

```bash
git clone https://github.com/Tipatask/tipatask.git
cd tipatask
nvm use
npm ci
npm run electron
```

See [`ELECTRON_BUILD.md`](ELECTRON_BUILD.md) for platform-specific setup and packaging. Once the
app opens, continue with [Open your project](#open-your-project).

### What `npm ci` does

`postinstall` (`scripts/postinstall.js`) runs `electron-rebuild -f -w node-pty` so `node-pty`
matches Electron's ABI, marks `node-pty`'s `spawn-helper` executable (macOS/Linux), patches the
development Electron's name and icon (macOS only), and finally checks that npm installed the
right-platform `esbuild`. The rebuild is best effort: it only warns if it cannot run (for
example with `ELECTRON_SKIP_BINARY_DOWNLOAD=1`), but the `esbuild` check decides whether the
install succeeds.

### Packaging scripts

| Script | What it does |
|---|---|
| `npm run electron` | Build the client and open the app from source. No installer. |
| `npm run electron:pack` | Build an unpacked app directory (`electron-builder --dir`) for the OS and CPU you are on, for example `dist-electron/mac-arm64/TipATask.app` or `dist-electron/linux-unpacked/`. No installer, **does not change the version.** Fast smoke test. |
| `npm run electron:ci:mac` / `:win` / `:linux` | Stage the Pi and sherpa-onnx bundles, build the client, then package for that OS. **Does not change the version.** This is what CI runs. |
| `npm run electron:dist:mac` / `:win` / `:linux` | Same as `electron:ci:*`, but first bumps the patch version in `package.json` and `package-lock.json` (`scripts/bump-version.js`). |
| `npm run electron:dist` | The bumping build for macOS, Windows and Linux in one command. See the cross-build notes below before using it on a Mac. |

For a local installer you just want to try, use `electron:ci:*` so your working tree's version
stays put. Use `electron:dist:*` only when you mean to bump.

### macOS

```bash
nvm use
npm ci
npm run electron:ci:mac
```

Produces `dist-electron/TipATask-<version>-arm64.dmg` (Apple Silicon) and
`dist-electron/TipATask-<version>-x64.dmg` (Intel). Both architectures are built in one run.
Local builds automatically use a valid Developer ID Application (or compatible development)
certificate and its private key from your keychain. `build.mac.identity` is left unset so
electron-builder can discover it. Set `CSC_NAME` to a name/Team ID substring to select a
certificate, or provide a `.p12` through `CSC_LINK` and its password through `CSC_KEY_PASSWORD`.
Explicit signing credentials must be valid; they do not silently fall back.

With no certificate, the `beforePack` hook selects ad-hoc signing for both architectures.
To test that path on a Mac with a certificate, leave `CSC_NAME` and `CSC_LINK` unset and run
`CSC_IDENTITY_AUTO_DISCOVERY=false npm run electron:ci:mac`. Hardened runtime and the same
entitlements apply to both paths. Local builds are not notarized by default; macOS may ask
you to allow the app on first launch (**System Settings ▸ Privacy & Security ▸ Open Anyway**).

For an unpacked check without bumping the version, run `npm run electron:pack -- --mac --arm64`
(use `--x64` for Intel), then `codesign --verify --deep --strict dist-electron/mac-arm64/TipATask.app`
and `codesign -dv --verbose=4 dist-electron/mac-arm64/TipATask.app` (Intel: `dist-electron/mac/`).
Certificate signing shows `Authority` and `TeamIdentifier`; the fallback shows `Signature=adhoc`
and `TeamIdentifier=not set`.

Building the x64 dmg on an Apple
Silicon Mac rebuilds `node-pty` for Intel; if `node-gyp` fails with a missing `distutils`, point
`PYTHON` at Python 3.11 or older (adjust the path to your installation):

```bash
PYTHON=/usr/local/bin/python3.10 npm run electron:ci:mac
```

Use `PYTHON`, not `npm_config_python`: Python is a node-gyp setting, and current npm warns
about the unsupported `python` config before the build starts. The packaging hooks translate
the legacy variable for nested npm and native rebuilds, but cannot prevent that outer npm
warning. See [`ELECTRON_BUILD.md`](ELECTRON_BUILD.md) for signing and distribution.

### Windows

```bash
nvm use
npm ci
npm run electron:ci:win
```

Produces `dist-electron/TipATask Setup <version>.exe` (assisted per-user NSIS installer, x64; its
details list names each install step). It is unsigned, so SmartScreen warns on install. `nvm`
itself is not available on Windows; install a matching Node (for example with nvm-windows)
before `npm ci`.

### Linux

```bash
nvm use
npm ci
npm run electron:ci:linux
```

Produces `dist-electron/TipATask-<version>.AppImage`, a `.deb`, and a pacman package
(`tipatask-app-<version>.pacman`), all x64. The official builds are compiled on Ubuntu 22.04, which sets the
glibc 2.35 floor mentioned above; a build on a newer distro needs a correspondingly newer glibc
to run.

### Cross-building Windows and Linux on a Mac

Short version: build each OS on that OS, and use GitHub Actions to do all three.

- **What works on a Mac.** The macOS dmgs (both architectures), and unpacked/unsigned output.
  Nothing here needs signing certificates.
- **What does not.** `node-pty` is a native module compiled per platform, and `node-gyp` cannot
  cross-compile it from macOS to Windows or Linux. Running `electron:ci:win`, `electron:ci:linux`
  or `electron:dist` on a Mac can therefore leave you with an installer whose terminal support is
  missing or broken. Treat that output as unsupported. The sherpa-onnx voice packages are not the
  problem: `scripts/stage-sherpa-bundle.js` installs the prebuilt package for every platform.
  The bundled Pi CLI is staged for the machine you build on, so it also belongs to the host.
- **Local fallbacks.** Build on a real Windows or Linux machine or VM. For Linux you can also run
  the same `npm ci` and `npm run electron:ci:linux` inside a Linux container (for example
  electron-builder's `electronuserland/builder` image, or an Ubuntu 22.04 image with the
  requirements above). This is an option, not a path the project tests.
- **Supported release path.** [`.github/workflows/build.yml`](.github/workflows/build.yml)
  ("Build installers") builds all three on native runners (`macos-latest`, `windows-latest`,
  `ubuntu-22.04`). It runs on a pushed `v*` tag, or manually from the Actions tab with
  **Run workflow**, where you can tick which of macOS, Windows and Linux to build. Each leg
  uploads its installers as a build artifact; a tag push also attaches them, with a
  `SHA256SUMS` file, to a **draft** GitHub Release whose body is `docs/releases/<tag>.md`.
  The tag must match the `version` in `package.json`. See [`RELEASING.md`](RELEASING.md).

More: [`ELECTRON_BUILD.md`](ELECTRON_BUILD.md) for signing and distribution,
[`RELEASING.md`](RELEASING.md) for releases, [`CONTRIBUTING.md`](CONTRIBUTING.md) for
development.

## Project layout

Where things live, top level first. Paths marked *generated* are not committed.

```text
todo-server.js        Local HTTP/WebSocket server entry (port 4455)
build.js              esbuild bundler for the client (writes dist/)
main.js               Electron main process entry
main/                 Window, menu, IPC and notification helpers for main.js
preload.js            Renderer bridge exposed to the UI
src/
  client/             Browser UI: task board, objective chat, terminal console, notifications
  server/             WebSocket handlers, agent sessions, API backend, git merge, voice input
    task-agent/       Agent plugins (Claude, Codex, Pi) behind one BaseTaskAgent interface
    providers/        Objective-chat providers (Claude, Codex, Gemini, Pi) and dispatch
  cli/                Setup, sign-in and task import/export command-line tools
  mcp/                Local MCP server that gives agents task and knowledge-base tools
bin/                  mcp-node (Node version resolver) and the bundled pi launcher
scripts/              Postinstall, bundle staging, version bump, license notices, release notes, draft release, probes
vendor/
  pi/                 Staged Pi Coding Agent bundle (shipped outside the asar)
  voice-models/       Local speech models, downloaded on first use (not committed)
fixtures/             Recorded terminal output used by the attention-detection probes
templates/            Files written into a project when it is opened
assets/               App icons, splash and about pages
build/                macOS entitlements for packaging
docs/                 README images; docs/releases/<tag>.md holds each release's notes
dist/                 Client bundle (generated)
dist-electron/        Installers from the packaging scripts (generated)
```

Tests sit next to the code they cover as `*.test.js`; `npm test` runs them all. Per-module
design notes are kept by the maintainers in the parent repository's `ai/architecture/`
folder, which is not part of this repository.

Effective project preferences come from the signed-in account’s API settings. Local
preference mirrors live in `project-settings/` under the application user-data directory
(the server checkout during source development). This ignored runtime directory contains
separate cache files for each API server, project, and account; credentials stay outside it.

## Contributing and security

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). To report a
vulnerability, see [`SECURITY.md`](SECURITY.md).

## License

Apache License 2.0 — see [`LICENSE`](LICENSE). Copyright 2026 Anton Matiienko and Apppixies.

You're free to use, modify and fork TipΔTask, including commercially. Please keep the
[`NOTICE`](NOTICE) file and license with anything you distribute, and mark files you
changed. The TipΔTask and Tipatask names and logos aren't part of the license, so give your
fork its own name and credit the original, for example: *"Based on TipΔTask by Anton
Matiienko and Apppixies (https://github.com/Tipatask/tipatask)"*.

TipΔTask bundles the [Pi Coding Agent](https://github.com/earendil-works/pi) (MIT). Keep
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) too — it credits every third-party
package in the app, and is also under **Help ▸ Third-Party Licenses**.

## Launching an agent from a shell

Run the project-bound launcher using the Node version pinned by this checkout:

```sh
node /path/to/tipatask/src/cli/launch-agent.js codex --project-root /path/to/project
```

Replace `codex` with `claude` or `pi`. Refresh the agent harness in the Task App first;
its local MCP registration records the runtime and account-store locations. A packaged
install runs the same script inside `app.asar` with its Electron executable and
`ELECTRON_RUN_AS_NODE=1`. The launcher supplies current credentials internally; do not
copy tokens into commands, shell profiles, or tracked configuration. Gemini is supported
only as a read-only objective-chat provider, not as a Task App terminal or task chat.

Claude requires a CLI that supports `headersHelper`; reconnecting MCP rereads the account
store. Codex reads bearer credentials from its launch environment, so restart it after
changing accounts or renewing credentials. Global Codex configuration has no default
Tipatask project: the launcher selects the project's `.codex` home. Pi has no MCP and
uses the credential-safe `src/cli/task-tools.js` command described in its task prompt.
