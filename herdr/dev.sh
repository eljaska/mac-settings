#!/bin/sh
# Links herdr/mods/<mod> (default: every mod) into Herdr's mods folder and
# reloads a mod whenever one of its files is saved.
# Herdr doesn't see edits behind a symlinked mod folder; touching the link
# itself makes it reload.
#
#   herdr/dev.sh          watch every mod in herdr/mods
#   herdr/dev.sh kata     watch only the kata mod
set -eu

mods_src="$(cd "$(dirname "$0")/mods" && pwd)"
mods_dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"

if [ "$#" -eq 0 ]; then
    set -- $(cd "$mods_src" && ls -d */ | tr -d /)
fi

mkdir -p "$mods_dir"
for mod in "$@"; do
    src="$mods_src/$mod"
    link="$mods_dir/$mod"
    [ -d "$src" ] || { echo "no mod at $src" >&2; exit 1; }
    if [ -e "$link" ] && [ ! -L "$link" ]; then
        echo "$link exists and isn't a symlink; not touching it" >&2
        exit 1
    fi
    ln -sfn "$src" "$link"
    echo "linked $link -> $src"
done

snapshot() {
    find "$mods_src/$1" -type f \( -name '*.js' -o -name '*.json' -o -name '*.svg' -o -name '*.md' \) \
        -not -name jsconfig.json -exec stat -f '%m %N' {} + | sort
}

# One "last snapshot" file per mod, so a save reloads only that mod.
state="$(mktemp -d)"
trap 'rm -rf "$state"' EXIT
trap 'exit 130' INT TERM
for mod in "$@"; do snapshot "$mod" > "$state/$mod"; done

while sleep 1; do
    for mod in "$@"; do
        now="$(snapshot "$mod")"
        [ "$now" = "$(cat "$state/$mod")" ] && continue
        printf '%s\n' "$now" > "$state/$mod"
        link="$mods_dir/$mod"
        touch -h "$link"
        if herdr-app check "$link" >/dev/null 2>&1; then
            echo "$(date +%T) $mod reloaded"
        else
            echo "$(date +%T) $mod check failed:"
            herdr-app check "$link" 2>&1 | sed 's/^/  /'
        fi
    done
done
