# Pipeline and CLI flow

How one export runs, from argv to the written output, and the modules that own each stage. Reached from [`CLAUDE.md`](../../CLAUDE.md). Domain terms are in [`GLOSSARY.md`](../../GLOSSARY.md).

## Overview

The program is one async `main()` in `src/index.ts` that runs a linear pipeline of string transformations on an HTML document. Each `src/*.ts` module owns one stage and exports its logic together with the CSS it injects (`*_CSS` constants), which `index.ts` assembles into `<head>`.

## Pipeline shape

1. **Markdown to HTML** - `markdown.ts` configures markdown-it with its plugins (katex, anchor, attrs, container, footnote, github-alerts, task-lists, abbr) plus custom rules for includes, admonitions, draw.io image syntax and hex colour chips.
2. **Frontmatter** - `frontmatter.ts` parses YAML frontmatter with case-insensitive keys. Only the source write-back (`source-writeback.ts`, see [frontmatter-and-source.md](frontmatter-and-source.md)) edits the source file: unless `--no-bump`, it stamps revision dates, and on `--release` it cuts the release. `--no-bump` exists mainly so CI does not mutate sources.
3. **Shared heavy preprocessing** (`renderDiagramsAndImages`) - runs once, also when both PDF and HTML are requested: Mermaid (`mermaid.ts`, headless Chromium), Graphviz (`graphviz.ts`, the WASM build `@hpcc-js/wasm-graphviz`: no browser, network or external binary), infographics (`infographic.ts`, through AntV Infographic's own SSR entry point, see [infographics.md](infographics.md)) and image inlining (`images.ts`, converting and compressing rasters via `sharp`). draw.io is rendered per mode instead, because PDF wants PNG and HTML wants dual-theme SVG (`drawio.ts`).
4. **Two finishing pipelines**, both ending in TOC injection and rebuild (`html.ts`):
   - `buildHtmlPipeline` for PDF: full cover page, page CSS with running header and footer, fallback fonts, then WeasyPrint.
   - `buildHtmlExportPipeline` for standalone HTML: a lighter banner instead of a cover, dark-mode CSS, and `class="html-export"` on the body so layout CSS can scope to it.
5. **WeasyPrint export** (`weasyprint.ts`) - the processed HTML is served from memory by an ephemeral localhost HTTP server (not `file://`) rooted at the document's directory, so relative asset references resolve. WeasyPrint is `execFile`d against `http://127.0.0.1:<port>/<token>/...`. Nothing is written next to the user's document, except by `--mode debug`, which writes an inspectable copy on purpose. The server's security rules are in [`CODING_STANDARDS.md`](../../CODING_STANDARDS.md).

## Ordering that must be kept

In `executeExport`:

- **Overlap.** The cover page and fallback-font fetches start as promises before the heavy diagram work, so they overlap with Mermaid rendering.
- **One shared render.** The shared preprocessing exists so `--mode pdf,html` does the Mermaid and image work once.

In `main()`:

- **Style overrides before the CSS builders.** `applyStyleOverrides(style)` runs right after `setActiveTheme` (see [themes.md](themes.md) § Themes).
- **No `await` before the source document is read, on the export path.** See Standalone commands below.

## Standalone commands (`commands.ts`)

`--setup`, `--check-setup` and `--clear-cache` read no document. `standaloneCommand` returns the command to run, or null, with its side effects injected, so precedence and the quiet stdout of `--check-setup --json` are tested without installing anything (`src/tests/commands.test.ts`).

It returns a thunk and does not run it, because `main()` must not `await` before it reads the source document: the mid-export-edit tests in `main.test.ts` write the file right after calling `main()` and depend on that read having already happened.

## Batch input (`batch.ts`)

Several inputs, or a folder, make `parseArgs` return a `batch` in place of an `inputFile`, and `main()` hands it to `runBatch`.

- **A process per document.** An export keeps state in module variables: the active theme and its style overrides, the warning count `--strict` judges, the CSS import map. Two exports overlapping in one process would take each other's theme. So `runBatch` spawns `dist/index.js` once per document, with the run's own flags (`flagsOnly` in `cli.ts` rebuilds them from the tokens) and `-i <document>`. A new flag needs nothing here, unless it means something for a single document only; then it joins the list given to `assertBatchable`.
- **Bounded, with one render budget.** The pool is `CONFIG.concurrency` wide, and each run gets its share of that number as `EXPORT_PDF_CONCURRENCY`, so the documented ceiling holds for the whole batch.
- **Result lines are read back.** `resultsOf` and `outputsOf` parse the `✔ name — size` line an export prints. Change its shape and `src/tests/batch.test.ts` fails on the collision check.
- **Exit code**: `worstExitCode`. Exit 6 ranks below every other failure, because that document was written.

## Export plan (`plan.ts`)

The decision half of `main()`, with no I/O: theme-name precedence (`--theme`, then `Theme`, then `EXPORT_THEME`, then default), stylesheet choice and its summary label, mode resolution, DPI and the output paths.

- `resolveExportPlan` throws `ExitError` for usage errors and resolves both output paths up front, so a bad path fails before the diagram work.
- The overwrite guard in `outputPathFor` stops an export writing over the user's own source document (reachable with an `.html` input in html mode and no revision). It is a data-loss guard, tested in `src/tests/plan.test.ts`.
- An output pattern (`output-pattern.ts`) replaces the default name, never the folder. Its values come from the document, so `nameSafe` cleans every value and then the whole name: a `Title` may not leave the folder or name a Windows device. `_redline` is added after it, and an audience the pattern does not mention is added to it, so two exports for two audiences cannot land on one file.

## Export execution (`executeExport` in `index.ts`)

The doing half. `main()` parses, resolves and validates, then hands a resolved `ExportPlan` to `executeExport`, which renders once and writes each requested output. Its rules:

- The shared render happens once, also when both modes are requested.
- The source stamp is earned by the **first** output that lands, so a WeasyPrint failure in `--mode pdf,html` cannot leave the exported HTML and its source disagreeing about the document's date.
- The revision bump waits for **every** output, so both artifacts carry the same pre-bump revision.
- `--strict` is judged after the output is written, never instead of it.

## Redline (`redline.ts`, `redline-source.ts`, `redline-run.ts`)

`--diff <ref|file>` renders the document with its changes drawn on it. The comparison is done on **Markdown, before the pipeline**: `buildRedline` returns the document's own source with its body replaced by a marked-up body, and `executeExport` renders that text (`renderSource`) like any other document. Every renderer downstream still runs once, on one document.

- **Deleted content must stay inert.** Because the output is Markdown, a deleted heading would still be a heading, a deleted `[!include]` would still be expanded, a deleted image would still be read and a deleted Mermaid block would still launch a browser. `redline.ts` rewrites everything deleted into text that only shows what was there: every atom but a code span or emphasis is escaped, and a deleted block that cannot hold marks becomes a plain code block. The fence is not trusted to protect that block: a directive line inside deleted code gets a zero-width word joiner after its first bracket (`inertCodeBlock`), so no raw pass matches it whatever that pass takes for a fence. Until 1.8.1 the include and approvals passes skipped a fence only when it was indented three columns or less; they now ask the block parser (`outsideFences` in `markdown.ts`), and the joiner stays as the second lock. The first version of this shipped with holes that an independent review found by rendering, not by reading, so a change here needs a test that renders the result through the pipeline and checks the HTML (`src/tests/redline.test.ts`), not one that inspects the Markdown.
- **Bounded.** The exact LCS runs up to a cell cap, then anchors on blocks unique to both sides; block pairing looks a fixed window ahead. A fully rewritten 5,000-paragraph document takes under a second; nesting deeper than markdown-it's own limit falls back to removed plus added.
- **Git reads the document's repository, whatever the environment says.** `GIT_DIR` and its relatives are dropped from git's environment.
- **The source is opened read-only.** `main()` passes `writes: false` to `openSourceDocument` whenever `--diff` is set, and `--release` is a usage error with it.
- **The output has its own name.** `redlineOutputPath` adds `_redline` to both planned paths, unless `--output` names the file.
- **Git gets an argument array.** `readOldRevision` refuses a value starting with `-` or containing `:` before git runs, verifies the ref to a commit id, and joins the path to that id.
- **Frontmatter is not compared** and the old revision's frontmatter is discarded.

## Workbook includes (`workbook.ts`)

`[!include](bom.xlsx)` unpacks with `fflate`, reads the XML with `sax`, applies number formats with `numfmt`, and hands rows of text to `tableFromRecords` (`data-includes.ts`), the one place data becomes markup.

- **A workbook is untrusted, so memory is bounded before it is spent** (`LIMITS`). The size of a part is judged from the zip directory before it is unpacked. An entry that lies about its size is cut off at the size it claims, because `fflate` inflates into a buffer of that length and never grows it; an upgrade of `fflate` has to keep that, and the "lies about its size" test in `src/tests/xlsx-include.test.ts` is what notices.
- **Text is counted as shown, not as stored**: one long shared string can be used by every cell of a sheet.
- **Why no spreadsheet library**: includes resolve synchronously under CommonJS on Node 20, and the readers that were compared (December 2026) are asynchronous or ESM-only and take no size limits.
- Every refusal is a `WorkbookError`, which `includeAsWorkbook` turns into a WARNING. Any other exception is a bug and is not caught.
## Review marks (`review-marks.ts`, `review-syntax.ts`)

- **Two steps.** `lowerReviewMarks` runs on each raw body before its includes are resolved and replaces every CriticMarkup mark with a placeholder; `registerReviewMarks` turns placeholders into elements during the render. The raw passes in between (includes, image re-basing, variables, the glossary, the TOC cleanup) and markdown-it's split of a table row would otherwise act on a comment or on deleted text. Both travel hex-encoded inside their placeholder. A new raw pass goes after the lowering.
- **Code is decided by the block parser** (`lowerMarks` in `markdown.ts`), not by a fence regex. A delimiter that marks nothing becomes a literal placeholder, because markdown-it-attrs would take `{++ x ++}` for attributes and drop the text.
- **Notes leave headings, captions and figure paragraphs** in a core rule right after inline parsing, before the anchors, the TOC, the caption index and the PDF outline read them back as text.
- **Whole blocks** go through the redline's own code (`markBlocks`), so deleted blocks are inert by one implementation. `redline.ts` treats a mark as one atom (`REVIEW_MARK_SOURCE`).
- **`--inspect` resolves includes to count**, with progress lines off: stdout is the JSON.
- **No width of its own on `.review-comment`.** Horizontal padding or borders there make WeasyPrint start about half of all long notes on a new line; the bar belongs to the label.

## Audience blocks (`audience.ts`)

`::: only` and `::: except` are resolved on the **Markdown text, before the includes**, so a block the audience may not see reads no file, takes no heading number and is not in the HTML. `convertMarkdownToHtml` filters the document, and `resolveIncludes` filters each Markdown file it splices in; `buildRedline` filters both sides before it compares them. A new pass that puts document text in the output (an attachment, a second format) has to run its text through `audienceFilter` as well.

- **When in doubt, hidden, with a warning.** An unclosed block runs to the end of what it stands in, an invalid marker hides its block, and only a marker with the same number of colons closes one. markdown-it-container closes at the first `:::` that is long enough, which would leave the rest of an internal block in the output.
- **The markers are found by a parse, not a line scan.** The marker parser carries every block plugin and no container, and makes each `:::` line a token, so list items, quotes, admonition bodies and fences are the parser's answer. The first version scanned lines for the closer and missed a container opened on a bullet line (`- :::: note`), whose closer then ended the block around it.
- **The markers of a block that stays go too.** An included file is spliced in later, and a `:::` in it must not close a block of the document around it.
- **A comment separates what would otherwise run together**, and is removed after the render. A blank line there would make a tight list loose.
- **An excerpt is cut after the filter**, with the line numbers of the unfiltered file, so `#L5-L9` from inside an `only` block does not lose the marker above it.
- The rendering parser registers the rule as well, for a marker that only appears when a variable is filled in. Such a marker is late for everything that reads the text before the render, so `convertMarkdownToHtml` filters once more after the variables and warns, and `Attach Source` does not attach: the file as written has no marker to cut at.
- **A line can still end in `\r`.** Inside raw HTML the marker pattern reads the lines of a CRLF file as they stand; a pattern that ends in `(.*)$` never matches there, and the block was exported to everyone.
- **A warning is made from the filtered text too.** The warning for a region a file does not have lists the regions it has; made from the unfiltered file, it named the regions of hidden blocks.

## Lint (`lint.ts`)

`--lint` stops after the Markdown render and before any diagram, image or output work, like `--inspect`. `lintRenderedHtml` reads the rendered HTML, so it sees what an export would see (includes resolved, captions applied). Each finding is a `WARNING: lint(<rule>): ...`, which is what makes `--strict` exit 6.

**Lines (`source-lines.ts`).** A finding's line is the line in the linted file, for `--lint --json` and the extension's Problems panel. The render is not line-for-line with the file, so `convertMarkdownToHtml(..., { sourceLines: true })` follows the body through the frontmatter cut, the includes and every later rewrite, and marks headings, images, tables and links with a `data-platen-line` attribute that lint reads back. A new step between the frontmatter split and `md.render` needs nothing of its own: `follow` matches lines by text. Two things do: include resolution runs one directive line at a time when lines are tracked, so it must stay a per-line affair; and a new lint rule has a line only when it reports at a marked tag. An export never asks, and its HTML carries no marker. With `--json`, stdout is the one document and the log is quiet. `follow` matches the lines of two texts by what they say and never by how many there are: a block review mark adds as many lines as the frontmatter cut took away often enough. A line a step only wrapped (`<ins>para</ins>`) is still that line. A plugin that moves a block (an image in `::: steps`) hands its `map` on to the token it makes, or the finding lands on the block before it.

## Watch loop (`watch.ts`)

`startWatch(inputFile, deps)` takes the export, the directory watcher and the file read as injected dependencies and returns a handle, so its rules are tested without a disk or a WeasyPrint run (`src/tests/watch.test.ts`; that `main()` returns what it wrote is in `src/tests/main.test.ts`):

- **Self-write guard.** The export stamps the document it watches, so `main()` returns exactly what it wrote, and a change matching that byte for byte is ours and never a reason to re-run. A timing-based guard would drop the edit made during an export.
- **Debounce** collapses an editor's multi-step save.
- **Queue.** A change during an export runs once after it, never concurrently and never dropped.
- **A failed run never ends the watch.**
- **It watches the directory, not the file.** `writeFileAtomic` and most editors replace a file by renaming a new one over it, which silently detaches an inode-bound watcher.

`index.ts` keeps only what cannot be tested: the real export, the signal handlers, and blocking the process.

## Attached source (`pdf-attachments.ts`)

`Attach Source: true` embeds the source document in the PDF.

- **`sourceAttachment` is the one place that chooses the bytes.** Anything that must change what a reader gets (a filter on the source, say) goes there or in the text handed to it.
- **WeasyPrint gets a URL, never a path.** `--attachment <path>` opens the file straight from the disk, past `--allowed-protocols`; `file://` is refused by it. The bytes are served from memory by the token-gated server (`ServeOptions.attachments`).
- **WeasyPrint refuses no variant.** It drops the attachment for PDF/A-1, keeps an entry with no contents for PDF/A-2, and embeds it in a PDF that then breaks its own label for the rest. `attachmentRefusal` decides instead, from a list of what is allowed.
- **A failed load is exit code 0.** `failedAttachments` turns WeasyPrint's `ERROR:` line into a WARNING.
- **A filtered source gets its typed table of contents written anew** (`sourceForAudience`, `retypeToc`), from `tocHeadings` of this export's page. An editor keeps such a list up to date with every heading of the file, the ones in hidden blocks included; the pages never show it, because the export builds its own.

## Fillable PDF (`pdf-forms.ts`)

`PDF Forms: true` swaps `replaceTaskListInputs` for `applyPdfForms`, for the PDF only, and passes `--pdf-forms`.

- **`--pdf-forms` makes a field of every control in the page**, under the document's own `name`, and of a submit button in a `<form action>` a live submit action. So `applyPdfForms` renames every control it did not make itself. CSS cannot do this: WeasyPrint decides by `appearance`, and a document's own `<style>` can set that back.
- **A control is also what the PDF renderer makes into one.** Its HTML parser rewrites `<isindex action>` as a `<form>` with an `<input>`, after `disarmControls` has run, so that tag is renamed too. A tag added to that list is checked against the parser, not against the HTML standard.
- **Whether a form is possible is decided before the HTML is finished** (`executeExport`), because without one the document needs the static checkboxes.
- **WeasyPrint refuses no variant.** `pdfFormsRefusal` does: it always sets `NeedAppearances`, which PDF/A forbids.
- **The checkbox needs its small padding.** Poppler and the browsers draw the tick themselves, sized to the field; in a smaller field poppler draws none at all.

## PDF summary (`pdfinfo.ts`)

`countPdfPages` reads the page-tree root's `/Count`, falls back to counting `/Type /Page` dictionaries, and returns **null** when neither is found. `summarizePdf` then omits the page count; it never prints a guessed one.

WeasyPrint Flate-compresses its object streams, so none of those markers exist as plain bytes in its output. The scan therefore inflates every deflate stream first (bounded, best-effort, non-deflate streams skipped) and covers the whole file. Tests: `src/tests/pdfinfo.test.ts`.

## Config (`config.ts`)

Tool-level `CONFIG` only: DPI, timeout, JPEG quality, render concurrency, and the MIME, raster and alert-colour tables. `applyEnvOverrides` reads `EXPORT_PDF_DPI`, `EXPORT_PDF_TIMEOUT_MS`, `EXPORT_PDF_IMAGE_QUALITY` and `EXPORT_PDF_CONCURRENCY`. Brand data lives in themes, never here.

## Errors and exit codes

Throw `ExitError(message, code)` from `errors.ts` for a controlled exit; `main().catch` is the one place that maps it to the process exit code. The codes, as `--help` (`cli.ts`) documents them:

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Unexpected error |
| 2 | CLI usage error |
| 3 | Input file or required asset not found |
| 4 | WeasyPrint or Chromium not found or failed |
| 5 | Network or fetch error |
| 6 | Warnings were raised and `--strict` was given |

The extension maps the same codes in `EXIT_MESSAGES` (`vscode-extension/src/core.ts`). `vscode-extension/src/tests/core.test.ts` parses the codes out of the `--help` text and fails when `EXIT_MESSAGES` drifts from it, so a new code is added in both places.

Pipeline progress goes through `log()` / `logResult()` from `logger.ts`. `--quiet` silences `log()` except for WARNING lines; `logResult()`, the final result line, always prints. ESLint does not flag a bare `console.log` (`no-console` is off), so this one is on the author.
