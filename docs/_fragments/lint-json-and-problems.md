<!-- Fold in after the merge: (a) into README.md, (b) into CHANGELOG.md. -->

## (a) README

### In "Linting a document", after the paragraph that ends "lists the rules."

`--lint --json` prints the findings as one JSON document on stdout, for an editor or a script:

```sh
node dist/index.js --lint --json report.md
```

```json
{
  "file": "/docs/report.md",
  "findings": [
    { "rule": "heading-skip", "message": "Heading level skip: <h4> \"Scope\" follows <h2> \"Intro\"", "line": 9 },
    { "rule": "missing-alt", "message": "Image without alt text: \"/docs/diagram.png\"", "line": 11, "include": "chapter.md" },
    { "rule": "missing-alt", "message": "Image without alt text: \"mark.png\"" }
  ]
}
```

`line` is the line in the file you linted, counted from its first line, frontmatter included. A finding inside an included file has the line of the `[!include]` in your document that brought it in, and `include` names the file that directive points at. A finding whose place cannot be known, such as one in an inline footnote, has no `line`. The warnings still go to stderr and `--strict` still exits 6. A run that fails prints no JSON.

### In the options table, the `--json` row

Add: With `--lint`: print the findings as one JSON document, each with its rule, message and, where known, line.

### In the VS Code extension section

The findings of `--lint` show as warnings in the Problems panel, on their lines, for every Markdown file that declares a `Mode:`. They are refreshed when the file is opened and saved, and removed when it is closed. A finding inside an included file sits on the `[!include]` line and names the file.

| Setting | Default | What it does |
|---|---|---|
| `platenMarkdownExport.lint.enabled` | `true` | Show lint findings in the Problems panel. |
| `platenMarkdownExport.lint.skip` | `[]` | Rules to leave out, by name (the code shown after each finding). Passed to `--lint-skip`. |

If the CLI cannot be run or does not answer as expected (an older `cliPath`, for one), no findings are shown and the reason is in the "Platen Markdown Export" output channel.

## (b) CHANGELOG

### Added

- **Lint in the Problems panel.** The VS Code extension shows the findings of
  `--lint` as warnings on their lines, for every Markdown file that declares a
  `Mode`, on open and on save. `platenMarkdownExport.lint.enabled` switches it
  off; `platenMarkdownExport.lint.skip` leaves rules out.
- **`--lint --json`.** The findings as one JSON document, `{ file, findings }`,
  each finding with its rule, its message and the line in the linted file.
  A finding inside an included file has the line of the `[!include]` that
  brought it in, and names it in `include`.

### Changed

- `--lint` opens the document read-only, so the text it judges is the text on
  disk.
