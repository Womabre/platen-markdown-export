# Changelog

All notable changes to the **platen-markdown-export MCP server**. It is versioned
on its own, apart from the CLI and the VS Code extension.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-11-30

### Added

- `npm run bundle` builds the server as one self-contained file
  (`bundle/index.js`, esbuild) for the VS Code extension to ship. It needs no
  `node_modules` beside it.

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
