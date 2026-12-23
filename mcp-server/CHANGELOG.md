# Changelog

All notable changes to the **platen-markdown-export MCP server**. It is versioned
on its own, apart from the CLI and the VS Code extension.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-23

### Added

- `lint_document`: the CLI's `--lint` findings, each with its rule, its message
  and, where known, the line in the document.
- `redline_document`: a redline against an older copy or a git ref (`--diff`),
  with the files written and the counts of added, removed and changed blocks.
  An explicit `output` gets the checks `export_document` gives one.
- `scaffold_theme`: a new theme folder to edit (`--init-theme`), with the list
  of files written.
- `export_document` and `validate_document` take `audience`, `profile` and
  `outputPattern`: who the export is for, a named profile from the project
  config, and a pattern for the output file name. `output` and `outputPattern`
  together are refused. A file that already exists at the name a pattern or a
  profile gives is only replaced with `overwrite: true`, as with `output`.
- The three declare an output schema and return structured content. A path, ref,
  folder or other string argument of theirs that starts with `-` is refused
  before the CLI runs.

## [0.2.1] - 2026-12-07

### Security

- cross-spawn 7.1.2 (through @modelcontextprotocol/sdk), closing three
  critical Windows command-injection advisories (GHSA-ghv9-86vm-4v8m,
  GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).

## [0.2.0] - 2026-11-30

### Added

- `npm run bundle` builds the server as one self-contained file
  (`bundle/index.js`, esbuild) for the VS Code extension to ship. It needs no
  `node_modules` beside it.
- `export_document` takes `overwrite`.

### Fixed

- **An explicit `output` could replace the source document.** `output:
  "DOC.md"` for `doc.md` on a case-insensitive disk, or a symlink pointing at
  the document, passed the CLI's string compare and the export overwrote the
  Markdown with HTML. An explicit `output` now needs a single `mode` and the
  matching extension, refuses an existing file without `overwrite`, and no
  export lands on the document (compared by file identity, not by name). An
  existing output, explicit or derived, is judged by its real target: a
  symlink that leads to a Markdown document or to a different kind of file is
  refused, so an export cannot replace another document through it.
  `validate_document` applies the same checks.
  `export_document` is now marked destructive for clients that confirm such
  calls.
- **Stopping the server or cancelling a call left the CLI running.** Runs live
  in their own process group, so neither a signal to the server nor a
  cancelled request reached them, and an export kept writing. Cancellation and
  SIGTERM, SIGINT, SIGHUP or a closed stdin now end every run and everything it
  started.
- Output is captured as bytes and decoded once, so a multi-byte character
  split across chunks is no longer garbled, and output over the cap is an
  error instead of a silently cut result.
- A `theme` or `template` given as a relative path resolves against the
  server's working directory like every other path; a missing `directory` is
  reported as such instead of as a spawn error; a `PLATEN_CLI` that is not a
  CLI build fails with a clear message.
- `npm test` passes its test files as a glob: the directory form fails on
  Node 22, which CI runs.

## [0.1.0] - 2026-11-30

### Added

- First release: a stdio MCP server that drives the CLI built in the same
  checkout. Tools: `export_document`, `validate_document`, `inspect_document`,
  `list_themes`, `list_styles`, `list_templates`, `check_setup` and
  `create_document`; resource `platen://frontmatter-schema`.
- `export_document` leaves the source document untouched unless
  `updateSource` is set, and reports the exact files written, taken from the
  CLI's own dry-run plan.
- Every CLI run is a child process with an argument array (no shell), closed
  stdin and a timeout that ends the whole process tree.
