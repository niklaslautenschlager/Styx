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

- **Node.js 22+** (or **Bun**) & **Git 2.30+**
- Authenticated local CLIs: `agy`, `claude`, and `codex`

## Quick Start

```bash
# Install dependencies & build
npm install
npm run build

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

## TUI Hotkeys

| Key | Action |
| :--- | :--- |
| `1` / `2` / `3` | Focus & scroll `agy`, `claude`, or `codex` pane |
| `Tab` | Focus the Council & Border Control feed |
| `a` / `d` | Manually approve or deny a pending sector access request |
| `m` | Broadcast a human directive to the council |
| `p` | Pause / resume execution |
| `q` | Graceful shutdown (preserves worktrees) |

## Cleanup

```bash
# Inspect current session status
styx status

# Remove temporary worktrees and integration branches
styx cleanup
```
