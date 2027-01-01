# loom

[![CI](https://github.com/Tjabooo/loom/actions/workflows/ci.yml/badge.svg)](https://github.com/Tjabooo/loom/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/Tjabooo/loom?include_prereleases&sort=semver)](https://github.com/Tjabooo/loom/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A desktop workspace for Claude Code: every sub agent side by side, code changes as they happen, and colours that follow your desktop.

![A thread with three sub agents working next to the code they change](docs/screenshot.png)

## Features

- **Sub agents side by side.** Each one gets a lane with its own text, tool calls, code, time and tokens. In the
  conversation, a coloured line branches off where an agent starts and joins again where it ends.
- **Code changes live.** Code appears while it is being written, and the diff of the whole thread updates as files
  land: commits, uncommitted edits and new files together. A dot shows which agent touched a file. Agents working in their
  own git worktree can be picked separately.
- **Images.** Paste, drop or attach them. Screenshots an agent reads or makes show up inline.
- **The wall.** Everything running on the machine in one grid, including Claude Code sessions in your terminals.
  Agents a lead session started sit in a tree under it, also when they were launched through systemd. Follow them
  live, move one into loom with the same conversation, or make a copy.
- **Agents survive.** Every thread is its own process. Close the window or restart the server and they carry on.
- **All your machines.** Start a thread at your desk and go on with it from the laptop: linked machines show each other's threads,
  word by word, and you can answer, approve, stop or start threads on either one. The work keeps running where it started.
- **Several accounts.** The exact 5-hour and weekly usage of each one, and the time left until it resets, are always visible, and a thread that runs out can continue on another account
  with the same conversation. **Add an account** signs in to another one in your browser and gives it the next free
  folder (`~/.claude-2`, `~/.claude-3`…).
- **Colours from your desktop.** loom follows the palette file of [pattern](https://github.com/Tjabooo/pattern) and
  recolours at once when the theme changes. `Ctrl+K` switches the theme for the whole desktop.
- Permission requests with the actual diff or command, questions and plans as cards, slash commands, `@file`, separate
  worktrees per thread, desktop notifications, and picking up any earlier session.

No dependencies: plain Node.js, no build step.

## Install

Linux with systemd, Node.js 22+, [Claude Code](https://code.claude.com) signed in, and a Chromium-based browser for the window.

```sh
git clone https://github.com/Tjabooo/loom && cd loom && ./install.sh
```

This links `loom` into `~/.local/bin`, adds a launcher entry and starts `loom.service`. `./install.sh --target NAME.target`
ties the service to a session target instead. Update with `git pull && ./install.sh`; running threads are left alone.

## Usage

`loom` opens the window. `loom url` prints an address with its key, for another browser on the same machine.

| Key | |
| --- | --- |
| `Ctrl+N` | New thread |
| `Ctrl+E` | The wall |
| `Ctrl+K` | Go to a thread, or change the theme |
| `Alt+1` `Alt+2` `Alt+3` | Thread, agents, changes |
| `Alt+↑` `Alt+↓` | Previous or next thread |
| `Alt+←`, mouse back | Where you were before |
| `Shift+Tab` | Permission mode |
| `Esc` | Stop the current turn; from an agent, back to its lead |

## Configuration

Everything has a default. To change something, copy [examples/config.json](examples/config.json) to
`~/.config/loom/config.json` and restart the service. Accounts are found by themselves (`~/.claude`, `~/.claude-*`) unless you list them.
`onAccountAdded` is a command to run after loom added one, as a list (`["~/bin/share-settings"]`); it gets `ACCOUNT_ID` and `ACCOUNT_DIR`.

Without pattern, any program can write the palette file: JSON with `colors` (`bg`, `panel`, `raised`, `line`, `fg`,
`subtext`, `dim`, `accent`, `accent2`, `alert`, `ok`, `info`, `warn`, …) and `term` (16 terminal colours).

### Several machines

Install loom on each one, make sure they reach each other with `ssh` and a key, and list the others in `config.json`:

```json
{ "machines": [{ "id": "desktop", "ssh": "my-desktop" }] }
```

`ssh` is a host from your SSH config, `label` is an optional name to show, and `loom` is the path to the command there if it isn't
`~/.local/bin/loom`. The name of the machine itself is its hostname, or `name`. List the machines on both sides to see threads both ways.
A thread needs its machine to be awake; until then it is shown as not connected. Accounts with the same id are taken to be the same account.

## How it works

`src/server.mjs` serves the window and an event stream. Each thread runs in a detached `src/runner.mjs`, which drives the `claude`
command through its streaming JSON protocol, keeps a journal in `~/.local/share/loom/threads` and listens on a unix socket.
Sessions in terminals are followed by reading Claude Code's transcripts. That protocol and those files can change
between Claude Code versions; `src/convert.mjs` and `src/sessions.mjs` are where that would show.

Links between machines (`src/link.mjs`) are SSH tunnels to the other server, open while a loom window is. Nothing is copied: a request
about a thread goes to the machine that runs it, and its events come back through the same tunnel.

The server listens on `127.0.0.1` only and checks a key, the host and the origin on every request, because whoever reaches it can
run commands as you. Don't put it on a network; link machines over SSH instead.

```sh
npm test      # or: node --test test/*.test.mjs
```

The tests use a stand-in for Claude Code, so they need no account.

## License

MIT
