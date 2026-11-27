# visual-reviewer

A Claude Code mod for reviewing large changesets in the terminal. It draws the project's
architecture as a tree of small, clickable box-and-arrow diagrams ("layers"), colours the
parts a changeset touches, and ends at the diff of each file, with links to the tests that
cover it. Everything draws in one full-width workspace of side-by-side panes.

## Use

```
claude --plugin-dir /path/to/visual-reviewer      # in the repository to review
/tui fullscreen                                   # clicks and keys need the fullscreen layout
/vr                    uncommitted changes (tracked and new files) against HEAD
/vr <branch>           the current branch against its merge-base with <branch>
/vr <commit>           that commit against its parent
/vr <a>..<b>           a range
/vr <...> --fresh      generate again, ignoring the caches
/vr pin                draw the open workspace again at the bottom (after chatting)
/vr close              close the workspace
/vr demo               the bundled demo layers
```

The first `/vr` for a changeset generates its layers (a progress pane shows the agents at
work); later ones open at once from `.visual-review/` in the reviewed repository. Add
`.visual-review/` to that repository's `.gitignore`.

In the workspace: click a box to select it (its note shows in the pane footer), click it
again to open its layer, or its diff at the bottom. `?` lists every key: `n`/`p` next
change (or hunk), `u` unified / side-by-side diff, `x` close a pane, `[` `]` focus, `z` zoom,
`hjkl` scroll, `f`/`b` page, `+`/`-` height, `q` close the whole workspace (or `/vr close`).

## Asking about the review

Press `a` (or click the Ask pane) and type a question; Enter sends it, Tab or a click on
another pane goes back to navigating. The question carries what you are looking at: the
focused pane, the selected box and its note, the open diff and the hunk on screen. So
"why is this needed?" works. An agent on your default model reads the code and the diffs
to answer; file references in the answer (`shipped.cpp:99`) are links that open that diff
or source at the line. Questions and answers stay in the workspace, so nothing scrolls,
and are kept with the review (`.visual-review/<changeset>/qa.json`).

You can also ask in the normal prompt: while a workspace is open, the same "what you are
looking at" travels with your message, unseen. Answers there add to the conversation and
push the workspace up; `/vr pin` draws it again at the bottom, panes as you left them.

Colours: NEW green, MOD yellow, DEL red, unchanged parts plain; in diffs, a brighter band
marks the words that changed inside a line.

## How layers are made

1. **Facts** (git): the files at the head of the changeset and what changed.
2. **Architecture** — the `vr-architect` agent reads the code (Read, Grep, Glob) and writes
   layers for the whole project, each box naming its files with `%% @covers` globs. Cached in
   `.visual-review/arch/<commit>/` and reused by later reviews while it still covers every
   source file; otherwise it is updated, not redone.
3. **Status** — computed, not guessed: a box is changed when a file it covers changed.
4. **Notes** — the `vr-annotator` agent reads the diffs and writes a very brief note for each
   changed box, a line per layer, one for the whole change, and which tests cover which files.
5. **Materialize** — architecture + status + notes become `.visual-review/<changeset>/layers/`,
   with a file-list layer under every box that covers several files.

The agents write only through the mod's own tools (`vr_write_layer`, `vr_check_arch`,
`vr_diff`, `vr_write_notes`), which check what they write and keep it inside `.visual-review/`.
Tests never appear as boxes; diff panes link to them instead.

## Layer files

A strict subset of mermaid `flowchart` (so they render elsewhere too):

```
%% @layer auth
%% @parent overview
%% @summary New TokenStore; Session.refresh() rotates tokens
flowchart LR
  session["Session"]:::modified
  store["TokenStore"]:::added
  session -->|refresh| store
  %% @desc store Stores + rotates refresh tokens
  click session "layer:auth/session"
  click store "diff:src/auth/token_store.py"
```

`tests.json` beside the layers maps source files to related tests:
`{ "related": { "src/a.cpp": [ { "file": "tests/a_test.cpp", "cases": ["Suite.Name"] } ] } }`.

## Develop

```
claude plugin test .                 # unit and mount tests, no session needed
claude plugin validate .
node tools/preview.ts <layer.mmd>    # print a layer as plain text
```

Code: `hooks/lib/` is pure (parser, layout, edge routing, frame, diff views, architecture
and generator logic); `hooks/register.ts` does the IO; `hooks/client/workspace.ts` draws on
the terminal's drawing thread; `agents/` holds the two generator agents.
