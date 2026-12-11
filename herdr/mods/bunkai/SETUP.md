# Setting up bunkai

bunkai shows [kata](https://github.com/martint/kata) code reviews in a Herdr
pane, next to the coding agents working on them. After installing the mod:

## 1. Have kata serve running

bunkai reads and writes reviews through `kata serve`, at
`http://127.0.0.1:7878` unless you change it with **bunkai settings** in
the command palette. Register each repo you review as a workspace:

```sh
kata serve --workspace myrepo=/path/to/myrepo --data ~/.local/share/kata \
  --author "Your Name <you@example.com>"
```

If the pane can't reach kata, it says what's missing and offers to install
jj and kata and to start `kata serve` for the current space's repo, each in
a terminal tab you can watch. Building kata needs Rust (`cargo`) and `bun`.

## 2. Tell your agents about it

Agents work beside a review with the `bin/bunkai` helper (Python 3) and the
kata MCP server. The mod's `AGENTS.md` says how; add it to your agent's
instructions. For Claude Code, put this line in `~/.claude/CLAUDE.md`:

```
@~/.config/herdr-app/mods/bunkai/AGENTS.md
```

and connect the kata MCP server:

```sh
claude mcp add --scope user --transport http kata "http://127.0.0.1:7878/mcp?as=ai-agent"
```

## 3. Add the status bar (recommended)

A block in your layout's status bar gives one-click **refresh** (restart
every review pane with the mod's current code), **+ review** (a review tab
with a terminal beside it) and **auto review** (a review pane for each new
shell tab you open):

```json
{ "type": "block", "size": { "px": 170 }, "content": { "mod": "bunkai", "props": { "bar": true } } }
```

Without it, the palette still has **New review tab**, **Refresh bunkai
panes** and **bunkai settings**; auto review tabs need the bar.

## Optional

- `gh`, signed in: the review's GitHub PRs, merging, and importing a PR by
  link to review and publish it back to GitHub.
- `claude`: tidies the local jj repo in the background after a merge when no
  agent is on the review.
