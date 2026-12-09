#!/bin/sh
# Links herdr/mods/<mod> (default: every mod) and every herdr/layouts/*.json
# into Herdr's home, and reloads a mod or layout whenever one of its files
# is saved.
# Herdr doesn't see edits behind a symlink, to a mod folder or a layout
# file alike; touching the link itself makes it reload.
#
#   herdr/dev.sh          watch every mod in herdr/mods
#   herdr/dev.sh bunkai   watch only the bunkai mod
set -eu

herdr_src="$(cd "$(dirname "$0")" && pwd)"
mods_src="$herdr_src/mods"
layouts_src="$herdr_src/layouts"
home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mods_dir="$home/mods"
layouts_dir="$home/layouts"

if [ "$#" -eq 0 ]; then
    set -- $(cd "$mods_src" && ls -d */ | tr -d /)
fi

# link <source> <link>: refuses to replace anything that isn't a symlink.
link() {
    if [ -e "$2" ] && [ ! -L "$2" ]; then
        echo "$2 exists and isn't a symlink; not touching it" >&2
        exit 1
    fi
    ln -sfn "$1" "$2"
    echo "linked $2 -> $1"
}

mkdir -p "$mods_dir" "$layouts_dir"
for mod in "$@"; do
    [ -d "$mods_src/$mod" ] || { echo "no mod at $mods_src/$mod" >&2; exit 1; }
    link "$mods_src/$mod" "$mods_dir/$mod"
done

# Layouts are matched by file name (without .json); a layout's preview,
# if it has one, is linked beside it.
layouts=""
for file in "$layouts_src"/*.json; do
    [ -e "$file" ] || continue
    name="$(basename "$file" .json)"
    link "$file" "$layouts_dir/$name.json"
    for preview in "$layouts_src/$name".svg "$layouts_src/$name".png; do
        [ -e "$preview" ] && link "$preview" "$layouts_dir/$(basename "$preview")"
    done
    layouts="$layouts $name"
done

snapshot_mod() {
    find "$mods_src/$1" -type f \( -name '*.js' -o -name '*.json' -o -name '*.svg' -o -name '*.md' \) \
        -not -name jsconfig.json -exec stat -f '%m %N' {} + | sort
}

snapshot_layout() {
    find "$layouts_src" -type f \( -name "$1.json" -o -name "$1.svg" -o -name "$1.png" \) \
        -exec stat -f '%m %N' {} + | sort
}

# The errors Herdr reports for a layout file, if any.
layout_errors() {
    herdr-app status 2>/dev/null | python3 -c '
import json, sys
name = sys.argv[1]
for e in json.load(sys.stdin).get("errors", []):
    if e.startswith(f"layouts/{name}.json"):
        print(e.rstrip())
' "$1"
}

# One "last snapshot" file per mod and per layout, so a save reloads only
# that one.
state="$(mktemp -d)"
trap 'rm -rf "$state"' EXIT
trap 'exit 130' INT TERM
for mod in "$@"; do snapshot_mod "$mod" > "$state/mod-$mod"; done
for name in $layouts; do snapshot_layout "$name" > "$state/layout-$name"; done

while sleep 1; do
    for mod in "$@"; do
        now="$(snapshot_mod "$mod")"
        [ "$now" = "$(cat "$state/mod-$mod")" ] && continue
        printf '%s\n' "$now" > "$state/mod-$mod"
        link="$mods_dir/$mod"
        touch -h "$link"
        if herdr-app check "$link" >/dev/null 2>&1; then
            echo "$(date +%T) $mod reloaded"
        else
            echo "$(date +%T) $mod check failed:"
            herdr-app check "$link" 2>&1 | sed 's/^/  /'
        fi
    done
    for name in $layouts; do
        now="$(snapshot_layout "$name")"
        [ "$now" = "$(cat "$state/layout-$name")" ] && continue
        printf '%s\n' "$now" > "$state/layout-$name"
        touch -h "$layouts_dir/$name.json"
        for preview in "$layouts_dir/$name".svg "$layouts_dir/$name".png; do
            [ -L "$preview" ] && touch -h "$preview"
        done
        # Herdr applies a layout within a second of the touch.
        sleep 1
        errors="$(layout_errors "$name")"
        if [ -z "$errors" ]; then
            echo "$(date +%T) layout $name reloaded"
        else
            echo "$(date +%T) layout $name not applied:"
            printf '%s\n' "$errors" | sed 's/^/  /'
        fi
    done
done
