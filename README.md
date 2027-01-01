# herdit

A Mac app for [Herdr](https://herdr.dev). See which agents need you, browse worktrees, and clean up old branches.

## Install

Needs macOS 14+, Xcode command line tools, Node 20+, git 2.41+ and a running Herdr. `gh` is optional. Without it, pull request info is missing and squash merges land in "Check first" or "Keep".

```bash
npm run build
```

```bash
cp -R build/herdit.app /Applications/
```

Then open herdit like any other app. It is signed for your own Mac only, so build it again on another one.

To watch a named Herdr session instead of the default one:

```bash
open --env HERDR_SESSION=my-session /Applications/herdit.app
```

## How it works

```mermaid
flowchart LR
  App[herdit.app window] -- polls every 3 s --> Server[server.mjs, inside the app]
  Server -- JSON socket --> Herdr
  Server --> Git[git.mjs]
  Git --> git
  Git --> gh
```

- **Projects** are the git repos that any open Herdr pane sits in.
- **Wait times** start when the dashboard first sees a state, because Herdr gives no timestamps. `5 min+` means "at least 5 minutes".
- **Your commits** counts commits whose committer is your git email, on local branches, by day. Commits made on GitHub, such as squash merges, are left out.
- **The server** starts with the app on a random port and stops when you quit.

## Live terminal

The worktree page shows a live copy of its pane. Click in it to type. Typing goes straight to the real pane, and both views stay in step. Click outside or press ⌘K to stop.

It uses Herdr's read-only `observe` stream, so it never resizes your pane. It shows what is on screen now, without scrollback. The display is [xterm.js](https://xtermjs.org) 6.0.0 (MIT), kept in `public/xterm`.

## Branch cleanup rules

Keep rules always win. Every branch is checked again right before it is deleted.

| Group | Branches |
|---|---|
| Keep | Default, `main`, `master`, `develop`, checked out in the main folder, open Herdr pane or agent, uncommitted files, locked, unpushed, never pushed, open PR, recently active |
| Safe | Merged (merge, rebase or squash PR) and no worktree folder left |
| Check first | Merged but a clean worktree is still there, commits since the merge, upstream gone, stale |

Only local branches and worktrees are deleted. After a delete you get the command that brings each branch back.

## Safety

The server can type into your terminals. It listens on 127.0.0.1 only, and refuses requests from websites.

## Test

```bash
npm test
```
