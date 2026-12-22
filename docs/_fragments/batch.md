# Fragment: batch input (F4)

## README

### Usage line (replaces the one under "## Usage")

```sh
platen-markdown-export [options] [stylesheet.css] <file.md|file.html|folder>...
```

### Example lines (for the Usage examples)

```sh
platen-markdown-export docs/design.md docs/test-plan.md    # two documents in one run
platen-markdown-export --mode pdf docs                     # every document in a folder
```

### Options table (replaces the `-i, --input` row)

| `-i, --input <file>`           | Input `.md` or `.html` file, or a folder (overrides positional). Repeatable. See [Several documents at once](#several-documents-at-once) |

### Section, after the paragraph on `--strict`

#### Several documents at once

Name more than one document, or a folder, and they export in one run:

```sh
platen-markdown-export docs/design.md docs/test-plan.md
platen-markdown-export --strict --no-bump docs             # a whole folder, for CI
```

A folder stands for every `.md` file in it, subfolders included, whose own frontmatter declares a `Mode`. That is what tells a document from the README beside it, so it holds with `--mode` on the command line too. Hidden folders and `node_modules` are skipped, and links to folders are not followed. A file you name yourself is always run, and a document named twice is exported once.

Every document is exported exactly as it would be on its own, with the flags you gave: its own theme, its own output beside it, its own date stamp, and with `--release` its own release. Each gets one result line as it finishes, and the run ends with a summary:

```
  ✔ docs/design.md: design_Rev3.pdf — 12 pages, 0.4 MB in 2.1 s
  ✖ docs/broken.md: exit 3
  ✔ docs/test-plan.md: test-plan_Rev1.pdf — 5 pages, 0.1 MB in 1.8 s
  3 documents: 2 exported, 1 failed
```

A document that fails does not stop the others. Its warnings and errors are on stderr under its name; progress lines are not shown in a batch, so export a document by itself to see them. The exit code is the worst of the runs: a code that means a document was not written ranks above 6 (`--strict` refused a document that was written), and between those the highest number counts. A folder without a single document in it exits 3. When two documents write the same file (`spec_v1.md` and `spec_v2.md` both derive `spec_Rev1.pdf`), the run says which ones and exits 2.

At most `EXPORT_PDF_CONCURRENCY` documents (default 4) run at a time, and they share that number as their render budget, so a batch never renders more diagrams and images at once than a single export may.

`--lint` and `--dry-run` work on several documents as well. `--output`, `--watch`, `--open`, `--diff`, `--inspect`, `--preview-cover`, `--json` and `--tag` take a single document, and exit 2 with more than one input or a folder.

### `EXPORT_PDF_CONCURRENCY` in the environment table, if it is reworded

Max diagrams/images rendered at once, and max documents at once in a batch (1–64, default: 4)

## CHANGELOG

### Added

- **Several documents in one run.** Name more than one file, or a folder, and
  each document exports with the same flags: one result line per document, a
  summary, and the worst exit code of the runs. A folder is searched with its
  subfolders for `.md` files whose own frontmatter declares a `Mode`; hidden
  folders and `node_modules` are skipped. A document that fails does not stop
  the others. Each document runs in a process of its own, at most
  `EXPORT_PDF_CONCURRENCY` at a time, and they share that number as one render
  budget. Two documents that write the same output file fail the run.
  `--output`, `--watch`, `--open`, `--diff`, `--inspect`, `--preview-cover` and
  `--json` take a single document and exit 2 with more.

### Changed

- **`--input` is repeatable.** The last one used to win and the others were
  dropped without a word; now they are all exported.
- **A first positional argument that is a document is no longer read as the
  stylesheet.** `a.md b.md` used to inline `a.md` as CSS into `b.md`. A
  stylesheet in front (`theme.css doc.md`) works as before.
