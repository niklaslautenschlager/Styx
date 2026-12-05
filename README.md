# Styx

A local terminal orchestrator that runs **Google Antigravity (`agy`)**, **Anthropic Claude Code (`claude`)**, **OpenAI Codex (`codex`)** and **OpenCode (`opencode`)**, which brings any other model provider (DeepSeek, Qwen, Kimi, GLM, Grok, Mistral, local models...), as an engineering council on a single repository—with hard sector boundaries, cross-vendor border permissions, and automated Leader code reviews.

## How It Works

The full walkthrough (stages, roles, border layers, MCP bus, files) is in [docs/how-it-works.md](docs/how-it-works.md).

0. **Check** — Every member must answer a one-line prompt first. One that isn't logged in, is out of usage or has an
   OpenCode model that doesn't exist stops the run before anything is created. The menu drops it before you pick the Leader.
1. **Deliberate** — The Council Leader inspects the repo read-only and drafts `plan.md` and `sectors.yaml`. The other members review the draft read-only and raise objections; the Leader revises and locks the plan. Nobody writes code before that.
2. **Execute** — Each vendor runs concurrently in its own Git worktree and spawns native subagents freely inside its assigned sector.
3. **Cross Borders** — A `PreToolUse` hook (`border-guard`) blocks edits outside a vendor's sector, including common shell writes. To access another compartment, an agent requests a visa via MCP stating its exact paths and purpose. Anything that still slips across is reverted after the turn and forwarded to the owner as a change request.
4. **Review & Rework** — Once all sectors submit, Styx merges the branches into an integration branch, runs tests, and has the Council Leader review the diff. Failing sectors loop back for targeted rework, starting from the merged result so they see each other's work; merge conflicts go back to their vendor to resolve.
5. **Deliver** — `styx show` prints the result; `styx export` puts the finished files into your folder (uncommitted, no git needed) or `styx merge` merges it into your branch. The worktrees are removed; the branches stay.

## Key Features

- **Native CLI Wrapping:** Spawns official `agy`, `claude`, `codex` and `opencode` binaries directly—preserving each vendor's built-in subagents, tools, and auth.
- **Hard Compartment Isolation:** Separate Git worktrees (agents never touch your checkout, not even while planning), a port block per vendor (`$PORT`), and path enforcement via `sectors.yaml` + `grants.json`.
- **Diplomatic Write Protocol:** Cross-sector edits default to asking the sector owner to apply the change locally (avoiding merge conflicts), or require a write lock that ends with the requester's turn.
- **Live Terminal UI:** One council-room stream with every vendor's replies and tool calls as they happen, a Border Control feed, and one-keystroke human overrides.
- **Recorded State:** Session history, visas, messages and review rounds in `.council/state.db` (SQLite).

## Prerequisites

- **Node.js 22.13+** (uses the built-in `node:sqlite`) & **Git 2.30+**
- At least one authenticated local CLI: `agy`, `claude`, `codex` or `opencode`. Styx seats the installed ones by default.
  OpenCode uses its configured default model, or the one you pass with `--opencode-model provider/model` (the menu
  lists `opencode models` to pick from, including free ones without an account).
- Reasoning level per vendor: `--effort high` for everyone, or `--effort claude=max,codex=low,agy=medium` (levels
  `low|medium|high|xhigh|max`; the menu asks per vendor). For OpenCode the level is a variant of the model you chose
  (`--opencode-model provider/model --effort opencode=high`), so it needs an explicit model.

## Quick Start

```bash
# Install dependencies and put `styx` on your PATH (plain JS, no build step)
npm install
ln -s "$PWD/bin/styx.js" ~/.local/bin/styx   # or: npm link

# Interactive: a prompt like the vendor CLIs. Type a goal, then follow-ups; /help lists the commands
styx

# Verify installed CLIs, Git, hooks, and MCP connectivity
styx doctor

# Run an offline simulation (zero API cost)
styx demo

# Run a council session on your repo
styx run "Build a REST API with auth and a React dashboard" \
  --leader claude \
  --test-cmd "npm ci && npm test" \
  --max-reworks 3

# Read the result, then get it onto your machine
styx show
styx export   # the files land in this folder, uncommitted
styx merge    # or: a git merge into your current branch

# Or have it exported as soon as the Leader approves
styx run "Build a CLI todo app" --export
```

## Terminal UI

Run `styx` with no arguments for a prompt like Claude Code's or Codex's: a welcome box with the repo and the council,
then an input box. Type a goal and press Enter to convene the council. When it's done you get the prompt back, and the
next goal is a **follow-up**: the council starts from the last result, and `/export` or `/merge` brings everything in
at once. `/new` starts fresh from your checkout instead.

Everything else is a slash command (type `/` for suggestions, Tab completes, ↑ recalls earlier prompts):
`/council` (members, OpenCode model, reasoning level, Leader), `/settings` (test command, rework rounds, visa policy),
`/show`, `/export`, `/merge`, `/new`, `/status`, `/doctor`, `/demo`, `/cleanup`, `/update`, `/help`, `/quit`. The council
defaults to the installed CLIs with claude as Leader. Every command also works non-interactively, and
`styx run "<goal>" --continue <session>` follows up from the command line.

Long goals can be pasted whole: like in the vendor CLIs, a multi-line or long paste shows as `[Pasted text #1 +42 lines]`
and is sent in full when you press Enter (backspace removes it, ctrl+u clears the line).

During a session the output is split into tabs. The **council room** (`0`) holds planning, objections, reviews, mail and
border events. Each member has its own **hall** (`1`..`n`), where its coding turns stream. `Tab` cycles through them.
Each vendor speaks in its own colour and glyph (◆ agy, ✻ claude, ◉ codex, ▣ opencode). Tool calls are dimmed one-liners,
and code blocks are boxed with line numbers and highlighting (diffs in green/red). ◈ marks council events, ⊘ border
blocks and ⇄ visas. The status line shows who is working and for how long, and every turn ends with its duration.
Set `NO_COLOR=1` or pipe the output for plain `[vendor] line` logs.

## TUI Hotkeys

| Key | Action |
| :--- | :--- |
| `0` / `1`..`n` / `Tab` | Council room / a member's hall / next tab |
| `a` / `d` | Approve or deny the oldest pending `write_lock` visa |
| `q` | Stop the session: stops every agent and its subprocesses, commits what they wrote so far to their branches, and returns to the prompt |

`--auto-approve` approves every `write_lock` visa without asking. A `write_lock` call waits up to 2.5 minutes for you
(agy cuts MCP calls off at 3 and codex at 5); the agent then calls again to keep waiting on the same visa.

## MVP status

Working, and run live against `agy`, `claude` and `codex`: leader draft → member objections → locked
`plan.md`/`sectors.yaml` → one worktree per vendor → `border-guard` hook + `styx` MCP bus (`request_visa`,
`send_message`, `read_messages`, `sector_map`) → post-turn sector check → integration branch → tests → Leader review →
targeted rework → `styx show` / `styx export` / `styx merge`.

Sandboxing per vendor:

- `claude` runs Bash in Claude Code's sandbox: writes only inside its worktree, network only to package registries.
- `codex` runs in its `workspace-write` sandbox: writes only inside its worktree, no network.
- `agy` runs with `--dangerously-skip-permissions` and no sandbox. Its `--sandbox` is bypassed by that flag, and without
  it a headless run ends with no answer at the first permission it cannot ask for. The hook still guards its edits.
- `opencode` has no pre-tool hook (2.x plugins can't intercept tools), so Styx turns the sector map into its permission
  rules: its file tools can't write into other sectors or outside its worktree. Its shell is unsandboxed, like agy's,
  and `write_lock` visas aren't available to it (the rules are fixed per turn); `ask_owner` works.

Not built yet:

- Side-by-side panes: one tab is shown at a time.
- Hotkeys `m` (human directive) and `p` (pause).
- Remaining usage per vendor: the CLIs don't report it, so the precheck only finds out whether a member can answer
  right now.
- Resuming a stopped session where it left off: a follow-up (`--continue`, or the next goal in the prompt) starts a new
  session from its result instead.
- More than one negotiation round: the Leader drafts, the members object once, the Leader decides.

Known limits:

- Sectors are path prefixes (`api/`, `package.json`) or globs (`src/**/*.test.js`). Paths in no sector are open to everyone.
- The hook reads common shell writes (`>`, `tee`, `sed -i`, `rm`, `cp`/`mv` targets) as written; it doesn't follow `cd`
  or variables. Whatever slips through is reverted on the vendor's branch after its turn and sent to the owner.
- The test command runs in a fresh integration worktree without `node_modules`: include setup, e.g.
  `--test-cmd "npm ci && npm test"` (the menu suggests that when `package.json` has a test script).
- In round 1 each vendor sees only its own sector's work (the others' arrives at integration), so it can't run the
  whole test suite yet; rework rounds start from the merged result.
- Styx never touches your checkout on its own; `styx export`, `styx merge`, `--export` or the menu do it when you say so.
  Export skips files that already match the result. It writes nothing if any other file differs from where the
  council started (e.g. your own uncommitted edits).

## Cleanup

```bash
# Inspect current session status
styx status

# Remove temporary worktrees and integration branches
styx cleanup
```

## Updating

```bash
styx update   # git pull in the Styx clone, npm install when dependencies changed
```

It updates to the newest commit of the branch your clone is on (`main` for a normal install) and refuses if that clone
has local changes.