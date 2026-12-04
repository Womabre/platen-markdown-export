# Infographics

AntV Infographic rendering. Modules: `infographic.ts`, `infographic-worker.ts`, `infographic-svg.ts`, `infographic-icons.ts`, `infographic-fonts.ts`. Reached from [`CLAUDE.md`](../../CLAUDE.md). Domain terms are in [`GLOSSARY.md`](../../GLOSSARY.md).

## The library runs in a worker thread

Its SSR DOM shim assigns `window`, `document` and forty-odd DOM constructors onto `globalThis` and never removes them. In the main process every other library would believe it runs in a browser for the rest of the export, and for a whole `--watch` session.

`src/tests/infographic.test.ts` asserts the main thread stays clean.

## Its raw SVG does not survive WeasyPrint

All text is HTML inside `<foreignObject>`, which WeasyPrint does not draw. `infographic-svg.ts` rebuilds each as native `<text>`: pure string work, with the measurer injected (`src/tests/infographic-svg.test.ts`).

## Every request the library makes is proxied to the main thread

The worker replaces `globalThis.fetch` **before** importing the library, which captures it at import time. `decideIconRequest` then decides each request under `--infographic-icons` (`iconify` default, `weavefox`, `none`).

- **That setting is machine-level only**: the flag, `EXPORT_INFOGRAPHIC_ICONS`, or the machine-scoped VS Code setting. It must never become a frontmatter key. A received document must not be able to opt the machine into sending its text to Ant Group's servers. No test enforces this; it is held by review. `decideIconRequest` itself is tested in `src/tests/infographic-icons.test.ts`.
- Iconify icons are cached in memory only. Their URLs are not versioned, so the disk-cache rule for unpinned remote assets applies.

## A theme font the library names is bundled, not fetched

`infographic-fonts.ts` and `assets/fonts/` carry the `hand-drawn` theme's `851tegakizatsu`, which would otherwise come from Ant Group's CDN.

- Its `@font-face` goes **inside the SVG**. A browser renders an `<img>` SVG as its own document, so the page's CSS never reaches it. WeasyPrint accepts either.
- The family is **quoted** in every `font-family`. A CSS identifier may not start with a digit, and unquoted `851tegakizatsu` invalidates the whole declaration; Chrome then falls back to its default serif.
- Wrapping is measured with that font's own measury metrics.
- Tests: `src/tests/infographic-fonts.test.ts`.

## Text is set in the document theme's body font

`infographic-theme-font.ts` picks it and `font-metrics.ts` reads its file; both are pure, with the I/O (`themeFontIo` in `infographic.ts`: the guarded fetcher, `fc-match` through `execFile`, the log) passed in.

- **Precedence**: a bundled font the infographic theme names (`hand-drawn`) wins, then the body font, then Arial. The worker decides per diagram, from the raw SVG.
- **The family is found the way WeasyPrint finds it**: each family of `theme.fontBody` in order, as an `@font-face` the theme declares (the export's stylesheet and its remote `@import`s, the style's `fontImport`, the manifest's `fonts`), else as an installed font. A CSS generic family ends the search; `-apple-system` and `BlinkMacSystemFont` are not generic (WeasyPrint skips them and goes on). fontconfig always answers with some font, so `parseFcMatch` accepts its file only when the requested family is among the names it reports. The local stylesheet is re-read for this with `readLocalStylesheet(…, { quiet: true })`, lazily and inside the never-throws resolution, so its notes and warnings are not logged or counted twice.
- **Which face**: CSS font matching for 400 and 700 over upright faces whose `unicode-range` covers U+0061 (a Google Fonts stylesheet splits each weight into script subsets; a Cyrillic subset sets no Latin label). A face whose file has no glyph for `a` is passed over.
- **Variable fonts**: a face whose rule is a weight range, or whose file has an `fvar` table, measures at its default instance. Bold from such a face, or a bold lookup that returns the regular face again, is dropped: bold is then synthesised and measured as regular × 1.08. fontconfig reports a named instance as `index = instance << 16 | face`; the face is `index & 0xffff`, and a bold answer that is an instance is refused.
- **Hostile font files**: `font-metrics.ts` bounds every decompression (a WOFF table to its declared original length, a WOFF2 stream to the sum of its tables' lengths, 64 MB in all: `MAX_UNPACKED_FONT_BYTES`) and checks every `cmap` offset when the font is parsed, so a bad font throws during resolution (and Arial is used) instead of mid-layout. The worker still falls back to Arial if laying out in the body font throws.
- **Wrapping uses the font's own file**: advance widths from `hmtx` and `cmap`, the baseline from `hhea`'s ascender and descender, and a real bold face when there is one of 600 or heavier. Without one, bold is measured as regular × 1.08, as for Arial. A regular font file is required: without one the text stays in Arial, because wrapping in one font and drawing in another overflows.
- **A web font is embedded; an installed font is not.** A browser renders an `<img>` SVG as its own document, so a web font has to travel inside it; the bold face goes in only when the diagram sets bold text. Copying a system font into a document someone else receives would redistribute it, so an installed font is named and its file read for metrics only.
- The font is resolved only when the document has an infographic, and sent with a worker's first render message only (`WorkerSession.fontHolder`); a worker replaced after a timeout gets it with its own first render. Installed font files are read once per resolution, so a collection's regular and bold faces share one buffer.
- **Known limit**: an installed font is referenced by name, so an HTML export opened where it is not installed draws a fallback font over wrapping measured for the installed one. The PDF is unaffected.
- Tests: `src/tests/font-metrics.test.ts` (synthetic fonts from `src/tests/font-fixture.ts`, and the bundled WOFF2 against its measury metrics), `src/tests/infographic-theme-font.test.ts`, and the render tests in `src/tests/infographic.test.ts`.

## Checking rendered output

Rasterise PDFs with macOS Quartz (`sips -s format png`), not poppler. Poppler's `pdftoppm` fails to draw WeasyPrint 70's SVG gradients, so every bar of a column chart vanishes, while Preview and Quartz render them correctly.
