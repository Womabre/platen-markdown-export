# platen-markdown-export

Converts Markdown (or HTML) to print-quality PDF via [WeasyPrint](https://weasyprint.org/), with swappable theming: branded cover pages, running headers/footers, revision tables, and a rebuilt table of contents.

Several bundled themes ship a feature-demo sample under their folder, e.g. [themes/default/sample default.md](themes/default/sample%20default.md) (rendered: [sample default_Rev1.pdf](themes/default/sample%20default_Rev1.pdf)).

## Requirements

- **Node.js ≥ 20.9** (the VS Code extension runs the CLI on VS Code's own runtime, so it needs no separate install)
- **WeasyPrint** — the PDF engine (macOS: `brew install weasyprint`, so `--setup` needs [Homebrew](https://brew.sh) there; Linux: `pip install weasyprint`; Windows: `--setup` downloads a pinned, SHA-256-verified standalone executable from [WeasyPrint's GitHub releases](https://github.com/Kozea/WeasyPrint/releases) — no Python or GTK runtime needed)
- **Playwright** *(optional dependency)* — only needed for Mermaid diagrams, and installed by default. Declaring it optional means an install that cannot fetch it (an offline registry, an unsupported platform) still succeeds, and a document containing a Mermaid diagram then fails with a sentence naming the remedy rather than a stack trace. To drop it deliberately, remove the package (`npm uninstall playwright`) — **not** `npm install --omit=optional`, which is not package-scoped and would also strip sharp's platform binaries, breaking image handling. The browser itself is a separate download: `npx playwright install chromium`, or `--setup`.
- **draw.io desktop app** *(optional)* — only needed to render `.drawio` diagrams (`--setup` installs it too)
- **Graphviz** — nothing to install. `@hpcc-js/wasm-graphviz` is a regular (non-optional) dependency: a pure WASM build with zero runtime deps, so `npm install` alone is enough — no `--setup` step, no browser, no network.
- **AntV Infographic** — nothing to install either. `@antv/infographic` is a regular dependency, pinned to an exact version, and renders through its own server-side entry point — no browser. Icons, and any remote image a diagram names, are the only parts that can reach the network, and where icons come from is your choice: see [`--infographic-icons`](#what-a-document-can-reach).

## Installation

```sh
npm install
npm run build
node dist/index.js --setup   # installs WeasyPrint + Playwright Chromium + draw.io if missing
```

### In a container

The repository's `Dockerfile` builds an image with everything an export needs beside Node.js: WeasyPrint, Chromium for Mermaid diagrams, and fonts. Nothing has to be installed on the machine that runs it.

```sh
docker build -t platen-markdown-export .
docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)" platen-markdown-export report.md
docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)" -e TZ=Europe/Amsterdam platen-markdown-export --mode pdf,html report.md
```

The working directory inside the container is `/work`, so mount the folder that holds the document and everything it includes there. The image runs as an unprivileged user. `--user "$(id -u):$(id -g)"` makes it run as you, so it can write into the mounted folder and the output is yours; on Linux the export fails without it unless your user id happens to be 1000. The container's clock is UTC: pass `-e TZ=...` so the date an export stamps on a revision is your date, or use `--no-bump`. The draw.io desktop app is not in the image, so a `.drawio` reference is a warning, as on any machine without it. No image is published to a registry: build it from the tag you want to run. It is a large image, about 2.7 GB, most of it Chromium and its libraries.

### In GitHub Actions

The repository is also an action. It builds the CLI from the ref you pin, installs WeasyPrint and Chromium on the runner, and exports each document beside its source with `--no-bump`, so a workflow never edits a document. Linux runners only.

```yaml
- uses: actions/checkout@v7
- uses: Womabre/platen-markdown-export@v1.8.0
  with:
    files: |
      docs/functional-design.md
      docs/test-plan.md
    mode: pdf
- uses: actions/upload-artifact@v7
  with:
    name: documents
    path: docs/*.pdf
```

| Input | Default | Meaning |
|---|---|---|
| `files` | *(required)* | The documents to export, one path per line |
| `mode` | *(the document's own)* | Override every document's `Mode`: `pdf`, `html` or `pdf,html` |
| `theme` | *(the document's own)* | Theme name or folder (`--theme`) |
| `theme-path` | | Extra folders to search for themes, one per line (`--theme-path`) |
| `strict` | `true` | Fail the step when an export raises a warning (`--strict`) |
| `lint` | `false` | Lint each document before exporting it (`--lint`); with `strict`, a finding fails the step |
| `lint-skip` | | Lint rules to leave out, comma-separated (`--lint-skip`) |
| `weasyprint-version` | `70.0` | The WeasyPrint release to install from PyPI |
| `mermaid` | `true` | Install Chromium for Mermaid diagrams; `false` saves the download |
| `args` | | Further flags for every export, one per line |

## Usage

```sh
platen-markdown-export [options] [stylesheet.css] <file.md|file.html|folder>...
```

Examples:

```sh
platen-markdown-export document.md                          # mode taken from frontmatter
platen-markdown-export --mode pdf --open document.md        # force PDF, open the result
platen-markdown-export --mode pdf,html document.md          # both outputs in one run
platen-markdown-export -s style.css -o out.pdf document.md  # custom stylesheet + output path
platen-markdown-export --theme acme document.md             # use the themes/acme brand package
platen-markdown-export docs/design.md docs/test-plan.md     # two documents in one run
platen-markdown-export --mode pdf docs                      # every document in a folder
```

### Options

| Option                         | Description                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `-i, --input <file>`           | Input `.md` or `.html` file, or a folder (overrides positional). Repeatable. See [Several documents at once](#several-documents-at-once) |
| `-s, --stylesheet <file>`      | CSS stylesheet to inline (default: the active theme's stylesheet; pass `none` to export without one)        |
| `-o, --output <file>`          | Output path (default: `<name>_Rev<revision>.pdf` next to the input)                                         |
| `--output-pattern <pattern>`   | Name the output after the document instead of `<name>_Rev<revision>`, e.g. `"{title} - {date}"`. See [Naming the output](#naming-the-output). Not with `--output` |
| `--theme <name\|dir>`          | Brand package to use (default: `default`); overrides the `Theme` frontmatter and `EXPORT_THEME`             |
| `--mode <pdf\|html\|debug>`    | Override the `Mode` frontmatter field; comma-separated for multiple                                         |
| `--audience <name>`            | Export for one audience: decides which `::: only` / `::: except` blocks are in the output. Overrides the `Audience` frontmatter; `all` exports every block. See [One document, several audiences](#one-document-several-audiences) |
| `--profile <name>`             | Use a named set of settings from the project config: theme, style, mode, audience, output pattern and frontmatter. See [Profiles](#profiles) |
| `--dpi <number>`               | Override WeasyPrint DPI (default: 300)                                                                      |
| `--pdf-variant <id>`           | Tag the PDF as a conformance level — `pdf/a-2b`, `pdf/ua-1`, `pdf/x-4`, … (full list: `--help`) — instead of an ordinary PDF |
| `--infographic-icons <provider>` | Where ` ```infographic ` icons come from: `iconify` (default — sends only icon names), `weavefox` (Ant Group's service; **data may go to servers in China**), or `none` |
| `--open`                       | Open the result in the default viewer after export                                                          |
| `--watch`                      | Re-export whenever the input document changes, until interrupted (Ctrl-C)                                   |
| `--no-bump`                    | Don't modify the source markdown (skips revision-date update and post-release revision bump) — useful in CI |
| `--no-revision-bump`           | Skip only the post-release revision bump; the revision date is still stamped                                |
| `--init`                       | Print a starter frontmatter block on stdout and exit (`--init > report.md`)                                  |
| `--template <name>`            | With `--init`: start from a document template instead of the bare scaffold — a name, a template folder or a `.md` file ([docs/TEMPLATES.md](docs/TEMPLATES.md)) |
| `--template-path <dir>`        | Extra folder of templates, searched before the built-in ones (repeatable; also `EXPORT_TEMPLATE_PATH`) |
| `--list-templates`             | Print the available document templates and exit (`--json` for tooling) |
| `--dry-run`                    | Validate the document (includes and local images too) and report what it would write, writing nothing        |
| `--strict`                     | Exit 6 if the run raised any warning (missing image, unresolved include, font that failed to fetch)         |
| `--lint`                       | Check the document's structure and report, without rendering a diagram or writing anything. See [Linting a document](#linting-a-document) |
| `--lint-skip <rules>`          | With `--lint`: rules to leave out, comma-separated |
| `--diff <ref\|file>`           | Export a redline against an earlier version of the document: a git ref or a file. See [Redline between revisions](#document-control) |
| `--init-theme <dir>`           | Create a new theme in `<dir>`: a working copy of the default theme with a sample document and a README. See [Themes](#themes) |
| `--theme-path <dir>`           | Extra folder to search for themes, each holding one directory per theme. Repeatable; a value may itself be a `PATH`-style list. An external theme shadows a built-in one of the same name |
| `--release-note <text>`        | Sets the `Remarks` of the revision being released — the current last `Revisions` row, describing the work being signed off. Only with `--release` |
| `--tag`                        | With `--release`: commit the document as it was released, that file alone, and put an annotated tag `<name>-Rev<revision>` on the commit (spaces in the name become hyphens). Local only. See [Tagging a release in git](#tagging-a-release-in-git) |
| `--inspect`                    | Print the document's resolved frontmatter as JSON and exit. Reads the document; renders nothing, writes nothing |
| `--preview-cover`              | Print the document's cover for a live preview as JSON and exit. Reads the document's current text on **stdin**; the file path only locates its assets, project defaults and theme. Writes nothing. See [Live preview in your theme](#live-preview-in-your-theme) |
| `--no-remote-images`           | With `--preview-cover`: fetch no remote image; each gets a neutral placeholder |
| `--answers <file.json>`        | With `--init`: fill the scaffold in from a JSON object instead of the placeholders |
| `--frontmatter-schema`         | Print a JSON Schema of every frontmatter key and exit, for an editor or CI validator (also shipped as `schema/frontmatter.schema.json`) |
| `--json`                       | With `--list-themes` / `--list-styles` / `--check-setup`: print JSON instead of the human listing. With `--lint`: print the findings as one JSON document, each with its rule, message and, where known, line. |
| `--clear-cache`                | Delete the on-disk cache of immutable remote assets (icon fonts, Twemoji) and exit. Rarely needed: a stylesheet that could not be fully inlined is no longer cached, and entries are stamped with a schema version so an upgrade never serves output built by an older release |
| `--list-themes`                | Print available brand packages (themes) and exit                                                            |
| `--list-styles`                | Print the active theme's cover styles and exit                                                              |
| `--setup`                      | Install WeasyPrint, Playwright Chromium, and draw.io if missing, then exit                                  |
| `--check-setup`                | Report which of those `--setup` would install, install nothing, and exit                                   |
| `-q, --quiet`                  | Suppress progress output (warnings and the result line still show)                                          |
| `-v, --version` / `-h, --help` | Version / help                                                                                              |

**`--dry-run`** checks everything that can be decided before rendering — the
theme loads, the `Style` and colour keys parse, the stylesheet and input exist,
the output paths are writable, and for a `pdf` mode WeasyPrint is present — then
reports what it *would* write and stops. Nothing is rendered, nothing is written,
and the source document is left byte-for-byte as it was found, so it is safe to
run against a document you have not finished. It exists because `Mode:` in the
frontmatter had no CLI override meaning "produce nothing".

It also renders the markdown — and only the markdown — so an unresolved
`[!include]` and a missing local image are both reported. No diagram is
rendered, nothing is fetched over the network and nothing is written, which
makes **`--dry-run --strict`** the check to put in a pre-commit hook or a CI
lint job: it exits 6 on a document with a broken reference and 0 on a clean one,
without producing a file.

**`--strict`** turns any warning into exit 6. An export whose image is missing or
whose include does not resolve otherwise exits 0 and writes the file anyway, with
the dead reference in it — right for a draft, wrong for a pipeline producing
deliverables, which has no way to notice. The output is still written under
`--strict`; the exit code is what refuses it, because seeing the broken artifact
is usually how you work out what the warning meant.

**Modes:** `pdf` exports a PDF, `html` exports a standalone self-contained HTML file (banner instead of cover page; `Cover Page: false` governs the PDF cover only, and the banner ignoring it is intended), `debug` is `pdf` but keeps the intermediate `_tmp-<pid>.html` for inspection.

The HTML export adapts to the OS theme via `prefers-color-scheme: dark` — surfaces, code, tables, alerts and admonitions restyle for dark mode. The PDF is always light.

#### Naming the output

An export is written next to its input as `<name>_Rev<revision>.<ext>`. A pattern gives it another name, built from what the document says about itself:

```sh
platen-markdown-export --output-pattern "{title} - Rev {revision} - {date}" spec.md
# Pump station - Rev 2 - 2026-01-15.pdf
```

| Token | Filled in with |
|---|---|
| `{name}` | The input's file name, without its extension and without a `_v1.2` version suffix |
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

#### Several documents at once

Name more than one document, or a folder, and they export in one run:

```sh
platen-markdown-export docs/design.md docs/test-plan.md
platen-markdown-export --strict --no-bump docs             # a whole folder, for CI
```

A folder stands for every `.md` file in it, subfolders included, whose own frontmatter declares a `Mode`. That is what tells a document from the README beside it, so it holds with `--mode` on the command line too. Hidden folders and `node_modules` are skipped, and links to folders are not followed. A file you name yourself is always run, and a document named twice is exported once.

Every document is exported exactly as it would be on its own, with the flags you gave: its own theme, its own output beside it, its own date stamp, and with `--release` its own release. `--audience`, `--profile` and `--output-pattern` apply to every document of the batch. Each gets one result line as it finishes, and the run ends with a summary:

```
  ✔ docs/design.md: design_Rev3.pdf — 12 pages, 0.4 MB in 2.1 s
  ✖ docs/broken.md: exit 3
  ✔ docs/test-plan.md: test-plan_Rev1.pdf — 5 pages, 0.1 MB in 1.8 s
  3 documents: 2 exported, 1 failed
```

A document that fails does not stop the others. Its warnings and errors are on stderr under its name; progress lines are not shown in a batch, so export a document by itself to see them. The exit code is the worst of the runs: a code that means a document was not written ranks above 6 (`--strict` refused a document that was written), and between those the highest number counts. A folder without a single document in it exits 3. When two documents write the same file (`spec_v1.md` and `spec_v2.md` both derive `spec_Rev1.pdf`), the run says which ones and exits 2.

At most `EXPORT_PDF_CONCURRENCY` documents (default 4) run at a time, and they share that number as their render budget, so a batch never renders more diagrams and images at once than a single export may.

`--lint` and `--dry-run` work on several documents as well. `--output`, `--watch`, `--open`, `--diff`, `--inspect`, `--preview-cover`, `--json` and `--tag` take a single document, and exit 2 with more than one input or a folder.

### Exit codes

`0` success · `1` unexpected error · `2` CLI usage error · `3` input file or asset not found · `4` WeasyPrint not found/failed · `5` network error · `6` warnings raised under `--strict`

## Frontmatter reference

Every key a document can set lives in **[docs/FRONTMATTER.md](docs/FRONTMATTER.md)** —
the cover, page geometry, revisions, TOC and document-control keys, with examples.
It is the page you look things up in while writing, so it is its own file.

The minimum a document needs:

```yaml
---
Title: Document Title
Mode: pdf          # pdf, html, debug — or a comma-separated combination
Theme: default     # a folder under themes/
Style: Navy        # a cover style from that theme
Document Info:
    Author: Your Name
    Revision: 1
    Status: Work In Progress
Revisions:
    - {Revision: 1, Date: "2026-01-15", Author: Your Name, Remarks: Initial version}
---
```

## Themes

The new **[Platen theme](themes/platen/README.md)** pairs the Platen wordmark with
serif typography, a full-page colour cover and four restrained ink palettes. Try
`Theme: Platen` with `Style: Ink`, or export its
[sample document](themes/platen/sample%20platen.md).

Authoring and customising a brand package — palettes, styles, logos, templates —
is documented in **[docs/THEMES.md](docs/THEMES.md)**. To use one, name it:

```sh
node dist/index.js --theme modern document.md   # or the Theme: frontmatter key
node dist/index.js --list-themes                # what is installed
node dist/index.js --theme modern --list-styles # and its cover styles
```

To start a brand package of your own, scaffold one:

```sh
node dist/index.js --init-theme ~/themes/acme
```

The last segment of the path is the theme's name. The folder gets a working copy of the `default` theme (manifest, CSS, cover and revision templates, placeholder logos), a sample document that exports as it stands, and a README that lists what to change first. The target must not exist yet, or be empty: an existing non-empty folder is refused with exit 2 and nothing is written. Use the theme by path (`--theme ~/themes/acme`), or by name once its parent folder is on the theme search path (`--theme-path ~/themes`).

### External themes

A theme is a folder with a `theme.json`; `--theme` has always accepted a path to
one. What `--theme-path` adds is **discovery** — pointing the tool at a folder of
themes so they can be listed, picked and validated by name:

```sh
platen-markdown-export --theme-path ~/brand-themes --list-themes
platen-markdown-export --theme-path ~/brand-themes --theme acme document.md
export EXPORT_THEME_PATH=~/brand-themes        # same thing, for every run
```

A root is either a folder of theme folders (like the tool's own `themes/`) or a
single theme folder — one holding a `theme.json` directly, which is what a theme
kept in its own repository looks like. Both work, so you can point this at the
theme itself. Repeat the flag for several roots, or give one `PATH`-style list.
An external theme **shadows** a built-in of the same name — registering a folder
called `default` is how you override the bundled one — and the run says so.

A theme resolves by **either** its folder name or the `name` its `theme.json`
declares. Those routinely differ: the bundled `markedapp-byword` calls itself
`Byword`, and a theme kept in `~/Dev/acme-theme` may well declare `Acme`. Both
spellings work in `--theme` and in a document's `Theme:` key; listings show the
folder name, with the declared name beside it where it differs.

The search path is a CLI concept rather than an editor setting on purpose: the
terminal, the VS Code extension and anything else driving this tool have to agree
about which themes exist. `--list-themes --json` reports each theme's directory
and whether it shipped with the tool, which is what the extension's theme picker
reads.

#### Making a document portable

A flag has to be supplied on every invocation, so a document that uses an
external theme exports from the extension (which passes `--theme-path` from a
setting) and fails from a task, a terminal or CI. Record the path instead of
passing it — put a `platen-markdown-export.json` beside the document, or anywhere
above it:

```json
{ "themePaths": ["./themes", "~/Dev/my-theme"] }
```

It is found by walking up from the **document**, not from the working directory,
so it works whatever the command was run from. Relative entries resolve against
the config file itself, which is what lets a committed `./themes` work on every
machine that checks the repository out; `~` expands. A per-user file at
`~/.config/platen-markdown-export/config.json` (`%APPDATA%` on Windows) sets a
machine-wide default beneath it.

Precedence, highest first: `--theme-path` → `EXPORT_THEME_PATH` → the nearest
project config, then each one above it → the user config.

## Templates and frontmatter defaults

Start a document from a template for its kind (report, technical design, meeting
notes, how-to, your own, or one a theme brings in its `templates/` folder)
instead of a blank scaffold:

```sh
platen-markdown-export --list-templates
platen-markdown-export --init --template report > q3-review.md
```

And give every document in a folder the same branding without repeating it, from
the same `platen-markdown-export.json` that holds `themePaths`:

```json
{
  "templatePaths": ["./templates"],
  "frontmatterDefaults": { "Theme": "acme", "Style": "Navy", "Classification": "Internal" }
}
```

A document's own keys always win over a default. How to write a template, where
templates are found, and which keys cannot be defaults: **[docs/TEMPLATES.md](docs/TEMPLATES.md)**.

## Profiles

A document that goes out in several forms needs the same handful of flags every time. Give each form a name in the `platen-markdown-export.json` beside or above the document:

```json
{
  "profiles": {
    "customer": {
      "theme": "acme",
      "style": "Navy",
      "mode": "pdf",
      "audience": "customer",
      "outputPattern": "{title} - Rev {revision}"
    },
    "internal": {
      "mode": "html",
      "audience": "internal",
      "frontmatter": { "Classification": "Internal", "Variables": { "Contact": "Service desk" } }
    }
  }
}
```

```sh
platen-markdown-export --profile customer spec.md
platen-markdown-export --profile internal --mode pdf spec.md   # a flag still wins
```

| Setting | Does what |
|---|---|
| `theme`, `style`, `mode`, `audience` | Replace `Theme`, `Style`, `Mode` and `Audience` of the document |
| `outputPattern` | Names the output; see [Naming the output](#naming-the-output) |
| `frontmatter` | Any other frontmatter keys. `Variables` and `Document Info` are merged per name, every other key replaces the document's |

Highest first: a flag on the command line, the profile, the document, `frontmatterDefaults`. So a default fills in what the document leaves out, and a profile replaces what it says.

- The nearest config file that defines the profile supplies all of it; the user config comes last. Names are read in any casing.
- An unknown profile exits 2 and lists the ones there are. So does a profile with a value that cannot be used. An unknown setting is a warning.
- **A profile never reaches the document.** `--release` and the date stamp write what the document says about itself and nothing else. For the same reason `Status`, `Date`, `Version`, `Revision` and `Revisions` cannot be set by a profile, nor `Export On Save`.
- An audience set by a profile is added to the default output name when it is not the document's own (`spec_Rev2_internal.html`). A profile that sets both `audience` and `outputPattern` names its output itself, so give two such profiles two patterns, or put `{audience}` or `{profile}` in it.
- `--inspect --profile <name>` prints the frontmatter as that export would read it.

## Watch mode

`--watch` re-exports the document every time it changes, until you stop it with
Ctrl-C — the same loop the VS Code extension runs on save, for anyone not using
VS Code:

```sh
platen-markdown-export --watch --mode html document.md
```

Two things are worth knowing about it.

An export **writes to the document it is watching** — the revision-date stamp,
and on a release the revision bump. Watch mode recognises those writes by their
content, not by timing, so it neither loops on itself nor loses an edit you make
while an export is running.

Running `--watch` *and* the VS Code extension's export-on-save against the same
document is safe but wasteful: both fire on every save, so you pay for two
exports and one of them logs `The source document changed during the export`. The
compare-and-swap that produces that warning is what keeps the two from clobbering
each other's revision stamp — no output is wrong, and the next export writes the
stamp that was skipped. There is deliberately no lock file: a stale one would
make the tool refuse to export, which is a worse failure than doing the work
twice. Pick one of the two, or set `Export On Save: false` on that document.

It watches **what the export read**, not just the file you named. Each run
reports the files it opened — includes, local images, draw.io sources, the
stylesheet — and the watch re-points at that set afterwards, so editing a chapter
re-exports the book that includes it. The project config
(`platen-markdown-export.json`) is not in that set: after editing a profile or
a default there, save the document or start the watch again. The set follows the document as it changes:
add an include and its file is watched from the next run onwards. Files that
merely sit beside a dependency are not watched, only the ones actually used.

## Live preview in your theme

The export is the only place a document used to look like its theme. While
writing, VS Code's Markdown preview — or Markdown Preview Enhanced — showed it in
their own style. `--preview-kit` closes most of that gap: it writes, for every
theme on the search path and every style each one offers, the stylesheet an HTML
export of such a document carries, built by the same code the export runs.

```sh
platen-markdown-export --preview-kit ./preview-kit                            # index.json, one .css per theme/style, preview-plugin.js
platen-markdown-export --preview-kit .crossnote --preview-format mpe           # a parser.js for Markdown Preview Enhanced
```

**VS Code's built-in preview** needs nothing: the extension builds a kit in its
own storage when it starts (and again when theme folders change) and themes the
preview through a markdown-it plugin. **Markdown Preview Enhanced** runs
**Platen Markdown Export: Theme Markdown Preview Enhanced in This Workspace** once, which
writes `.crossnote/parser.js`. MPE evaluates that file in a sandbox with no file
access and ignores `@import "x.css"` unless script execution is on, so the
stylesheets travel inside the parser. Set MPE's `previewTheme` to `none.css` (the
command offers to) so its own theme does not show underneath. An existing
`parser.js` with hooks of your own is never replaced — the command refuses, and
says so. One side effect to know: MPE also runs that hook when it *converts* a
document (its Pandoc and Markdown exports), so those outputs of an export document
end with an empty `<div data-pme-preview="…">`.

Which stylesheet a document gets follows the export exactly:

- Only a document whose frontmatter has a top-level `Mode`, `Theme` or `Style` is
  themed. A README keeps the previewer's look.
- The theme is `--theme` (the extension's `theme` setting) → `Theme` → `EXPORT_THEME`
  → `default`, matched by folder or manifest name. A theme the kit does not hold —
  a typo, or one named by a path — is left unthemed rather than guessed.
- `Style` picks that style; a name the theme does not know tints headings with its
  default palette, as the export does. An inline `Style:` mapping (`Color:` …) is
  previewed with the theme's base stylesheet.

**The cover** shows at the top of VS Code's built-in preview, as the PDF will show
it, for a document whose `Mode` includes `pdf` and whose `Cover Page` is not
`false`. An html-only document shows nothing there: the HTML export's banner is not
previewed. The extension asks the CLI for it with `--preview-cover`, sending the
editor's unsaved text, and rebuilds it as you edit the frontmatter or any file the
cover reads (the photo, a logo, the theme's cover template, a project defaults
file). It is built with your project defaults, and the preview's body then uses the
theme and style the cover resolved, so both agree with the PDF. The sheet scales to
the pane's width, never past its paper size. While it builds, nothing shows in its
place; if it cannot be built, a one-line box says why, with the details in the
extension's output channel. Remote images are fetched for it over HTTPS only, kept
only if they decode as an image, never written to disk, and can be turned off
(`preview.coverRemoteImages`); `preview.cover` turns the cover off altogether.
Markdown Preview Enhanced gets no cover: its sandbox cannot run the CLI.

```sh
platen-markdown-export --preview-cover report.md < report.md                  # {"schema":1,"theme":…,"html":…,"css":…,"deps":[…]}
```

What a preview cannot show stays export-only: pages and page breaks, running
headers and footers, TOC page numbers, and anything the
export *draws* rather than styles — Mermaid, Graphviz, draw.io and infographic
rendering, captions, `[!include]`, code-line highlighting. Code blocks keep the
previewer's own syntax colours where it uses its own highlighter (MPE uses Prism).
The preview always sits on the page's own background, whatever your editor theme
— it stands in for paper. Other extensions that restyle the preview (GitHub
styles, Markdown All in One, MkDocs Material…) keep working on every other
Markdown file, but inside a themed document their styling is reset so the theme's
wins; diagrams (SVG) and KaTeX maths are left untouched. A table or a display
formula wider than the preview pane scrolls sideways inside its own box, so a
narrow side-by-side preview never scrolls the whole page. After editing a theme's CSS, run **Platen Markdown Export:
Refresh Preview Themes** (or re-run `--preview-kit`).

## Revision workflow

Two different things happen to a document, and only one of them is automatic.

**The date stamp is automatic.** When `Status` is `Work In Progress` or
`Released` / `Vrijgegeven`, every export stamps today's date on the **last**
`Revisions` entry, so an exported file and the document it came from never
disagree about the document's own date.

**Cutting a release is not.** Pass `--release`, and after a successful export the
tool will:

1. append a new `Revisions` entry (next revision, today's date, the author of
   the entry before it, or the document's own `Author`; never a value from
   `frontmatterDefaults`),
2. move the document's `Revision:` (top level and under `Document Info`) to the
   new value; the rows already in `Revisions` keep their own numbers,
3. reset `Status:` (top level and under `Document Info`) to `Work In Progress`.

It only does this for a document whose `Status` is `Released` / `Vrijgegeven` —
the status is the document declaring it is final, the flag is you saying cut it
now. A `Revisions` row recording a release that never happened would be a lie in
the document's own history.

```sh
platen-markdown-export --release document.md    # export, then cut the release
platen-markdown-export document.md              # export; the document is untouched
```

Revision increments: `1 → 2`, `A → B`, `Rev1 → Rev2`, `1.0 → 1.1`.

> This used to happen on *any* export of a `Released` document, which was right
> for the export you meant as a release and wrong for the other three ways an
> export happens — the extension firing on save, a CI run, a colleague
> re-exporting to read it. `--no-revision-bump` existed to hold it back and is
> now accepted and ignored.

`--no-bump` suppresses **all** source-file modification, the date stamp included.
Use it in CI, where the checkout is disposable and should stay untouched.

Source edits are written **only after an export succeeds**. A failed export, or a
run with no `Mode` set, leaves the document exactly as it found it. And if the
document changed on disk while the export was running — another window, a watch
in another terminal — the write is skipped with a warning rather than
overwriting that change.

Export on save is **on by default** (`platenMarkdownExport.exportOnSave`). It is deliberately silent — it runs on every save, and a notification each time would be unbearable — so the status bar carries the answer instead: with a Markdown document open it shows whether saving will export it, and hovering says why not when it will not.

One thing worth knowing, because it looks exactly like the feature breaking: **the output filename follows the document's revision.** Cut a release and `report_Rev4.pdf` becomes `report_Rev5.pdf`. If you had the old file open in a viewer it simply stops changing, while saves quietly keep exporting — to the new name.

The VS Code extension's export-on-save only fires for documents that declare a `Mode:` frontmatter key (or when a mode is forced in its settings), so saving a README or a scratch note starts nothing. A document that should be exported by hand but not on every save can opt out on its own with `Export On Save: false` — the CLI ignores that key, since "on save" is not a concept it has.

Releasing has its own command there, **Platen Markdown Export: Export and cut a release**, on the editor and explorer context menus for any Markdown file; no save-triggered export can cut one. It asks the CLI (`--inspect`) whether the revision being released already carries a `Remarks` note and prompts for one only when it does not — the note lands on that outgoing revision, which is the row the cover's revision table shows. Escape abandons the release; an empty box releases without a note, which is what happened before the prompt existed.

Right-clicking gives you a **Platen Markdown Export** submenu in both places: inside a Markdown document it sits next to Format Document, and in the Explorer next to Open. It holds the three frontmatter commands, then the four export modes and the release. Right-clicking a *folder* offers just the new-document wizard, since the rest need a document.

Frontmatter has two commands beside the wizard's: **Platen Markdown Export: Frontmatter Wizard (fill in this document)…** asks the wizard's questions and inserts the block at the top of the file you already have open (refusing one that already has a block), while **Insert Frontmatter Template (static)** drops the placeholder scaffold with no questions at all — instant, and works even when the CLI cannot be resolved.

Two more commands round out the editor side. **Platen Markdown Export: New Document (wizard)…** walks through title, author, theme, cover style, export mode and the optional document controls, then writes the file — the frontmatter itself comes from the CLI's own `--init --answers`, so there is one implementation of the scaffold and it is the one the exporter parses. **Platen Markdown Export: Add External Theme Folder…** registers a folder of themes (see [External themes](#external-themes)) after checking it actually contains some, and **Platen Markdown Export: Select Theme…** picks from every theme the CLI can see, built-in and external.

### Tagging a release in git

Add `--tag`, and the release can be found again:

```sh
platen-markdown-export --release --tag spec.md        # export, commit, tag spec-Rev3, move on to revision 4
platen-markdown-export --diff spec-Rev3 spec.md       # later: what changed since that release
```

Once every output is written, the document is committed on its own and that commit gets an annotated tag, `<name>-Rev<revision>`, with the `--release-note` in both messages. git allows no spaces in a tag, so each run of whitespace in the document's name becomes one hyphen: `Functional design.md` at revision 2 is tagged `Functional-design-Rev2`. The file keeps its name. The tagged copy is word for word the text the outputs were made from. Then the release is cut as usual, so the document in your folder is already the next revision; that change is left for you to commit with your next edits. It also holds the release note's `Remarks`, which are written when the release is cut and so are not in the tagged copy.

Only the document is committed. Other changes you had staged stay staged, the exported files are not added, and nothing is ever pushed. When the current commit already holds the released text, the tag goes on that commit and no new one is made. Your commit hooks and signing settings apply; if a hook puts anything else in the commit, the commit is taken back and nothing is tagged.

Everything that would stop the tag is checked before the export, and exits 2 with nothing written:

- the document is not in a git work tree, is ignored by git, or is a symbolic link,
- the tag already exists, because the revision was released before or because another document's name gives the same tag (`Functional design.md` and `Functional-design.md` do),
- a merge, rebase, cherry-pick, revert or bisect is in progress, or there are unresolved conflicts,
- git does not know your name and email address,
- there is nothing to release (`Status` is not `Released`, no `Revisions` row, no `Mode`), or `Revision` and the last `Revisions` row disagree,
- the name still makes no valid tag once its spaces are hyphens: it starts with `-` or `.`, or holds `..` or one of `~ ^ : ? * [ \`,
- `--tag` without `--release`, or with `--no-bump`, `--watch`, `--inspect` or more than one document.

If something fails after the export (a hook refuses the commit, signing fails), the run exits 1, the outputs stay, and the release is not cut: fix it and run the same command again. The same goes for `--strict`: with `--tag`, a run it refuses (exit 6) makes no commit and no tag, and the document stays at the revision it was.

`--dry-run` with `--release --tag` runs these checks and names the tag it would make.

## Linting a document

`--lint` reads the document and reports structural mistakes a reviewer would otherwise find in the PDF. It also reports a document whose `Review Date` has passed:

```sh
node dist/index.js --lint report.md
node dist/index.js --lint --strict report.md                      # exit 6 on any finding, for CI
node dist/index.js --lint --lint-skip missing-alt,empty-link report.md
```

| Rule | Finds |
|---|---|
| `heading-skip` | A heading more than one level deeper than the one before it (`##` followed by `####`) |
| `missing-alt` | An image with no alt text |
| `uncaptioned-table` | A table with no `Table:` caption, in a document that captions at least one other table. A document that captions none has chosen not to, and is left alone |
| `broken-anchor` | A link to `#something` when nothing in the document has that id, after includes are resolved |
| `empty-link` | A link with no target, or with nothing to click on |
| `review-overdue` | A `Review Date` in the frontmatter that lies before today |

Each finding is a warning that names its rule and quotes the text it is about. Lint resolves includes and renders the Markdown, so an unresolved `[!include]` or an unknown `{{placeholder}}` is reported on the way, but it draws no diagram, fetches nothing, needs no theme and writes nothing: the source document is left byte for byte as it was. Code samples are never linted. Tables the exporter builds itself (the abbreviation glossary, the sign-off table, the document register) are not asked for a caption. An `.html` input is linted as it stands. `--lint-skip` with a name that is not a rule exits 2 and lists the rules.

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

A block that is left out leaves no trace. It is taken out of the text before anything reads it: a heading in it is not in the table of contents and takes no number, a diagram is not drawn, an `[!include]` is not opened, and the exported HTML does not hold it as hidden content. The same goes for the files a document includes, and for both sides of a `--diff` redline. It is not in the source that `Attach Source` puts in the PDF either, and a table of contents typed into that source is written anew there from the headings the pages list, so it names no heading of a block that was left out.

Write a marker in the document itself. One that a variable supplies (`{{name}}` standing for `::: only internal`) is read too late for most of this: the pages leave the block out, the export warns, and with `Attach Source` the source is not attached. Text you type outside a block is yours: a link or a sentence there that names what a block holds is exported as written.

- **Close a block with as many colons as it was opened with.** Containers inside it, also of the same length, are closed first. A block that is not closed runs to the end of the list item, quote or file it stands in, with a warning.
- A marker with no name, an invalid name or `all` hides its block, with a warning.
- A marker in a code block is shown as code.
- A Markdown file quoted as source (`[!include](notes.md "md")`) is shown as it is written, audience blocks included.
- Only the body is filtered. The frontmatter (`Revisions` remarks, `Variables`, `Document Info`) is the same for every audience.
- An `.html` input is exported as it stands, and an audience on it is a warning.
- The VS Code live preview shows the markers and every block.

## Document control

Two blocks a controlled document carries in front of its content are built from data, never typed as a table.

**Sign-off.** `Approvals` in the frontmatter is a list of rows, each with a `Role`, a `Name` and a `Date`:

```yaml
Approvals:
    - { Role: Prepared, Name: W. Breedveld, Date: 2026-12-01 }
    - { Role: Reviewed, Name: J. Jansen,    Date: 2026-12-03 }
    - { Role: Approved }
```

The export renders them as a table with a fourth, empty column to sign in. It stands in front of the table of contents, or in front of the content when the document has none; a line that says only `[!approvals]` puts it there instead. A row with no name or no date is an open signature. That is normal while a document is in work, so nothing is said about it, but on a `Released` / `Vrijgegeven` document each open row is a warning, and `--strict` then refuses the export. `--inspect` reports the rows as `approvals` and the number still open as `approvalsOpen`. The heading and column headers follow `Lang`.

**Document register.** A binder is a document that mostly includes other documents. `Document Register: true` adds a table directly after its table of contents with one row per document included whole: its title, revision, status and date, each read from that document's own frontmatter at export time. The revision follows the same rule as everywhere else (`Document Info.Revision`, then the newest `Revisions` row); the date is that of the newest revision when the document keeps a history. A document with no `Title` is listed by its first heading. Excerpts (`#L…`, `#region=…`), files quoted as code and data files are not documents and are not listed, and neither is a document that an included document includes: it is part of that document.

Both blocks appear in the PDF and the HTML export. The VS Code live preview does not show them.

**Fill in and sign off in the PDF.** `PDF Forms: true` makes the PDF a form. Every task-list checkbox can be ticked, one written as `[x]` starts ticked, and the empty name, date and signature cells of the sign-off table are text fields. A cell that has a value in `Approvals` stays text. The signature field takes a typed name; it is not a digital signature, and nothing locks the document after it is filled in. PDF only: the HTML export and the live preview show the same checkboxes as before. A PDF with text fields is larger: so that a reader can type any character, it carries the whole font of the cell and not only the letters the page uses, which adds 1 to 2 MB with the default theme's font. Checkboxes alone add nothing.

A PDF conformance level (`PDF Variant`) may not allow it. An ordinary PDF and PDF/UA can be a form. In PDF/A and PDF/X the fields WeasyPrint makes are not valid, so there the export raises a warning and writes the static checkboxes and the empty table. The same goes for a WeasyPrint without `--pdf-forms`.

**Review date.** `Review Date` in the frontmatter is the day the document has to be looked at again, written `YYYY-MM-DD`:

```yaml
Review Date: 2027-03-01
```

Once that day has passed, the export warns that the document is overdue for review, so `--strict` refuses it, and `--lint` reports a `review-overdue` finding. On the day itself it is still in time; "today" is the date on the machine that exports. A future date, or none, says nothing. A value that is not a real date (`01-03-2027`, `2027-02-30`, `next spring`) is a warning and is ignored. `--inspect` reports `reviewDate` and `reviewOverdue`. The date is not printed in the document; put it in `Document Info` as well if readers should see it.

**Uncontrolled copy.** A printed page cannot update itself. `Uncontrolled Copy: true` prints a line up the right margin of every page of the PDF that says so and gives the day it was exported:

```yaml
Uncontrolled Copy: true          # "Uncontrolled copy - exported 2026-12-22"
Uncontrolled Copy: Printed copies are not maintained
```

The standard phrase and the word before the date follow `Lang` (`nl`, `de`, `fr`, `es`, English otherwise). A string replaces the phrase and keeps the dated part. The date is that of the machine that exports, not the revision date in the footer. It stays on a released document, since a printed copy of a released document goes stale too.

The line stands in the side margin, so the header, classification, footer, logo and page number stay where they are. It is not on the cover, which has no margin, and it is PDF only. Keep the phrase short, because it is set as one line: a line too long for the page, or a right margin under 4 mm, is a warning.

**Keywords and subject.** A document management system finds a PDF by what the file says about itself. Next to the title and author, the export writes `Keywords` and `Subject` into the PDF's document information, and into `<meta name="keywords">` and `<meta name="description">` in the HTML export:

```yaml
Keywords: [pump station, maintenance]     # or: pump station, maintenance
Subject: How to service the P-100 pump
```

`Keywords` is a list or a comma-separated string. Empty and repeated words are dropped, and a list entry that holds a comma counts as two words, because a PDF keeps its keywords as one comma-separated string. `Subject` is one line. A value of another shape (a mapping, or a list as `Subject`) is a warning and is ignored. An `.html` input that declares its own `keywords` or `description` keeps it.

**The source in the PDF.** `Attach Source: true` embeds the document's own Markdown file in the PDF, under its own name. Open the attachments pane of a PDF reader to get it back, or `pdfdetach -save 1 document.pdf`. What is embedded is the source as this export rendered it, so with the revision date it stamps: after an ordinary export it is byte for byte the file on disk, and after `--release` it is the revision that was released, not the next one the document moves on to. It is one file: an `[!include]` line is in it as a line, and images and included files are not. PDF only; the HTML export carries no attachment.

The attachment is the whole source, for everyone who gets the PDF: the full frontmatter, HTML comments and any path you wrote in it. The exception is [audience blocks](#one-document-several-audiences): the attached source is what this export shows. Blocks the export's audience may not see are left out of the attachment as well, so a customer's PDF does not carry the internal text. The attachment is then no longer byte for byte the file on disk. A document without audience blocks is attached unchanged.

A PDF conformance level (`PDF Variant`) may not allow it. An ordinary PDF, PDF/A-3, PDF/A-4e, PDF/A-4f and PDF/UA take the attachment. PDF/A-1 allows none, PDF/A-2 and PDF/A-4u only files that are PDF/A themselves, and PDF/X is a print-exchange format; there the export raises a warning and writes the PDF without the attachment. The same goes for a WeasyPrint without `--attachment`.

**Redline between revisions.** `--diff` exports the document with what changed since an earlier version drawn on it. The earlier version is a file (an old copy kept beside the document) or a git ref, the document as it was in that commit, tag or branch:

```sh
platen-markdown-export --diff HEAD~1 spec.md          # against the previous commit
platen-markdown-export --diff v1.2 --mode pdf spec.md # against a tag
platen-markdown-export --diff spec-rev1.md spec.md    # against a file
```

Inserted text is green and underlined, deleted text red and struck through, and every block that was added, removed or changed has a bar in the margin: green, red or amber. A legend at the top gives the three counts and what the document was compared with, in the document's `Lang`. Paragraphs are compared word by word, tables row by row and lists item by item. A code block, a formula, a diagram or an image cannot carry marks inside it, so the new one is shown as added and the old one as removed.

The redline is written beside the ordinary output as `<name>_Rev<r>_redline.<ext>`, so it never replaces the document it is a picture of; `--output` names the file instead. A redline run never writes the source document, with or without `--no-bump`, and `--diff` cannot be combined with `--release`, `--watch` or `--inspect`. With `--strict`, a warning still refuses the export.

What a redline does not show:

- **Frontmatter.** Only the body is compared. The cover, the revision table and the header are those of the current version.
- **Included files.** The comparison runs on the document's own text, before includes are resolved. A changed `[!include]` line is shown; a change inside the included file is not.
- **Deleted content, as it rendered.** Whatever was deleted is shown as the text it was, and does nothing. A deleted heading is struck through as ordinary text, so it is not in the table of contents and takes no number. A deleted image is its Markdown, struck through: the file is not read and need not exist any more. A deleted diagram, formula or code block is its source in a plain code block. A deleted `[!include]`, link, footnote, caption, HTML tag or `{.class}` block is literal text. Only what is added or unchanged is rendered.
- **A changed heading** is shown as the old text struck through, followed by the new heading.

A value that is not an existing file is read as a git ref, and git is then asked for the document at that ref. A value that starts with `-` or contains `:` is refused (exit 2); an unknown ref, a document that did not exist at that ref, or a folder outside any repository is exit 3.

## Review marks

A reviewer can write in the document itself, in [CriticMarkup](https://github.com/CriticMarkup/CriticMarkup-toolkit):

| Written | Renders as |
|---|---|
| `{>> comment <<}` | A note in the line, in small type behind a coloured bar, introduced with "Comment:" |
| `{== highlighted ==}` | Marked text |
| `{++ added ++}` | Inserted text, green and underlined |
| `{-- removed --}` | Deleted text, red and struck through |
| `{~~ old ~> new ~~}` | The old text deleted, the new text inserted |

They work in running text, headings, lists, quotes, admonitions, footnotes and table cells, and in included documents. The label of a comment follows `Lang` (`nl` gives "Opmerking:").

A comment is text and nothing else: Markdown, HTML, a `{{variable}}` or a `|` in it is shown as typed, and a `|` does not split a table cell. Removed text does nothing: an `[!include]` or an image in it is not read. A comment or removed text in a heading or a caption is drawn in a paragraph of its own behind it, so it never reaches the table of contents, the PDF outline or the running header. A comment behind a directive or a container's opening line moves behind it in the same way.

To add, remove or highlight whole blocks, put the mark on lines of its own:

```markdown
{++
## Commissioning

1. Fill and vent both pumps.
++}
```

Whole table rows can be marked too: `{++| Flow meter | DN 125 |++}`. A mark that starts in one paragraph and ends in another without lines of its own cannot be drawn. It is left as typed, with a warning, and so is a mark that is never closed.

Marks in inline code and in code blocks are left alone. To show the characters elsewhere, escape the brace: `\{>>`. Attributes such as `{.class}` and `{#id}` keep working on the same line.

Review marks are normal while a document is in work, so nothing is said about them. In a `Released` / `Vrijgegeven` document they raise a warning, and `--strict` then refuses the export. `--inspect` reports how many there are, in included documents too, as `reviewMarks`, counted as the chosen audience sees the document. An export never removes or accepts a mark: settle it in the source.

In a redline (`--diff`, see [Document control](#document-control)), a mark that did not change is drawn as usual, a new one is drawn as inserted, and one that is gone is struck through as it was typed.

The VS Code live preview does not show review marks.

## Markdown features

Beyond standard markdown-it (tables, typographer, linkify):

- **Includes** — `[!include](other.md)` on its own line splices in another file: frontmatter and its own TOC are stripped, `(Rev. X)` is appended to its first heading, relative image paths are rewritten, circular includes are guarded. A directive inside a fenced code block is shown as written, wherever the fence is nested (a list item, an admonition), so a document can show the syntax. Extensions:
  - **Non-markdown files** are quoted as a fenced code block with the language inferred from the extension (`.ts` → typescript, `.ps1` → powershell, …), so docs can quote live source instead of a copy that rots. The fence is grown longer than any backtick run inside the file.
  - **`#L` fragments** take only those lines — `[!include](src/types.ts#L10-L25)`, or `#L10` for one line. On a markdown include the excerpt is spliced inline (no page break, no revision heading).
  - **`#region=` takes a named region** — `[!include](src/client.ts#region=setup)` takes the lines between `#region setup` and its `#endregion`, so an excerpt stays right when lines are added above it. The markers are the ones editors fold on, behind any comment opening: `//#region setup`, `# region setup`, `-- #region setup`, `/* #region setup */`, `<!-- #region setup -->`, `#pragma region setup`, and Visual Basic's `#Region "setup"` with `#End Region`. The marker lines are left out, those of nested regions too, and the indentation all lines share is dropped. The name is matched exactly and may hold spaces: `#region=Read properties`. It works wherever a line range does: with a language title, on a data file (the header line is kept), and on a markdown file, where the region is spliced inline and only the `<!-- #region … -->` form counts, outside code blocks. A name the file does not have is a warning that lists the regions it has, and nothing is included; so are a region that is empty or never closed. When two regions share a name the first is taken, with a warning.
  - **Data files become tables** — `[!include](parts.csv)` renders a `.csv` or `.tsv` file as a table, read at every export, so a parts list or a price table stays the file's and not a pasted copy. The first record is the header. A `.csv` may use commas or semicolons (the first line decides, so an Excel export from a comma-decimal locale works as it is); quoted fields, doubled quotes and line breaks inside quotes are read as CSV defines them. A column that holds only numbers is right-aligned. Every cell is text and nothing else: a `|`, a backtick, `{.class}`, `{{Name}}` or `<tag>` in the data shows as written. `#L5-L20` takes those lines of the file and always keeps the header, a `Table: caption` line under the directive captions it, and a language title (`[!include](parts.csv "csv")`) quotes the file as source instead.
  - **Excel workbooks become tables** — `[!include](bom.xlsx)` renders the first visible sheet of an `.xlsx` or `.xlsm` file, `#Sheet name` another sheet, and `#Sheet name!A1:D20` a cell range. The sheet name is written as it is on the tab, spaces and parentheses included, with no escaping: `[!include](bom.xlsx#BOM (2)!A1:D20)`. Excel's own spelling, `'BOM (2)'!$A$1:$D$20`, is read too. The first row is the header; without a range the table runs from the first filled cell to the last, and empty rows are left out. Cells show what the workbook shows: a formula is the result the workbook stored, and numbers and dates follow the cell's number format, always with a decimal point and a comma for thousands. A date the workbook leaves to the reader's system settings (Excel's default short date) is written as an ISO date, `2026-03-05`, and a number without a format is written out in full. Number columns are right-aligned, and every cell is text, as in a `.csv`. A `Table: caption` line captions it, and `--watch` follows the file.
    - Hidden rows and columns inside the range **are included**; the progress line counts them. A merged cell has its text in its first cell.
    - A formula cell with no stored result, which is what a workbook written by a script can hold, is left blank with a warning. Opening and saving the workbook in Excel fills it in.
    - A sheet that does not exist (the warning lists the ones there are), a bad or empty range, a password-protected or damaged workbook, and a language title are each a warning, and the directive stays as written. So is `.xls` or `.xlsb`: save the workbook as `.xlsx`.
    - Bounds, each a warning when crossed: a 50 MB file, 100,000 cells and 5 million characters in one table, 64 MB for one unpacked sheet.
  - **A link title overrides the language** — `[!include](Main.config "xml")`, for extensions that don't identify their content. Combines with a range: `[!include](Main.config#L5-L40 "xml")`. Because a language only means anything for a code block, giving one also *forces* code-block treatment — which is how a `.md` file can be quoted as source instead of spliced in.
- **Table of contents** — an existing TOC list (e.g. from VS Code's *Markdown All in One*) is detected, wrapped in `<nav class="toc">`, and rebuilt from the merged headings of the final document.
- **Admonitions** — MkDocs style (`!!! warning "Title"` with 4-space-indented body) and container style (`::: tip Title` … `:::`). Aliases: note, abstract/summary/tldr, info/todo, tip/hint/important, success/check/done, question/help/faq, warning/caution/attention, failure/fail/missing, danger/error, bug, example, quote/cite.
- **GitHub alerts** — `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`.
- **Mermaid** — ` ```mermaid ` fences are rendered to SVG via headless Chromium.
- **Graphviz** — ` ```dot ` or ` ```graphviz ` fences are laid out to SVG via a WASM build of Graphviz (`@hpcc-js/wasm-graphviz`) — no browser, no network, no external binary to install.
- **Infographics** — ` ```infographic ` fences render [AntV Infographic](https://github.com/antvis/infographic)'s declarative syntax — lists, sequences, hierarchies, comparisons and charts, 276 templates — to SVG, with no browser. A block starts with `infographic <template-name>`; an unknown name is refused, naming the closest real one when there is one, rather than silently rendering a different template. Text is set in Arial, since the library's fonts live on Ant Group's CDN — except the one the built-in `hand-drawn` theme asks for, which ships with this tool (a 53 KB Latin subset of [851手書き雑フォント](https://pm85122.onamae.jp/851fontpage.html), embedded in each diagram that uses it; see `assets/fonts/`) so that `theme hand-drawn` looks hand-drawn in the PDF and the HTML export alike. Many templates give text a **fixed slot**: keep labels short, or they wrap into the text below — exactly as they do in a browser. Icons are [Iconify](https://icon-sets.iconify.design/) names such as `mdi/home`; see `--infographic-icons`. One PDF limitation: WeasyPrint draws nothing for a shape filled with a partly transparent gradient, so 15 of the templates lose some shapes there — the arrows between `sequence-steps-simple`'s steps, for one.
- **Colour emoji in a diagram label** render when the installed WeasyPrint can actually draw them, and are otherwise stripped rather than crashing the export — checked once per run against the real binary, not guessed from a version number.
- **draw.io** — `![Caption](diagram.drawio)` renders page 1; `![…](diagram.drawio#page=2)` selects a page. Requires the draw.io desktop app.
- **QR codes** — a ` ```qr ` fence draws its content (a URL or any short text) as a QR code, in the PDF and the HTML export. It is inline SVG, so it is sharp at any print size, and the content is only encoded, never opened or fetched. A `Figure:` caption under it is numbered with the other figures. The printed side is 30 mm, white margin included; ` ```qr size=50mm ` changes it (10 mm to 200 mm, in `mm`, `cm`, `in`, `pt` or `px`). The content is taken as written: `{{Variables}}` are not substituted inside a fence. A code holds up to 2331 bytes of UTF-8 text; more than that, or an empty fence, warns (so `--strict` refuses the document) and draws nothing. The longer the text, the finer the code, so print a long one larger.
  ````markdown
  ```qr
  https://example.com/manuals/pump
  ```

  Figure: Scan for the live instruction
  ````
- **Math** — KaTeX, inline `$…$` and block `$$…$$`.
- **Abbreviations** — `*[ABBR]: Definition` definitions get `<abbr>` markup plus an auto-generated, alphabetised glossary section (localised via `Lang`).
- **Footnotes, task lists** — task checkboxes are replaced with print-safe SVGs. `PDF Forms: true` makes them fillable in the PDF; see Document control.
- **Emoji** — rendered as inline [Twemoji](https://github.com/jdecked/twemoji) SVG images (baseline-aligned, font-independent, inlined as data URIs) so they look the same in every theme and on any host.
- **Icons** — Font Awesome Free (`fa-…`) and Phosphor (`ph ph-…`, `ph-bold …`) classes are auto-detected; only the needed font CSS is fetched (and disk-cached for offline reuse).
- **Attributes** — `{.class}` via markdown-it-attrs, e.g. `## Chapter {.page-break-before}`.
- **Appendices** — `## Drawings {.appendix}` labels the heading "Appendix A. Drawings", the next one "Appendix B.", in the document's `Lang` (`nl` gives "Bijlage A.", `de` "Anhang A.", `fr` "Annexe A.", `es` "Anexo A.", English otherwise). With `Numbered Headings` on, its sub-headings are numbered `A.1`, `A.1.1`; with it off, only the appendix headings themselves get a label. The table of contents, the running header and a numbered reference show the same label. An appendix runs until the next heading of its own level or higher, and an unmarked heading after it goes on with the ordinary numbers. The class works on any level, so it also marks a whole included document from its `#` title. Add `.page-break-before` to start an appendix on a new page: `## Drawings {.appendix .page-break-before}`.
- **Resizing an inline image** — `![Caption](image.png){style="width:150px"}`. Use `style="width:..."`, not a bare `{width=150px}`: every theme's CSS sets `img { width: auto }`, which overrides a plain HTML `width` attribute but not an inline `style`.
- **Hex color chips** — inline code containing a hex value (`` `#009146` ``) is rendered with that color as background.
- **Keyboard keys** — `<kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Space</kbd>` renders as key caps.
- **Highlight, subscript, superscript** — `==highlighted==`, `H~2~O`, `x^2^`.
- **Redline marks** — `<ins>inserted</ins>` and `<del>deleted</del>` render as green-underlined and red-struck spans, for revision-marked documents. The tint is on the **HTML tags**, so plain markdown stays portable: `~~struck~~` is an ordinary strikethrough and `++underlined++` a plain underline (the underline markdown otherwise lacks), neither implying a tracked revision. `<u>` and `<s>` are likewise plain.
- **Review marks** — `{>> comment <<}`, `{== highlighted ==}`, `{++ added ++}`, `{-- removed --}` and `{~~ old ~> new ~~}`, for reviewing in the document itself. See [Review marks](#review-marks).
- **Spanning table cells** — `{colspan=2}` / `{rowspan=2}` on a cell (via markdown-it-attrs). The covered cells are simply *not written*, so a spanning row has fewer `|` cells than the header.
- **Definition lists** — a term on one line, `: definition` on the next.
- **Code line highlighting** — ` ```typescript:2,4-6 ` tints those lines. The colon suffix is deliberate: a `{2,4-6}` suffix would be swallowed by markdown-it-attrs, which already owns `{…}` on fence lines.
- **Code titles** — ` ```ts title="src/index.ts" ` puts a header on the code block, in the PDF and the HTML export. It combines with line highlighting (` ```ts:2,4-6 title="src/index.ts" `), `Code Line Numbers` and the `copy` / `nocopy` flags, in any order after the language; the Copy button copies the code and not the title. The title is text and is shown exactly as typed: `<b>`, `**` and backslashes are characters. There is no escape for a quote, so put a title that holds a `"` in single quotes: `title='say "hi"'`. A diagram fence (` ```mermaid `, ` ```dot `, ` ```infographic `) has no header: a title there is a warning and the diagram renders as usual. Use a `Figure:` caption instead.
- **Copy buttons** — in the HTML export every code block gets a Copy button (shown on hover, always on touch screens). It copies the code exactly, without line numbers, and confirms in the theme's accent colour. Set `Copy Buttons: false` to keep buttons only on blocks you flag with ` ```powershell copy `; ` ```bash nocopy ` opts one block out either way, and both flags combine with line highlighting (` ```powershell:2 copy `). The PDF never shows a button. A real clipboard button in a PDF would need Acrobat-only PDF JavaScript, so there the code stays selectable text.
- **Captions** — a `Table: caption` or `Figure: caption` paragraph directly under a table, an image or a rendered diagram (Mermaid, Graphviz, infographic) becomes an auto-numbered caption (`Table 1.`, `Figure 1.`); the two counters are independent. Feeds the optional `List of Tables` / `List of Figures` indexes. The labels and index headings follow `Lang` (`nl` gives `Tabel 1.` and `Lijst van tabellen`; also `de`, `fr`, `es`, English otherwise); the `Table:` / `Figure:` source syntax stays the same in every language.
- **Caption ids** — give a caption an id of your own with `Figure: Pump layout {#fig-pump}` (or `Table: Sizes {#tbl-sizes}`), so a reference can point at it. A class may stand beside the id. A caption without one keeps its generated id (`figure-1`, `table-1`), which shifts when a caption is added above it.
- **Columns** — `:::: columns` wrapping `::: column` blocks lays content out side by side. Nested containers must use fences of *differing* length (`::::` outside, `:::` inside) — equal-length fences are ambiguous to markdown-it-container.
- **Work-instruction steps** — inside `::: steps`, each item of the ordered list is one step: a number badge, the text, and the step's first image beside the text. A step is never split across pages, unless it is taller than a page on its own. The image is the first one in the step's own paragraphs (markdown or a raw `<img>`); images in a nested list, table or quote stay where they are, and so does a second image. A `Figure:` caption under the image goes with it. Numbering follows the list's own start number; in a `--diff` redline a deleted step shows × and takes no number, so the other numbers are those of the new document. On a narrow screen the HTML export puts the image under the text. To put an admonition or another `:::` block inside a step, give the outer fence more colons (`:::: steps`).
- **Image callouts** — `{callouts="1:20%,35%; 2:60%,70%"}` on any image draws numbered markers over it, in the PDF and the HTML export: each entry is a number, then the position as percentages of the image from its left and top edge. A value that cannot be read warns (so `--strict` refuses the document) and the plain image is drawn. A raw tag takes the same value: `<img src="panel.png" callouts="1:20%,35%">`.
  ```markdown
  ::: steps
  1. Switch off the main isolator and lock it.

     ![Isolator](isolator.jpg)

  2. Check that the gauge shows zero.
  3. Note the drain tap (1) and the earth strap (2).

     ![Panel](panel.png){callouts="1:20%,35%; 2:60%,70%"}

     Figure: The control panel
  :::
  ```
- **Landscape / portrait sheets** — `::: landscape` gives its content its own rotated sheet, for wide tables; `::: portrait` is the mirror, forcing an upright sheet inside a landscape document. Each forces its own orientation regardless of the document's `Orientation`, so a container matching the default is simply a no-op.
- **Numbered references** — `[](#fig-pump){.ref}` renders what its target is called, as a link: "Figure 3" or "Table 2" for a caption, in the document's `Lang` (`nl` gives "Figuur 3"), "2.1" for a numbered heading, "Appendix A" for an appendix. The label is read from the caption or heading itself, so the two cannot disagree, and it follows when something is inserted above. A target may stand before or after the reference. Text between the brackets is kept in front: `[as shown in](#fig-pump){.ref}` gives "as shown in Figure 3" (a label you typed yourself is not repeated). When headings are not numbered, a reference to one shows the heading's text. `{.ref .page-ref}` adds the page number in the PDF: "Figure 3 (page 12)". A reference to an anchor that does not exist, or to something that is neither a caption nor a heading, is a warning, so `--strict` refuses it; the page then shows the anchor (`#fig-pump`) and never an empty link.
- **Cross-references** — `[text](#anchor){.page-ref}` appends the target's resolved page number at export time, worded in the document's `Lang` (`nl` gives "(blz. 12)").
- **Table fitting** — words are never broken inside a table: cells wrap at word boundaries only, with hyphenation off, because a value split mid-word reads as a typo. A table whose header has 10 or more columns is tagged dense automatically and buys its width back from padding and type size (13px → 5px horizontal padding, 0.8em text) rather than from the words. A table still too wide after that wants `::: landscape` or fewer columns.
- **Scheme classes** — every palette exposes two utility classes for inline colour blocks, `<theme>-<palette>-scheme` (heavy) and `<theme>-<palette>-light-scheme` (content-first), e.g. `<div class="default-navy-scheme">…</div>`. The text colour is picked automatically: white where it clears WCAG AA against the background, the palette's darkest stop where it doesn't, so a pale `main` can't produce unreadable white-on-light text.
- **Collapsible details** — `<details>`/`<summary>` renders as a styled block: always expanded in the PDF (there is no clicking on paper), genuinely collapsible in the HTML export.

## Environment variables

| Variable                                      | Purpose                                                              |
| --------------------------------------------- | -------------------------------------------------------------------- |
| `EXPORT_THEME`                                | Brand package to use (same as `--theme`; default `default`)          |
| `EXPORT_TEMPLATE_PATH`                        | Extra template folders (same as `--template-path`), a `PATH`-style list |
| `EXPORT_PDF_DPI`                              | WeasyPrint DPI (default 300)                                         |
| `EXPORT_PDF_VARIANT`                          | Default `--pdf-variant` when the flag is not given (default: none — an ordinary PDF) |
| `EXPORT_INFOGRAPHIC_ICONS`                    | Default `--infographic-icons` when the flag is not given: `iconify` (default), `weavefox` or `none` |
| `EXPORT_PDF_TIMEOUT_MS`                       | Network fetch timeout (default 15000)                                |
| `EXPORT_PDF_IMAGE_QUALITY`                    | JPEG quality for resized body images, 1–100 (default 88)             |
| `EXPORT_PDF_LOGO`                             | Override the header/footer logo path                                 |
| `EXPORT_PDF_LOGO_WHITE`                       | Override the cover-page (white) logo path                            |
| `EXPORT_PDF_CONCURRENCY`                      | Max diagrams/images rendered at once, and max documents at once in a batch (1–64, default: 4) |
| `EXPORT_PDF_MAX_RESPONSE_MB`                  | Ceiling on a single remote fetch, 1–2048 (default 50)                |
| `EXPORT_PDF_ALLOW_PRIVATE_HOSTS`              | Allow fetches to loopback/private/link-local addresses (default off) |

**`EXPORT_PDF_ALLOW_PRIVATE_HOSTS`.** A document decides which URLs get fetched —
an `<img src>`, a `<link href>`, a theme font — and the machine exporting it can
reach things the document's author cannot: a service on `localhost`, an intranet
host, a cloud metadata endpoint at `169.254.169.254`. Because the fetched bytes
are embedded in the output, that is exfiltration as well as probing, so those
address ranges are refused by default and the refusal names this variable. Set it
to `1` for a document that genuinely pulls assets off your own network.

A theme may also declare a font with an `env` key instead of `url` in its `theme.json` `fonts[]`, to load that font's URL from the environment rather than committing it — useful for a private theme with a licensed webfont kit URL that shouldn't be checked in.

## What a document can reach

Exporting a document runs code on its behalf, so it is worth being explicit about
what a `.md` file is able to make this tool do. The question matters most when
the document is not yours — the VS Code extension exports on save, so opening
someone else's repository and pressing <kbd>⌘S</kbd> is enough to start a run.

**Contained already:**

- **Remote fetches cannot reach your network.** Loopback, private, link-local
  (including the cloud metadata endpoint) and carrier-grade-NAT ranges are
  refused, and the check runs on the address actually dialled rather than on the
  hostname, so DNS rebinding does not get around it. Opt in per machine with
  `EXPORT_PDF_ALLOW_PRIVATE_HOSTS=1`.
- **WeasyPrint is held to the same rule.** It fetches anything the exporter did
  not embed (a `url()` in a `<style>` block, an `@import`, an image whose fetch
  failed), so it runs with the exporter's local server as its proxy and every
  request it makes passes the same guard. Proxy variables from your own
  environment are not handed to it.
- **Mermaid diagrams cannot reach the network at all.** A diagram label may
  contain HTML, so `A["<img src='https://example.invalid/?x=1'>"]` is an ordinary
  node that a browser would dutifully fetch. Every request the render page makes
  is aborted.
- **Graphviz diagrams have no browser to abuse in the first place.** Layout runs
  in a pure WASM module inside the same Node process — there is no page, no
  DOM, and nothing capable of issuing a network request.
- **Infographic icons send only icon names — and only where you said.** The
  library looks every icon up through one endpoint, Ant Group's WeaveFox service
  at `www.weavefox.cn`, with the icon's name as the query — or a free-text term
  written `ref:search:…`, and in some fallback cases the item's label or
  description. Each request it makes passes through a policy this tool
  enforces, chosen with `--infographic-icons`:
  - `iconify` (default): a lookup for a well-formed icon name such as `mdi/home`
    becomes a fetch of that one icon from Iconify. Anything else — free text,
    labels, descriptions — is answered "not found" without a request, so an
    icon lookup never sends anything but an icon name.
  - `weavefox`: lookups go to WeaveFox unchanged. **Data may go to servers in
    China**, and every export that sent any says so, and how many.
  - `none`: nothing is sent — no icon lookup, and no remote image either; icons
    are left out.

  The choice is a flag, an environment variable (`EXPORT_INFOGRAPHIC_ICONS`) or a
  machine-scoped editor setting — deliberately not a frontmatter key, so a
  document you received cannot opt your machine in. A remote asset a diagram
  names explicitly goes through the same private-address guard as any other
  fetch. The library runs in a worker thread, so the browser globals it installs
  for itself never leak into the rest of the export.
- **No shell.** Every external command runs through `execFile` with an argument
  array, so nothing in a document or a path can become shell syntax.
- **Redirects cannot change scheme or carry headers cross-origin**, and a single
  response is capped (`EXPORT_PDF_MAX_RESPONSE_MB`).
- **`Attach Source` attaches the document and nothing else.** The key is a yes or a no: it takes no file name, and a value that looks like one is a warning. The exporter hands WeasyPrint the bytes through its own local server and never a path, so WeasyPrint keeps running with `http`, `https` and `data` as the only schemes it may read.
- **A form in the PDF has only the fields the exporter made.** `PDF Forms` turns task-list checkboxes and open sign-off cells into fields with generated names. Any other form control written as HTML in the document (`<input>`, `<button>`, `<select>`, `<textarea>`) is shown as static text, so a document cannot put in a button that sends what the reader typed to an address of its choosing.

**Not contained — by design:**

- **`[!include]` and local `<img>` paths are not restricted to the document's own
  directory.** `[!include](../shared/header.md)` is a normal, useful thing to
  write, and a book assembled from parts a level up is the feature working as
  intended — so there is no root to escape from. The consequence is that a
  document you did not write can pull any file the exporting user can read into
  the output: `[!include](~/.ssh/id_rsa "text")` embeds it in the PDF.

  There is no path from there to an attacker — every URL in a document is fixed
  at authoring time, and the guards above mean nothing can be sent anywhere — so
  this is a document that can *embed* your files, not one that can *exfiltrate*
  them. It still matters if you then share the PDF.

  **If you export documents you did not write**, treat the export as running with
  your file-read permissions: skim the frontmatter and the `[!include]` lines
  first, or turn off `platenMarkdownExport.exportOnSave` so nothing runs
  unattended. Per-document, `Export On Save: false` does the same.
- **A document can attach other files from its own folder.** WeasyPrint embeds what a hand-written `<link rel="attachment" href="notes.txt">` names, with or without `Attach Source`, and no page of the PDF shows it. That reaches files in the document's directory and below; anything above it, and any `file://` URL, is refused.

## Development

```sh
npm run check        # every gate CI runs, in CI's order — run this before pushing
npm run build        # tsc → dist/ (incremental)
npm run watch        # rebuild on change
npm test             # builds, then runs node --test
npm run lint         # eslint
npm run verify:pdf      # export a real PDF through WeasyPrint and check it
npm run verify:pdf:all  # …through every shipped theme
npm run verify:samples  # …and every theme's own sample document (needs Chromium + draw.io)
```

The VS Code extension has two suites of its own, run from `vscode-extension/`:
`npm test` covers `core.ts` — everything decidable without an editor — and
`npm run test:integration` launches a real VS Code and drives the commands
inside it, so command registration, the new-document wizard and the release-note
prompt are checked rather than clicked through by hand. The launcher reuses an
installed VS Code when it finds one; CI downloads one and runs it under `xvfb`.

The unit suite is self-contained — no WeasyPrint, no Chromium, no network — which is why `verify:pdf` exists separately: it is the only check that exercises the actual PDF output. CI runs both.

`npm run check` bundles the five gates CI applies (`check:versions`, `check:changelog`, `lint`, `test`, `verify:pdf`) so a push is not the first thing that runs them. Two of those used to be reachable only on a runner: `check:changelog` failed *after* a tag was pushed, and `verify:pdf` was never prompted for locally, so a rendering regression reached CI before its author saw it. On a machine with no WeasyPrint `verify:pdf` reports a skip rather than a failure — CI passes `--require`, so it is never skipped there.

Releasing (the CLI and the VS Code extension ship together, on one version):

```sh
npm run version:set -- 1.1.0   # both manifests + both lockfiles
npm run check:versions         # asserts nothing drifted
# update CHANGELOG.md, commit, then:
git tag v1.1.0 && git push origin v1.1.0
```

The tag triggers `.github/workflows/release.yml`, which re-runs every gate, builds the tarball and one `.vsix` per platform (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64` — VS Code picks the matching one), and attaches them to a GitHub Release. Changes are recorded in [CHANGELOG.md](CHANGELOG.md).

Pipeline overview: markdown → HTML ([markdown.ts](src/markdown.ts)) → Mermaid/Graphviz/infographic/draw.io rendering + image inlining ([mermaid.ts](src/mermaid.ts), [graphviz.ts](src/graphviz.ts), [infographic.ts](src/infographic.ts), [drawio.ts](src/drawio.ts), [images.ts](src/images.ts)) → cover page, fonts, CSS and TOC ([cover.ts](src/cover.ts), [css.ts](src/css.ts), [html.ts](src/html.ts)) → served to WeasyPrint over a localhost server ([weasyprint.ts](src/weasyprint.ts)). Orchestrated by [index.ts](src/index.ts).

## License

The code is [MIT-licensed](LICENSE).

The `modern` theme bundles third-party assets under their own terms, not MIT:

- **Hero photos** (`themes/modern/hero/*.webp`) are from Unsplash, used under the [Unsplash License](https://unsplash.com/license) (free for commercial and non-commercial use, no permission required). Each cover style's photographer credit is recorded in `themes/modern/theme.json`'s per-style `attribution` field.
- **Fruit-icon logos** (`themes/modern/logos/modern-logo-*.svg`) are original artwork made for this theme — simple flat-colour icons, no third-party source, covered by the same MIT license as the rest of the repo.
