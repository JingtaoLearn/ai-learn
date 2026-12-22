# Eval skills

Agent Skills that an Auto Eval experiment can mount for chosen competitors, as a treatment that needs no
prompt change. See [Eval skills](../README.md#eval-skills) for how experiments use them.

## Layout

```
eval-skills/
└── <variant>/              a game variant: classic or tactical-fog
    └── <id>/               the skill; the folder name is its id
        ├── SKILL.md        YAML frontmatter (name, description) and the entry notes
        └── references/     optional further files, read on demand
published.json              the lock: { "<id>": "<hash>" } of every published skill
```

`npm run build:eval-skills` (part of `npm run build`) writes one manifest per skill to
`dist/eval-skills/<id>.json`: `{ id, variant, description, hash, files: [{ path, content }] }`. Files are
sorted by path with LF line endings, and `hash` is the SHA-256 of `JSON.stringify(files)`, as for the
engine reference. An experiment pins each competitor's skills by this hash; a Runner refuses a skill whose
served files do not match the pin.

## Publishing and versioning

A published skill is immutable: once an experiment may have used it, never edit its files. Ship a change
as a new skill with the next suffix (`tactical-fog-playbook-v2`), so every recorded pin still names the
content its agents saw. Ids are unique across games.

`published.json` enforces this. The build fails for a skill whose id is missing from it, and for one whose
hash differs from its locked hash. Publishing is the explicit step of adding the entry:

1. Finish the skill's files, then run `npm run build:eval-skills`; it fails with the line to add, e.g.
   `"tactical-fog-playbook-v2": "<hash>"`.
2. Add that line to `published.json` and commit it with the skill. Never change or remove an existing entry.

## Read markers

Every `.md` file carries, in its body (for `SKILL.md`, after the frontmatter), the marker naming itself and
no other file's:

```html
<!-- ai-sandbox-skill-read: <id>/<path in the skill> -->
```

The sandbox proxy records the first model request that carries each marker, which is how a task's results
show whether the agent read `SKILL.md` and which references.

## Build checks

The build fails when a skill:

- has a folder name that is not a valid skill name (`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`), or a
  `SKILL.md` whose frontmatter `name` differs from it;
- has frontmatter other than exactly one `name: value` and one `description: value` line, each a one-line
  plain YAML string: starting with a letter (no quotes or indicators such as `[ { * & ! % @ | > '`),
  without `: `, ` #`, a trailing `:` or whitespace, control characters, or a value YAML reads as a boolean
  or null (`yes`, `off`, `null`, ...);
- has no `description`, one longer than 1024 characters or one containing `<` or `>`, or a `name` containing
  `claude` or `anthropic`;
- contains, in any file or file path, a term the engine reference keeps hidden (map generation, seeds, RNG
  constants);
- has a `.md` file without its own marker, or with another file's marker;
- has a path other than plain relative names (letters, digits, `.`, `_`, `-`), or anything but files and
  folders;
- shares its id with a skill of another game, or sits under a folder that is not a game variant;
- is missing from `published.json`, or no longer matches its hash there.
