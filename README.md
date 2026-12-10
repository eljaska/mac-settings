# mac-settings
Ender's mac settings

## Herdr mods

`herdr/mods/` holds mods for the [Herdr](https://herdr.dev) desktop app;
`install.sh` links each into `~/.config/herdr-app/mods/`. This repo is
where they're developed: run `herdr/dev.sh` (or `herdr/dev.sh <mod>`) to
link them and reload a mod in Herdr whenever one of its files is saved.

- `bunkai`: reviews kata code reviews in a pane next to the agents working on
  them. It started as `herdr/kata` in [eljaska/kata](https://github.com/eljaska/kata)
  (shared upstream as [martint/kata#13](https://github.com/martint/kata/pull/13)),
  but this copy is now the one that's used and changed; port fixes back to
  that PR by hand if they're useful to others. It needs `kata serve` running
  and Python 3 for its `bin/bunkai` helper. A block with
  `{ "mod": "bunkai", "props": { "bar": true } }` adds its status bar
  (new review tab, refresh panes, auto review tabs), as `enders-layout` does.
  The kata server address is set from the palette's "bunkai settings"; it
  defaults to `kata serve`'s `http://127.0.0.1:7878`.
  When it can't reach kata, the pane offers to install jj and kata (from
  [martint/kata](https://github.com/martint/kata)) and to start `kata serve`
  for the current repo, each in a terminal tab.
  Agents learn how to work beside a review from its `AGENTS.md`;
  `claude/CLAUDE.md` imports it with `@~/.config/herdr-app/mods/bunkai/AGENTS.md`.
