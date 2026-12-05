# How Styx works

Styx is a plain Node.js program (no build step) that drives the vendors' own CLIs (`agy`, `claude`, `codex`,
`opencode`) as child processes. It never calls a model API itself. Everything a session does is ordinary git
(worktrees and branches) plus one SQLite file.

## A session, step by step

`styx run "<goal>"` (or *Convene the council* in the menu) goes through these stages, all in `src/run.js`:

1. **Precheck.** Every member gets a one-line prompt (`Reply with exactly: OK`) in a temp folder, with a 2-minute
   limit. A member that exits with an error, says nothing or times out is reported and the run stops before anything
   is created. This catches a CLI that isn't logged in, a used-up usage limit or an OpenCode model that doesn't exist.
   The menu runs the check right after you pick the members, then lets you choose only from the ones that answered.
2. **Worktrees.** One git worktree per member plus one `integration` worktree, all under `.council/worktrees/`, on
   branches `styx/<session>/<vendor>` and `styx/<session>/integration`. They start from your `HEAD`, or from an empty
   commit in a repo without commits. Your own checkout is never touched, and uncommitted changes in it are not seen.
3. **Deliberation (read-only).** The Leader drafts `{plan, sectors, tasks}` as JSON. The other members review it and
   answer `{agree, objections}`. If anyone objects, the Leader revises once. Anything changed on disk during this phase
   is thrown away. The locked plan is written to `.council/plan.md` and `.council/sectors.yaml`.
4. **Rounds.** All members work in parallel, each in its own worktree. After a turn Styx commits the worktree and runs
   the *post-turn sector check* (see below). Mail sent during the round is then delivered in one extra turn to each
   recipient.
5. **Integration.** The integration worktree is reset to the base and every member branch is merged in. If a merge
   conflicts, Styx merges the others' work into that member's worktree and the member resolves the conflict next round.
6. **Tests.** `--test-cmd` runs in the integration worktree (shell, 30-minute limit, the last 200 lines are kept).
7. **Review.** Styx writes `.styx-review.md` (diff stat, test output, problems, the diff capped at 3000 lines) into
   the integration worktree. The Leader reads it read-only and answers `{approved, summary, rework}`.
8. **Rework.** Members with feedback, conflicts or failing tests get a new turn. First their worktree is updated with
   the merged result so they can test against everyone's work. This repeats until the Leader approves or
   `--max-reworks` is reached.
9. **Delivery.** The worktrees are removed and the branches stay. `styx show`, `styx export` or `styx merge` gets the
   result out.

## Roles of an agent turn

| Role      | Writes? | Where                  | Used for                               |
| :-------- | :------ | :--------------------- | :------------------------------------- |
| `ping`    | no      | a temp folder          | the precheck                           |
| `plan`    | no      | the Leader's worktree  | draft and revision                     |
| `consult` | no      | the member's worktree  | objections to the draft                |
| `exec`    | yes     | the member's worktree  | rounds, mail, rework                   |
| `review`  | no      | integration worktree   | the Leader's verdict                   |

How each CLI is started for a role is in `command()` in `src/vendors.js`, and how its JSON stream is read is in
`reader()` in the same file.

| Vendor     | Read-only roles               | `exec`                                                                 |
| :--------- | :---------------------------- | :--------------------------------------------------------------------- |
| `claude`   | `--permission-mode plan`      | `acceptEdits`, border-guard as a PreToolUse hook, Bash sandbox, MCP bus |
| `codex`    | `-s read-only`                | `-s workspace-write`, border-guard hook, MCP bus                        |
| `agy`      | border-guard with `--readonly` | border-guard and MCP bus through a workspace plugin in `.agents/plugins/styx` |
| `opencode` | all edits denied              | the sector map as permission rules, MCP bus                            |

The reasoning level (`--effort`) is passed as each CLI's own flag. For OpenCode it is a variant of the chosen model
(`-m provider/model#variant`).

## Sectors and the border

A sector is a list of path prefixes (`api/`, `package.json`) or globs (`src/**/*.test.js`). The longest match decides
who owns a path. A path that is in no sector is open to everyone (`src/sectors.js`).

Edits are checked in three layers:

1. **border-guard** (`src/guard.js`) runs before every tool call of claude, codex and agy. It pulls the target paths
   out of the tool input, including common shell writes such as `>`, `tee`, `sed -i`, `rm` and the targets of
   `cp`/`mv`, and blocks a write into another sector, outside the worktree, or into Styx's own files. If the guard
   itself fails, it blocks (fails closed).
2. **OpenCode rules.** OpenCode has no pre-tool hook, so the sector map becomes its `permission.edit` rules.
3. **Post-turn sector check** (`police` in `run.js`). After each turn, every changed file outside the member's sector
   (and not covered by a visa) is reverted on its branch. The diff is mailed to the owner. This catches whatever the
   first two layers missed.

## The MCP bus

Each member gets a stdio MCP server named `styx` (`src/mcp.js`). All of them share `.council/state.db`.

- `request_visa(paths, purpose, mode)`: `ask_owner` (preferred) mails the owner a change request. `write_lock` waits
  up to 2.5 minutes for you to press `a` or `d`, or for `--auto-approve`. An approved lock lasts until the
  requester's turn ends and is written to `.council/grants.json`, which the guard reads.
- `send_message(to, text)`: mail to one member or `all`. It also shows up in the council room.
- `read_messages()`: unread mail and visa requests.
- `sector_map()`: who owns what, plus active grants.

## Files

```
.council/
  state.db        sessions, rounds, visas, messages, events (SQLite, WAL)
  plan.md         the locked plan of the last session
  sectors.yaml    the locked sector map (read by guard, MCP bus and OpenCode rules)
  grants.json     active write_lock grants
  worktrees/      one checkout per member + integration, removed after the run
```

`.council/`, `.agents/plugins/styx/` and `.styx-review.md` are added to `.git/info/exclude` so they never end up
in a commit.

## The terminal

- **Prompt** (`src/tui.js`): a welcome box and an input box like the vendor CLIs. A goal convenes the council (after
  the precheck), slash commands do the rest (`/help`). Prompts after a session are follow-ups on its result.
- **Follow-ups**: `run(goal, { from })` starts the worktrees from `styx/<from>/integration` and stores the earlier
  session's base, so `show`, `export` and `merge` of the follow-up carry both sessions. The Leader is told it is a
  follow-up to the earlier goal.
- **Stopping** (`q`, ctrl+c, SIGINT): every agent process group gets SIGTERM, then SIGKILL after 5 s. Running and later
  turns reject, `run()` unwinds, commits what each member wrote so far to its branch, removes the worktrees and marks the
  session `stopped`. The prompt comes back; the CLI exits with code 1.
- **Session view** (`src/render.js`): tabs. `0` is the council room: planning, objections, reviews, mail, border
  events and Styx messages. `1`..`n` are each member's hall, where its coding turns stream. `Tab` cycles through
  them. Every tab keeps its own scrollback. The status line shows who is working and for how long, and each turn
  ends with `… turn done in 2m13s`.
- Without a TTY, or with `NO_COLOR=1`, everything prints as one plain `[vendor] line` log.

## Getting the result

- `styx show [session]`: the diff against where the session started.
- `styx export [session]`: writes the result into your folder as uncommitted files. Files that already match the
  result are skipped, so a partial or repeated export finishes cleanly. If any other file differs from the session's
  starting point (your own edits), nothing is written.
- `styx merge [session]`: a `git merge` of the integration branch into your current branch.

Without a session id these commands use the latest session that got as far as at least one round.

## Source map

| File                 | What it does                                                    |
| :------------------- | :-------------------------------------------------------------- |
| `bin/styx.js`        | argument parsing, command dispatch                              |
| `src/run.js`         | the session loop, precheck, agent processes, hotkeys            |
| `src/vendors.js`     | CLI command lines and stream readers per vendor                 |
| `src/guard.js`       | border-guard hook                                               |
| `src/mcp.js`         | MCP bus server and a minimal client                             |
| `src/sectors.js`     | sector ownership                                                |
| `src/commands.js`    | doctor, status, show, export, merge, cleanup, demo              |
| `src/tui.js`         | splash and menus                                                |
| `src/render.js`      | council-room renderer, tabs, status line                        |
| `src/fake-agent.js`  | offline stand-in for every CLI (`styx demo`, tests)             |
