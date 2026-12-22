# Fragment: audience

## README

### Options table

| `--audience <name>`            | Export for one audience: decides which `::: only` / `::: except` blocks are in the output. Overrides the `Audience` frontmatter; `all` exports every block. See [One document, several audiences](#one-document-several-audiences) |

### Section (after "Linting a document")

## One document, several audiences

Mark the parts that are not for everyone, and choose who an export is for:

```md
::: only internal
## Cost price

The margin on the pumps is 18%.
:::

::: except internal
Prices are available on request.
:::

::: only customer, partner
Contact your account manager for the terms.
:::
```

```sh
platen-markdown-export --audience customer spec.md   # spec_Rev2_customer.pdf
platen-markdown-export --audience internal spec.md   # spec_Rev2_internal.pdf
platen-markdown-export --audience all spec.md        # every block
```

`::: only a, b` is in the export when the audience is one of those names, `::: except a, b` unless it is one of them. A name is one word (letters, digits, `-`, `_`, `.`), in any casing, and it needs no declaration. `Audience: customer` in the frontmatter is the document's own audience, used when `--audience` does not say otherwise. An export for a different audience than that gets the audience in its file name, so an internal copy never lands on top of the customer's.

**With no audience chosen, every `only` block is left out** and the run warns, so `--strict` refuses the export. An `except` block stays: nobody it excludes was named.

A block that is left out leaves no trace. It is taken out of the text before anything reads it: a heading in it is not in the table of contents and takes no number, a diagram is not drawn, an `[!include]` is not opened, and the exported HTML does not hold it as hidden content. The same goes for the files a document includes, and for both sides of a `--diff` redline.

- **Close a block with as many colons as it was opened with.** Containers inside it, also of the same length, are closed first. A block that is not closed runs to the end of the list item, quote or file it stands in, with a warning.
- A marker with no name, an invalid name or `all` hides its block, with a warning.
- A marker in a code block is shown as code.
- A Markdown file quoted as source (`[!include](notes.md "md")`) is shown as it is written, audience blocks included.
- Only the body is filtered. The frontmatter (`Revisions` remarks, `Variables`, `Document Info`) is the same for every audience.
- An `.html` input is exported as it stands, and an audience on it is a warning.
- The VS Code live preview shows the markers and every block.

## docs/FRONTMATTER.md

### YAML example (after `Document Register`)

Audience: customer                   # who the document is for: decides which "::: only" and
                                     # "::: except" blocks are exported; --audience wins

### Row

| `Audience` | One name, or `all` | none | The audience an export is for when `--audience` or a profile does not choose one. Decides which `::: only` and `::: except` blocks are in the output. With no audience at all, `only` blocks are left out with a warning |

## CHANGELOG (Added)

- **One document, several audiences.** `::: only internal` and
  `::: except customer` mark content for the readers who should or should not
  get it, and `--audience <name>` (or `Audience` in the frontmatter) chooses who
  an export is for; `all` exports everything. A block that is left out is taken
  out of the text before anything reads it: no hidden HTML, no heading in the
  table of contents, no number used up, no included file opened. With no
  audience chosen, `only` blocks are left out and the run warns, so `--strict`
  exits 6. An audience other than the document's own is added to the output
  name (`<name>_Rev<r>_<audience>.<ext>`). Included files and both sides of a
  `--diff` redline are filtered too, and `--inspect` reports `audience`.
