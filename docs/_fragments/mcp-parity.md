<!-- Fold in after the merge: (a) into README.md, (b) into CHANGELOG.md.
     mcp-server's own README, changelog and version (0.3.0) are already updated. -->

## (a) README

### Wherever the MCP server is described (add the three tools)

The server also lints, redlines and starts themes:

| Tool | What it does |
|---|---|
| `lint_document` | The findings of `--lint`, each with its rule, message and, where known, line. |
| `redline_document` | The `--diff` redline against a git ref or an older copy, with the counts of what changed. The source is never written. |
| `scaffold_theme` | A new theme folder to edit, as `--init-theme` makes it. |

None of the three lets an argument become a CLI option: a path, ref or folder that starts with `-` is refused before the CLI runs.

## (b) CHANGELOG

### Added

- **MCP server 0.3.0: lint, redline and theme scaffolding.** `lint_document`,
  `redline_document` and `scaffold_theme` drive `--lint --json`, `--diff` and
  `--init-theme`, and return structured results. An argument that starts with
  `-` is refused.
