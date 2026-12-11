# Kata reviews inside Herdr

Applies only when `$HC_TERMINAL_ID` is set and
`~/.config/herdr-app/mods/bunkai/bin/bunkai` exists: you're an agent
in a Herdr window with the bunkai mod.
There, each review the person has open is a tab, and the agents working
on a review sit beside it. `bunkai` below means that full path; it
isn't on `PATH`.

- **Start of a task:** run `bunkai`. It prints your `primary` review
  (`<repo>/<number>`, or null) and `open`, the reviews open in your
  space. Work on the primary one; the others are context you may read
  with `get_review` but shouldn't act on unasked.
- **After `create_review`:**
  - With no primary review, run `bunkai assign <repo>/<number>`. It
    opens the review's tab, makes it your primary review and moves you
    into that tab. The person's view follows you only if they were
    looking at your tab.
  - With a primary review already, run `bunkai open <repo>/<number>`,
    then ask the person in your reply whether to make it your primary
    review, and run `bunkai assign …` only if they agree.
- **Messages from the review pane:** while you have a primary review,
  keep `bunkai wait` running in the background (in Claude Code, a Bash
  call with `run_in_background`). It ends when the pane has something
  for you, such as comments the person published or a request to tidy
  up after a merge, and prints them as `messages`. Act on them, then
  start `bunkai wait` again. `bunkai` also prints any messages that
  arrived while nothing was waiting. A message can rarely arrive twice;
  check the review's state before acting on it again.
- Use only `<repo>/<number>` values that `list_reviews`, `create_review`
  or `bunkai` gave you. Never select tabs or focus panes yourself:
  what the person is looking at is theirs.
