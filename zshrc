# If you come from bash you might have to change your $PATH.
# export PATH=$HOME/bin:$HOME/.local/bin:/usr/local/bin:$PATH
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"
export PATH="$HOME/.cargo/bin:$PATH"
export PATH="$HOME/go/bin:$PATH"

# Path to your Oh My Zsh installation.
export ZSH="$HOME/.oh-my-zsh"

ZSH_THEME="emoji"

plugins=(
  git
  zsh-autosuggestions
  zsh-syntax-highlighting
  you-should-use
  zsh-bat
)

source $ZSH/oh-my-zsh.sh

# Preferred editor for local and remote sessions
if [[ -n $SSH_CONNECTION ]]; then
  export EDITOR='micro'
else
  export EDITOR='code --wait'
fi

alias d='cd ~/Developer'

cc() {
  FORCE_HYPERLINK=1 claude --model 'claude-opus-5-5[1m]'
}

# The trunk a devtools fork builds from: upstream's main/master when the
# fork has an upstream remote, else whatever jj's trunk() resolves to.
_JJ_TRUNK='coalesce(present(main@upstream), present(master@upstream), trunk())'

# Does revset $2 select anything in repo $1?
_jj_any() {
  [[ -n "$(jj -R "$1" log --no-graph -r "$2" -T '"x"' 2>/dev/null)" ]]
}

# Fetch a jj repo and keep its working copy on what it was building:
#   - on a branch: follow that bookmark if the fetch moved it; once the
#     bookmark is gone (merged and deleted), switch to trunk.
#   - on trunk: follow trunk forward.
# The branch is the nearest bookmark at or below @ that isn't already in
# trunk, so a stack builds its top bookmark. @ is never moved while it
# holds uncommitted edits, and unbookmarked work off trunk is left alone.
#
# Usage: _jj_refresh <label> <repo>. Returns 0 when the checked-out
# state differs from the last successful build; sets REPLY to its key,
# for _jj_mark_built <label> "$REPLY" once the build succeeds.
_jj_refresh() {
  local label=$1 repo=$2
  REPLY=""
  if [[ ! -d "$repo/.jj" ]]; then
    echo "$label: $repo is not a jj repo; skipping self-update" >&2
    return 1
  fi

  local branch mine
  branch=$(jj -R "$repo" log --no-graph --limit 1 \
    -r "heads(::@ & bookmarks() ~ ::($_JJ_TRUNK))" \
    -T 'local_bookmarks.map(|b| b.name()).join("\n") ++ "\n"' 2>/dev/null | head -1)
  mine="bookmarks(exact:\"$branch\")"

  echo "$label: fetching $repo${branch:+ (on $branch)}..."
  if ! jj -R "$repo" git fetch --all-remotes; then
    echo "$label: jj git fetch failed; continuing with what's checked out" >&2
  else
    local target=""
    if [[ -n "$branch" ]]; then
      if ! _jj_any "$repo" "present($mine)"; then
        echo "$label: $branch no longer exists; switching to trunk"
        target=$_JJ_TRUNK
      elif (( $(jj -R "$repo" log --no-graph -r "$mine" -T '"x\n"' | wc -l) > 1 )); then
        echo "$label: $branch diverged from its remote (see jj bookmark list $branch);" \
          "building what's checked out" >&2
      elif _jj_any "$repo" "$mine ~ ::@"; then
        target=$mine
      fi
    elif _jj_any "$repo" "@- & ::($_JJ_TRUNK)" && _jj_any "$repo" "($_JJ_TRUNK) ~ ::@"; then
      target=$_JJ_TRUNK
    fi

    if [[ -n "$target" ]]; then
      if _jj_any "$repo" '@ ~ empty()'; then
        echo "$label: working copy has uncommitted changes; not moving it to $target" >&2
      else
        jj -R "$repo" new "$target" || echo "$label: jj new $target failed" >&2
      fi
    fi
  fi

  # What gets built: @ if it has edits, else its parent.
  REPLY=$(jj -R "$repo" log --no-graph --limit 1 -r 'coalesce(@ ~ empty(), @-)' -T commit_id)
  [[ "$(cat "$HOME/.local/state/devtools/$label.built" 2>/dev/null)" != "$REPLY" ]]
}

_jj_mark_built() {
  [[ -n "$2" ]] || return 0
  mkdir -p "$HOME/.local/state/devtools"
  print -r -- "$2" > "$HOME/.local/state/devtools/$1.built"
}

# Start kata with every jj-managed repo under ~/Developer/*/* as a
# workspace. Refreshes the kata repo first (see _jj_refresh) and
# rebuilds/reinstalls when what's checked out changed since the last build.
kk() {
  local kata_repo="$HOME/Developer/devtools/kata"
  local needs_build=false key

  _jj_refresh kk "$kata_repo" && needs_build=true
  key=$REPLY

  # Also build when the binary isn't there yet — first run after a
  # fresh clone or a ~/.cargo/bin cleanup.
  if ! command -v kata >/dev/null 2>&1; then
    echo "kk: kata binary missing"
    needs_build=true
  fi

  if $needs_build; then
    echo "kk: (re)building kata..."
    if ! cargo install --path "$kata_repo/crates/kata-server" --force; then
      echo "kk: cargo install failed; aborting" >&2
      return 1
    fi
    _jj_mark_built kk "$key"
  else
    echo "kk: already up to date"
  fi

  local dev_dir="$HOME/Developer"
  local workspaces=()
  local d name
  setopt local_options nullglob
  for d in "$dev_dir"/*/*/; do
    # .jj/repo is a directory only in a repo's main workspace; secondary
    # workspaces (jj workspace add) hold a pointer file to the same store.
    [[ -d "${d}.jj/repo" ]] || continue
    name="${${d%/}##*/}"
    # Skip maudebox-created variants
    [[ "$name" == *.* ]] && continue
    workspaces+=(--workspace "${name}=${d%/}")
  done

  if (( ${#workspaces[@]} == 0 )); then
    echo "No jj repos found under $dev_dir"
    return 1
  fi

  kata serve \
    "${workspaces[@]}" \
    --data ~/.local/share/kata \
    --author "Ender Jaska <eljaska@gmail.com>" \
    --admin-email "eljaska@gmail.com" \
    --mcp-author "ai-agent" \
    --bind 127.0.0.1:7878
}

# Build and launch jjuicy (a GUI for jj). Refreshes the jjuicy repo
# first (see _jj_refresh) and rebuilds/reinstalls when what's checked
# out changed since the last build. Returns once the app is spawned —
# the Tauri process lives on its own after that.
jjuicy() {
  local jjuicy_repo="$HOME/Developer/devtools/jjuicy"
  local ju_bin="$HOME/.cargo/bin/ju"
  local ju_app="/Applications/jjuicy.app"
  local needs_build=false key

  _jj_refresh jjuicy "$jjuicy_repo" && needs_build=true
  key=$REPLY

  # Also build when either artifact is missing — first run after a
  # fresh clone, /Applications wipe, or ~/.cargo/bin cleanup.
  if [[ ! -x "$ju_bin" || ! -d "$ju_app" ]]; then
    echo "jjuicy: ju binary or /Applications/jjuicy.app missing"
    needs_build=true
  fi

  if $needs_build; then
    echo "jjuicy: (re)building..."
    # cargo tauri build produces both target/release/ju AND the .app
    # bundle in one compile — Tauri.toml's beforeBuildCommand handles
    # `npm run build` for us. The tauri CLI ships as a devDependency,
    # so npx picks it up after npm install.
    (
      cd "$jjuicy_repo" || exit 1
      npm install --silent && \
      npx tauri build && \
      mkdir -p "$HOME/.cargo/bin" && \
      install -m 755 target/release/ju "$ju_bin" && \
      ditto target/release/bundle/macos/jjuicy.app "$ju_app"
    ) || {
      echo "jjuicy: rebuild failed; aborting" >&2
      return 1
    }
    _jj_mark_built jjuicy "$key"
  else
    echo "jjuicy: already up to date"
  fi

  nohup ju gui >/dev/null 2>&1 &
  disown
}

xx() {
  # Pairs of (label, command). Regular array preserves order, unlike an
  # associative array.
  local entries=(
    "Launch Claude Code"  "cc"
  )

  local labels=()
  local i
  for (( i=1; i<=${#entries}; i+=2 )); do
    labels+=("${entries[i]}")
  done

  local selection
  selection=$(printf '%s\n' "${labels[@]}" | fzf \
    --prompt="xx> " \
    --height=~50% \
    --layout=reverse \
    --border=rounded \
    --header="Select a command to run (type to filter)" \
    --preview='echo "→ {}"' \
    --preview-window=up:1 \
    --select-1 \
    ${1:+--query="$*"})

  if [[ -z "$selection" ]]; then
    return
  fi

  for (( i=1; i<=${#entries}; i+=2 )); do
    if [[ "${entries[i]}" == "$selection" ]]; then
      local cmd="${entries[i+1]}"
      echo "\n\033[1;34m▶ $cmd\033[0m\n"
      eval "$cmd"
      return
    fi
  done
}

# Sync each fork under ~/Developer/devtools with its upstream by
# fast-forwarding origin's main/master to upstream's. Uses plain jj git
# fetch/push (no gh API call) so it survives forks whose upstream lives
# in a SAML-protected org the local `gh` token isn't authorized for.
# Never force-pushes: skips a fork whose branch has commits upstream
# lacks, or whose local bookmark doesn't match origin's.
sync_devtools() {
  local base="$HOME/Developer/devtools"
  [ -d "$base" ] || return 0
  setopt local_options nullglob
  local dir name b cand mine
  for dir in "$base"/*/; do
    [[ -d "${dir}.jj/repo" ]] || continue
    name="${${dir%/}##*/}"
    [[ "$name" == *.* ]] && continue
    echo "==> Syncing $name..."
    if ! jj -R "$dir" git remote list | grep -q '^upstream '; then
      echo "    no upstream remote; skipping"
      continue
    fi
    if ! jj -R "$dir" git fetch --all-remotes; then
      echo "    jj git fetch failed; skipping"
      continue
    fi
    b=""
    for cand in main master; do
      _jj_any "$dir" "present($cand@upstream)" && { b=$cand; break; }
    done
    if [[ -z "$b" ]]; then
      echo "    upstream has no main or master; skipping"
      continue
    fi
    mine="present(bookmarks(exact:\"$b\"))"
    if ! _jj_any "$dir" "$b@upstream ~ ::present($b@origin)"; then
      echo "    $b already up to date"
    elif _jj_any "$dir" "present($b@origin) ~ ::$b@upstream"; then
      echo "    $b@origin has commits upstream doesn't (fork diverged); skipping"
    elif ! _jj_any "$dir" "$mine" ||
         _jj_any "$dir" "($mine ~ present($b@origin)) | (present($b@origin) ~ $mine)"; then
      echo "    local $b is missing or differs from $b@origin; skipping"
    else
      jj -R "$dir" bookmark set "$b" -r "$b@upstream" &&
        jj -R "$dir" git push --remote origin --bookmark "$b" ||
        echo "    push failed"
    fi
  done
}

login() {
  ZSH="$ZSH" command zsh -f "$ZSH/tools/upgrade.sh" -i -v default
  brew upgrade
  sync_devtools

  # Spin off a new iTerm window that builds+launches jjuicy in the
  # background, then runs kata in the foreground. Keeps the current
  # shell free for interactive work.
  osascript <<'AS'
tell application "iTerm"
    create window with default profile
    tell current session of current window
        write text "jjuicy && kk"
    end tell
end tell
AS
}

test -e "${HOME}/.iterm2_shell_integration.zsh" && source "${HOME}/.iterm2_shell_integration.zsh"

# OrbStack CLIs (docker, kubectl, orb)
export PATH="$HOME/.orbstack/bin:$PATH"
