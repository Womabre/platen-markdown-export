# platen-markdown-export MCP server

An [MCP](https://modelcontextprotocol.io) server that lets an AI client (Claude
Code, Claude Desktop, any MCP host) export, check and create documents with
**platen-markdown-export**. It drives the CLI built in this checkout, the same
way the VS Code extension does, so it renders exactly what the CLI renders.

## Setup

In VS Code nothing is needed: the Platen extension (1.101 and later) offers this
server to VS Code's MCP clients itself. For other clients:

```sh
npm run build                       # in the repository root: builds the CLI (dist/)
cd mcp-server && npm install && npm run build
```

Claude Code:

```sh
claude mcp add platen -- node /path/to/platen-markdown-export/mcp-server/out/index.js
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "platen": {
      "command": "node",
      "args": ["/path/to/platen-markdown-export/mcp-server/out/index.js"]
    }
  }
}
```

PDF export needs WeasyPrint, and Mermaid needs Chromium: call `check_setup`,
or run the CLI's `--setup` once.

## Tools

| Tool | What it does | Writes |
|---|---|---|
| `export_document` | Exports to PDF and/or HTML. Returns the files written and the warnings. `audience`, `profile` and `outputPattern` choose who it is for and what the file is called. | The outputs. The source only with `updateSource`. |
| `validate_document` | Dry run: theme, style, colours, assets, includes, output paths. | Nothing |
| `inspect_document` | The document's resolved frontmatter as JSON. | Nothing |
| `list_themes` / `list_styles` / `list_templates` | What `Theme`, `Style` and `create_document`'s `template` accept. | Nothing |
| `check_setup` | Whether WeasyPrint, Chromium and draw.io are installed. | Nothing |
| `create_document` | A new `.md` with a full frontmatter block, optionally from a template and `answers`. | The new file. Never overwrites unless `overwrite` is set. |
| `lint_document` | Structural findings (skipped heading levels, missing alt text, broken links and more), each with its rule and, where known, its line. `skip` leaves rules out. | Nothing |
| `redline_document` | A redline against `ref`: a git ref (`HEAD~1`, a tag) or an older copy of the document. Returns the files and what was added, removed and changed. | `<name>_Rev<r>_redline.pdf` / `.html`, never the source. |
| `scaffold_theme` | A new theme folder, copied from the default theme, ready to edit. | The new `folder`, which must be new or empty. |

Resource: `platen://frontmatter-schema`, the JSON Schema of every frontmatter key.

Relative paths (documents, `output`, and a `theme` or `template` given as a
folder or file) resolve against the server's working directory; absolute paths
are safest. An explicit `output` needs a single `mode` and the matching
extension, and never replaces an existing file without `overwrite: true`. The
same holds for the name an `outputPattern` or a `profile` gives: either can
spell the name of a file that has nothing to do with the document, so a second
export under one needs `overwrite: true`. The default name is the document's
own earlier export and is replaced as before. An
export never lands on the source document, symlinks and case-insensitive names
included. `mode: ["debug"]` also keeps the intermediate HTML beside the
document.

`lint_document`, `redline_document` and `scaffold_theme` also return their
result as structured content, described by each tool's output schema, and
refuse any argument that starts with `-`, so a value is never read as a CLI
option. `redline_document` gives an explicit `output` the same checks as above.

A cancelled call, or a server that is stopped, ends the CLI run and everything
it started (WeasyPrint, Chromium). Cutting a release (`release: true`) writes to the source
document, so it needs `updateSource: true` and a document whose `Status` is
`Released`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PLATEN_CLI` | `../dist/index.js` | Path to the CLI's `dist/index.js`, when the server runs from somewhere else. |
| `PLATEN_MCP_EXPORT_TIMEOUT_MS` | `600000` | Ceiling for one export. |
| `PLATEN_MCP_TIMEOUT_MS` | `120000` | Ceiling for listings, inspect and dry runs. |

Every `EXPORT_*` variable the CLI reads (`EXPORT_THEME_PATH`,
`EXPORT_TEMPLATE_PATH`, `EXPORT_INFOGRAPHIC_ICONS`, …) passes through to it.

## Development

```sh
npm test    # builds, then runs the tests against the real CLI in html mode
```

The tests need the root CLI built and never run WeasyPrint, Chromium or the network.
