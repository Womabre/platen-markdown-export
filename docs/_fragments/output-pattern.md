# Fragment: output pattern

## README

### Options table

| `--output-pattern <pattern>`   | Name the output after the document instead of `<name>_Rev<revision>`, e.g. `"{title} - {date}"`. See [Naming the output](#naming-the-output). Not with `--output` |

### Section (after "Options")

#### Naming the output

An export is written next to its input as `<name>_Rev<revision>.<ext>`. A pattern gives it another name, built from what the document says about itself:

```sh
platen-markdown-export --output-pattern "{title} - Rev {revision} - {date}" spec.md
# Pump station - Rev 2 - 2026-01-15.pdf
```

| Token | Filled in with |
|---|---|
| `{name}` | The input's file name, without its extension |
| `{title}` | `Title` |
| `{revision}` | The document's revision, the one the footer shows |
| `{status}` | `Status` |
| `{date}` | The date of the newest `Revisions` row, else `Date`, else today |
| `{audience}` | The audience the export is for |
| `{profile}` | The profile the export used |
| `{lang}` | `Lang`, `en` when the document sets none |

`Output Pattern` in the frontmatter does the same for one document, `frontmatterDefaults` for a folder and a profile's `outputPattern` for one kind of export. Quote it in YAML, which reads a bare `{` as something else. `--output-pattern` wins over all of them, and `--output` names the file outright.

- The mode gives the extension; a `.pdf` or `.html` in the pattern is ignored.
- A token with no value is left out with the text attached to it: `{name}_Rev{revision}` of a document without a revision is just its name.
- A pattern makes a name, never a folder. A `/` or `\` in it exits 2, and so does an unknown token. In a value, a path separator, `..`, a control character or one of `< > : " | ? *` becomes `-`.
- An export for an audience other than the document's own gets `_<audience>` added when the pattern does not say `{audience}`, so it cannot replace the other one. A `--diff` redline still ends in `_redline`.

## docs/FRONTMATTER.md

### YAML example (after `Export On Save`)

Output Pattern: "{title}_Rev{revision}" # name of the exported file; quote it. Tokens: {name}, {title},
                                     # {revision}, {status}, {date}, {audience}, {profile}, {lang}

### Row

| `Output Pattern` | Text with tokens, in quotes | `<name>_Rev<revision>` | Name of the exported file, without its extension, beside the document. Tokens: `{name}`, `{title}`, `{revision}`, `{status}`, `{date}`, `{audience}`, `{profile}`, `{lang}`. An unknown token exits 2. `--output-pattern` and `--output` win |

## CHANGELOG (Added)

- **Output patterns.** `--output-pattern "{title} - {date}"` (or
  `Output Pattern` in the frontmatter) names the output after the document
  instead of `<name>_Rev<revision>`. Tokens: `{name}`, `{title}`, `{revision}`,
  `{status}`, `{date}`, `{audience}`, `{profile}` and `{lang}`; an unknown one
  exits 2, and one without a value is left out. The output stays next to the
  input: path separators, `..`, control and reserved characters in a value are
  replaced, so no `Title` can write elsewhere. The redline suffix is kept.
