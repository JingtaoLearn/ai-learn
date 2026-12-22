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
```

`npm run build:eval-skills` (part of `npm run build`) writes one manifest per skill to
`dist/eval-skills/<id>.json`: `{ id, variant, description, hash, files: [{ path, content }] }`. Files are
sorted by path with LF line endings, and `hash` is the SHA-256 of `JSON.stringify(files)`, as for the
engine reference. An experiment pins each competitor's skills by this hash; a Runner refuses a skill whose
served files do not match the pin.

## Versioning

A published skill is immutable: once an experiment may have used it, never edit its files. Ship a change
as a new skill with the next suffix (`tactical-fog-playbook-v2`), so every recorded pin still names the
content its agents saw. Ids are unique across games.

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
- has no `description`, or one longer than 1024 characters, or writes either field over several lines;
- contains, in any file, a term the engine reference keeps hidden (map generation, seeds, RNG constants);
- has a `.md` file without its own marker, or with another file's marker;
- has a path other than plain relative names (letters, digits, `.`, `_`, `-`), or anything but files and
  folders;
- shares its id with a skill of another game, or sits under a folder that is not a game variant.
