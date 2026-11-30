# Styx

A local terminal orchestrator that runs **Google Antigravity (`agy`)**, **Anthropic Claude Code (`claude`)**, and **OpenAI Codex (`codex`)** as an engineering council on a single repository—with hard sector boundaries, cross-vendor border permissions, and automated Leader code reviews.

## How It Works

1. **Deliberate** — All three CLIs inspect the repo in read-only mode, negotiate architecture over a local MCP bus, and let the Council Leader lock `plan.md` and `sectors.yaml`.
2. **Execute** — Each vendor runs concurrently in its own Git worktree and spawns native subagents freely inside its assigned sector.
3. **Cross Borders** — A `PreToolUse` hook (`border-guard`) blocks unauthorized edits outside a vendor's sector. To access another compartment, an agent must request a visa via MCP stating its exact paths and purpose.
4. **Review & Rework** — Once all sectors submit, Styx merges the branches into an integration branch, runs tests, and has the Council Leader review the full diff. Failing sectors loop back for targeted rework.

## Key Features

- **Native CLI Wrapping:** Spawns official `agy`, `claude`, and `codex` binaries directly—preserving each vendor's built-in subagents, tools, and auth.
- **Hard Compartment Isolation:** Separate Git worktrees, isolated runtime ports/env vars, and programmatic path enforcement via `sectors.yaml` + `grants.json`.
- **Diplomatic Write Protocol:** Cross-sector edits default to asking the sector owner to apply the change locally (avoiding merge conflicts), or require a scoped temporary write lock.
- **Live Terminal UI:** Three side-by-side vendor streams, a real-time Council & Border Control feed, and one-keystroke human overrides.
- **Resumable State:** Full session history, visas, and review rounds persisted in `.council/state.db` (SQLite).

## Prerequisites

- **Node.js 22.13+** (uses the built-in `node:sqlite`) & **Git 2.30+**
- Authenticated local CLIs: `agy`, `claude`, and `codex`

## Quick Start

```bash
# Install dependencies and put `styx` on your PATH (plain JS, no build step)
npm install
ln -s "$PWD/bin/styx.js" ~/.local/bin/styx   # or: npm link

# Interactive: splash, then arrow-key menus for everything below
styx

# Verify installed CLIs, Git, hooks, and MCP connectivity
styx doctor

# Run an offline simulation (zero API cost)
styx demo

# Run a council session on your repo
styx run "Build a REST API with auth and a React dashboard" \
  --leader claude \
  --test-cmd "npm test" \
  --max-reworks 3
```

## Terminal UI

Run `styx` with no arguments for the menu: convene the council (goal, members, leader, test command, rework
limit, visa policy), demo, doctor, status or cleanup. Every command also works non-interactively.

During a session the output is a council room: each vendor speaks in its own colour and glyph
(◆ agy, ✻ claude, ◉ codex), code blocks are boxed with line numbers and highlighting (diffs in green/red),
◈ marks council events, ⊘ border blocks and ⇄ visas. A status line shows who is working.
Set `NO_COLOR=1` or pipe the output for plain `[vendor] line` logs.

## TUI Hotkeys

| Key | Action |
| :--- | :--- |
| `a` / `d` | Approve or deny the oldest pending `write_lock` visa |
| `q` | Graceful shutdown (preserves worktrees) |

`--auto-approve` approves every `write_lock` visa without asking.

## MVP status

Working: deliberation → locked `plan.md`/`sectors.yaml` → one worktree per vendor → `border-guard` hook + `styx` MCP bus
(`request_visa`, `send_message`, `read_messages`, `sector_map`) → merge-time sector check → integration branch → tests →
Leader review → targeted rework. Live-checked against `claude` and `codex`; `agy` wiring follows its documented
workspace-plugin format but has not been run live yet.

Not built yet:

- Side-by-side panes: the council room is a single scrolling stream.
- Live streaming of `claude`/`agy` replies: `-p` mode prints each answer when the agent finishes (codex streams its progress).
- Hotkeys `1`/`2`/`3`, `Tab`, `m` (human directive) and `p` (pause).
- Resuming a session: everything is recorded in `.council/state.db`, but `styx run` always starts a new session.
- Multi-round negotiation: deliberation is one proposal per vendor plus a Leader decision.

Known limits:

- Sectors are path prefixes (`api/`, `package.json`), not globs. Paths in no sector are open to everyone.
- The hook can't parse shell commands, so a vendor can write across a border with e.g. `echo > file`.
  Styx catches that when it checks each branch's diff before merging and sends the vendor back to revert it.
- The test command runs in a fresh integration worktree: include setup if you need it, e.g. `--test-cmd "npm ci && npm test"`.
- Styx never merges into your branch; it tells you the integration branch to merge yourself.

## Cleanup

```bash
# Inspect current session status
styx status

# Remove temporary worktrees and integration branches
styx cleanup
```