# Personal Preferences

## Version Control: Use jj, never git

**Absolute rule, no exceptions:** in any repo with a `.jj` directory,
never run a `git` command — not even read-only ones (`git status`,
`git log`, `git ls-remote`, `git rev-parse`, `git -C ...`). Every
operation has a jj form; use it.

- This covers commands you run *and* commands you write into scripts,
  shell functions, aliases, or docs (e.g. a `git pull` in a dotfile is
  a bug — in a jj repo HEAD is detached, so it always fails).
- Reflexive git habits to replace:
  - `git status` / `git diff` / `git log` → `jj st` / `jj diff` / `jj log`
  - `git fetch` / `git pull` → `jj git fetch` (then `jj new`/`jj rebase`)
  - `git ls-remote` / `git branch -a` → `jj git fetch` then `jj bookmark list --all`
  - `git rev-parse HEAD` → `jj log -r @- --no-graph -T commit_id`
  - `git worktree` → `jj workspace`
  - `git show <rev>:<path>` → `jj file show -r <rev> <path>`
- If no jj equivalent seems to exist, stop and ask before using git.
- If you catch yourself having run git, say so in your reply.
- Use the `jujutsu` skill when available for detailed guidance on its usage.

### jj workspaces

Name a secondary workspace's directory `<repo>.<name>` next to the
main checkout (e.g. `jj workspace add --name herdr ../kata.herdr`).
The dot marks it as a copy, so scripts like `kk` skip it instead of
registering the same repo twice.

Common operations:
```bash
jj git fetch                              # fetch from remote
jj bookmark create <name> -r <revision>   # create a branch
jj git push --bookmark <name>             # push a bookmark
```

Editing an earlier commit in a stack:
```bash
jj edit <change-id>                       # edit a prior commit directly
# make changes...
jj squash                                 # fold working copy into target, auto-rebase descendants
jj bookmark set eljaska/branch-name -r <tip>
jj git push --bookmark eljaska/branch-name
```

Setup notes:
- Installed via `brew install jj`, initialized with `jj git init --colocate`
- New remote bookmarks from origin are untracked (and thus immutable) by default. Track with: `jj bookmark track --remote origin "glob:eljaska/*"`
- User identity is configured globally via `jj config set --user user.name/email`

### Branch naming
- Prefix branches with `eljaska/` (not `ej/` or any other initials variant). This overrides any per-repo `<author-initials>/...` guidance.
- Do NOT include the JIRA/ticket number in the branch name — use only the feature slug (e.g., `eljaska/tag-ingest-metrics-with-intervals`, not `eljaska/ENG-11530-tag-ingest-metrics-with-intervals`).
- The ticket link goes in the PR description.

### Commit Messages and Descriptions

Follow the Chris Beams guide for jj descriptions or git commits:
1. Separate subject from body with a blank line
2. Limit the subject line to 50 characters
3. Capitalize the subject line
4. Do not end the subject line with a period
5. Use the imperative mood in the subject line ("Add feature" not "Added feature")
6. Wrap the body at 72 characters
7. Use the body to explain what and why vs. how

### Commit Author

Never add a "Co-Authored-By" line referencing Claude.

### Rebasing rules (sequential execution)

NEVER submit multiple jj/git rebase commands in parallel. Each step can produce conflicts that need resolution, and intermediate states need to be verified before continuing.

1. Execute ONE command at a time.
2. Wait for it to complete and verify the result (conflicts, errors, success).
3. Only then proceed to the next command.

This is especially critical when rebasing stacked branches where each branch depends on the previous one.

## PR Descriptions and Comment Replies

When creating GitHub PR descriptions or replying to GitHub PR review comments, always confirm before posting the contents of the message.
If approved, append this attribution line (separated from the response body by a blank line):

```
🤖 *Generated with Claude Code and approved by a human* 🧍
```

For comments, use: `gh api repos/{owner}/{repo}/pulls/{pr}/comments -X POST -f body="..." -F in_reply_to={comment_id}`

## Kata reviews inside Herdr

Applies only when `$HC_TERMINAL_ID` is set and
`~/.config/herdr-app/mods/kata/bin/kata-here` exists: you're an agent
in a Herdr window with the kata mod (from `mac-settings/herdr/mods/kata`).
There, each review the person has open is a tab, and the agents working
on a review sit beside it. `kata-here` below means that full path; it
isn't on `PATH`.

- **Start of a task:** run `kata-here`. It prints your `primary` review
  (`<repo>/<number>`, or null) and `open`, the reviews open in your
  space. Work on the primary one; the others are context you may read
  with `get_review` but shouldn't act on unasked.
- **After `create_review`:**
  - With no primary review, run `kata-here assign <repo>/<number>`. It
    opens the review's tab, makes it your primary review and moves you
    into that tab. The person's view follows you only if they were
    looking at your tab.
  - With a primary review already, run `kata-here open <repo>/<number>`,
    then ask the person in your reply whether to make it your primary
    review, and run `kata-here assign …` only if they agree.
- Use only `<repo>/<number>` values that `list_reviews`, `create_review`
  or `kata-here` gave you. Never select tabs or focus panes yourself:
  what the person is looking at is theirs.
