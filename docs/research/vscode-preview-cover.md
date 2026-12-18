# Showing the cover page in the VS Code live preview

Research note, 2026-12-04. Read-only investigation; no code was changed. Question: how could the VS Code extension show a document's cover page in its live Markdown preview?

Citation conventions: repo claims cite `file:line` at commit `780dfe5`. VS Code claims cite the built-in `markdown-language-features` extension at tag `1.149.0` (commit `fd90a6de`, the latest release on 2026-12-04, per `gh api repos/microsoft/vscode/releases/latest`). `VSC/` below abbreviates `https://github.com/microsoft/vscode/blob/fd90a6deb021003d28f232fd2199a70348aa3d28/extensions/markdown-language-features/`. Claims marked **(measured)** come from runs on this Mac on 2026-12-04, with scratch files outside the repo. Claims marked **(unverified)** are inferences I could not check.

## Summary

The preview leaves the cover out on purpose today, but nothing technical blocks adding it. The built-in preview already gives us four things a cover needs: a frontmatter token to replace, a render-time hook that knows the document's path, a CSP that allows `data:` images and inline styles, and morphdom updates that leave unchanged nodes alone. Two things in the cover CSS need preview-specific handling. Four themes paint their photo on `@page cover`, which a browser ignores, so those covers render white on white. Every cover is also a fixed 210 x 297 mm box that widens a narrow pane.

**Recommendation:** option 1 below. A new CLI command builds the cover, the extension caches it per frontmatter hash, and the existing markdown-it plugin renders it in place of the frontmatter token.

## 1. How the cover is built today

### PDF: the cover page

- The cover is built only when the run includes PDF (`if (hasPdf)`, `src/index.ts:816`) and `Cover Page` is not false (`src/index.ts:820-821`). `buildCoverPage` starts in parallel with the Markdown render (`src/index.ts:824-831`).
- `buildCoverPage` (`src/cover.ts:195-344`) returns nothing without a `Style` (`src/cover.ts:216`). It loads four assets in parallel, each degrading to null with a warning (`src/cover.ts:233-295`): the cover photo, the white and dark brand logos, and the document's `Cover Logo`. It fills the theme's `html/cover-page.html` template through `loadHtmlTemplate` (`src/cover.ts:324-341`) and returns `{ css, html }` (`src/cover.ts:343`).
- Every image ends up as a `data:` URL. The photo is resized (never cropped) to at most `COVER_MAX_PX = 2400` px and re-encoded as JPEG q90 (`src/cover.ts:87`, `src/cover.ts:97-111`). The logos go through `fetchAsBase64` (`src/cover.ts:254`, `src/cover.ts:287`).
- Relative asset paths resolve against the document's folder first, then the process's cwd (`src/cover.ts:171-181`). Every local file the cover reads is recorded in a `deps` set for `--watch` (`src/cover.ts:157-169`).
- `loadHtmlTemplate` keeps only the template's `<body>` content and strips its `<script>` and `<template>` elements (`src/html.ts:11-40`). This works because every template doubles as a standalone browser preview with sample data (`themes/modern/html/cover-page.html:15-17`). The cover markup was written to render in a browser as well as in WeasyPrint.
- `buildCoverCss` (`src/cover.ts:348-441`) fills the theme's `cover.css`. It exposes the photo, overlay and focal point as `--cover-photo`, `--cover-overlay` and `--cover-photo-pos-x` (`src/cover.ts:381`). It substitutes `{{PAGE_BG}}` (`src/cover.ts:439`) and appends `.cover-page { … }` plus `body { margin: 0 }` (`src/cover.ts:440`).
- The pipeline places the cover HTML right after `<body>` (`src/index.ts:216-225`). Its CSS goes into `<head>` next to the page CSS (`src/index.ts:253-268`).

### HTML export: the banner, not the cover

The HTML export never uses the cover template. `buildHtmlExportPipeline` builds a separate **banner** with `buildHtmlBanner` (`src/index.ts:287-326`, `src/cover.ts:525-649`). The banner is screen-designed: a fluid `.html-banner` with `min-height: 480px` (`src/cover.ts:445-523`) and a hero centre-cropped to 1920 x 600 JPEG q85 (`src/cover.ts:115-146`). It shows the title, Document Info, revisions and logos, but none of a theme's cover layout.

Observation (verified in code, intent unverified): the HTML pipeline builds the banner whatever `Cover Page` says (`src/index.ts:321-326`). Only the PDF path checks `fm.coverPage`.

### What makes the cover CSS paged-media CSS

- Every theme's `cover.css` has `@page` rules: two in most themes, one in `platen` **(measured)**, `grep -c '@page' themes/*/css/cover.css`. Modern's `@page cover` sets `margin: 0`, blanks the margin boxes, and carries `{{PAGE_BG}}` (`themes/modern/css/cover.css:1-9`).
- `.cover-page` is a fixed sheet: `page: cover`, `width: var(--page-width, 210mm)`, `height: var(--page-height, 297mm)`, `page-break-after: always` (`themes/modern/css/cover.css:11-24`). Every theme uses `--page-width` / `--page-height` (3-4 hits each, **measured**).
- Four themes, `gaia`, `jasonm23`, `modern` and `uncover`, are **full-bleed**: their `cover.css` holds `{{PAGE_BG}}` **(measured)**. They paint the photo and gradient on the `@page cover` box. Elsewhere it is copied onto the element only when the theme sets an opaque background (`src/cover.ts:383-410`, `src/cover.ts:426-428`).
- The box-layout themes paint the photo on an element through `var(--cover-photo)` (e.g. `themes/default/css/cover.css:240`, `themes/github/css/cover.css:29-30`). A browser draws those.

## 2. Why the preview omits the cover now

It was a deliberate scope decision, recorded in five places:

- `src/preview-kit.ts:22-25`: "What a preview cannot show is not attempted: pages, the cover, running headers, and anything the export draws rather than styles". It ends with "Layer 1 is the look of the text."
- `buildPreviewCss` builds "the export's CSS … minus what a preview has no use for (cover banner, diagram and dark-mode CSS)" (`src/preview-kit.ts:122-131`).
- `README.md:292-295` lists "the cover and revision table" as export-only.
- The 1.0.1 changelog entry that introduced the preview: "A preview shows the text, not the pages: the cover, running headers, page numbers and rendered diagrams remain export-only" (`CHANGELOG.md:548-549`).
- The `preview.enabled` setting description says the same (`vscode-extension/package.json:237`).

The git history cannot show earlier attempts. It has 53 commits and the first is a squashed "Initial commit of Platen Markdown Export" (`git log --oneline | tail -1` → `051e2f4`). The CHANGELOG mentions no attempt beyond the 1.0.1 decision (`grep -n -i preview CHANGELOG.md`). The repo has no ADR or ISA on the subject.

The "Layer 1" wording implies the cover was deferred to a later layer, not ruled out (my reading, not stated anywhere).

## 3. How the preview pipeline works today (the constraints any option inherits)

### This repo

- `preview-plugin.ts` has **zero imports**, because the same compiled file runs under Node, in the extension host and in MPE's QuickJS sandbox (`src/preview-plugin.ts:9-20`, `docs/architecture/preview-kit.md:47-55`). It reads only top-level frontmatter scalars (`src/preview-plugin.ts:95-125`). A cover needs nested keys (`Document Info`, `Revisions`, `Cover Logo`), YAML parsing, `sharp` and file/network fetches, so it cannot be built inside that module.
- `preview.ts` exists so that the extension never carries "a second implementation … that could quietly disagree with the export" (`vscode-extension/src/preview.ts:13-16`). It has no `vscode` import, so `node --test` can load it (`vscode-extension/src/preview.ts:18`).
- The plugin brackets the token stream with open and close tokens in a core rule. It resolves the stylesheet **at render time**, because VS Code caches tokens per document (`vscode-extension/src/preview.ts:126-174`).
- The extension registers it through `extendMarkdownIt` (`vscode-extension/src/extension.ts:187-192`). The kit lives in `globalStorage` (`vscode-extension/src/extension.ts:229-232`) and is built by spawning the CLI with `--preview-kit` (`vscode-extension/src/extension.ts:289-296`). The extension never imports CLI modules; it drives the CLI as a process.
- After a rebuild the extension calls `markdown.preview.refresh` (`vscode-extension/src/extension.ts:234-241`).
- `scopeForPreview` drops every `@page` rule, rewrites `html`/`body`/`:root` to the wrapper, and prefixes every other selector with `#pme-preview` (`src/preview-css.ts:36-39`, `src/preview-css.ts:127-143`, `src/preview-css.ts:184`).
- Wide content must never widen the pane (`docs/architecture/preview-kit.md:30-37`).
- The extension does not run in untrusted workspaces (`vscode-extension/package.json:25-29`).
- Only `markdown.markdownItPlugins` is contributed: no `previewStyles`, no `previewScripts`, no webview (`vscode-extension/package.json:36`; the full `contributes` block was checked).

### VS Code's built-in preview (1.149.0)

- **Plugin order.** Contributed plugins run first. Then the built-in frontmatter extension, then VS Code's own image/link renderers, and last the source-map rule that adds `data-line` and `class="code-line"` to every token with a `map` (VSC/src/markdownEngine.ts#L140-L156, VSC/src/markdownEngine.ts#L20-L30). A core rule our plugin pushes therefore runs **before** the source-map rule, so a token we insert with a `map` gets scroll-sync attributes for free.
- **Frontmatter is a token.** Since 1.121.0 a built-in block rule emits a `front_matter` token with `map: [0, closingLine + 1]` and `meta.content` holding the raw YAML (VSC/src/extensions/yamlPreamble/yamlPreamble.ts#L30-L38, #L80-L86). By default it renders as a table, per the `markdown.preview.frontMatter` setting (`hide` / `codeBlock` / `table`, default `table`; #L112-L122). **(measured)** `markdownEngine.ts` contains no `yamlPreamble` import at tag `1.120.0` and contains it at `1.121.0`, checked by `curl` of `https://raw.githubusercontent.com/microsoft/vscode/<tag>/extensions/markdown-language-features/src/markdownEngine.ts`.
  - The extension's floor is `^1.85.0` (`vscode-extension/package.json`, `engines`). In 1.85.0 the same `front_matter` token type came from `markdown-it-front-matter`'s block rule (https://github.com/microsoft/vscode/blob/af28b32d7e553898b2a91af498b1fb666fdebe0c/extensions/markdown-language-features/src/markdownEngine.ts#L136-L149).
  - That plugin sets `hidden = true` and a `map` (https://github.com/ParkSB/markdown-it-front-matter/blob/a7f5e178f2f8f907e89cc0881d799243a0e98809/index.js#L114-L119). markdown-it's `renderToken` returns `''` for hidden tokens (https://github.com/markdown-it/markdown-it/blob/0fe7ccb4b7f30236fb05f623be6924961d296d3d/lib/renderer.mjs#L174-L182).
  - Across the whole supported range there is therefore a `front_matter` token whose `map` covers the frontmatter lines.
- **Order caveat.** `extendMarkdownItWithFrontMatter` runs after contributed plugins and assigns `md.renderer.rules.front_matter` (VSC/src/markdownEngine.ts#L148, yamlPreamble.ts#L35). Overriding that renderer rule from our plugin would be overwritten. The cover has to be **our own token type**, inserted by our core rule.
- **Core rules do not know the document; renderer rules do.** Tokenizing runs with `currentDocument: undefined` (VSC/src/markdownEngine.ts#L186-L193). Rendering passes `env.currentDocument` (the document URI) and `env.resourceProvider` (#L204-L214).
  - Tokens are cached by URI and document version (#L47-L65). `markdown.preview.refresh` clears that cache (VSC/src/commands/refreshPreview.ts#L24-L25).
  - The repo's renderer rules currently take only `(tokens, idx)` (`vscode-extension/src/preview.ts:122`), so they would need the full `(tokens, idx, options, env, self)` signature.
- **CSP (default "Strict" level).** `default-src 'none'; img-src 'self' <webview> https: data:; … style-src 'self' <webview> 'unsafe-inline' https: data:; font-src 'self' <webview> https: data:;` with scripts restricted to a nonce (VSC/src/preview/documentRenderer.ts#L259-L279).
  - The cover's `data:` JPEGs and SVG logos, its inline `style="…"` attributes and a trailing `<style>` element are all allowed.
  - The kit's trailing `<style>` already depends on this and works (`vscode-extension/src/preview.ts:169`).
  - There is no `frame-src`/`child-src`, and in CSP3 `frame-src` defers to `child-src`, then `default-src` (https://www.w3.org/TR/CSP3/, §1.3). So an `<iframe>` showing a PDF page is blocked. (`object-src` / `<embed>` fallback: **unverified**, not read.)
- **Local resources.** `localResourceRoots` are the workspace folders, or the document's folder outside a workspace (VSC/src/util/resources.ts#L15-L36, VSC/src/preview/preview.ts#L496-L506). An extension that contributes `previewStyles` or `previewScripts` adds its install folder too (VSC/src/markdownExtensions.ts#L126-L131). The extension's `globalStorage` is **not** a root, so a cover image cached there cannot be referenced by URL from the built-in preview. It has to travel as a `data:` URL.
- **Updates.** Edits are throttled to one render per 300 ms (VSC/src/preview/preview.ts#L85, #L271-L283). Each update posts the **whole** rendered HTML as one `updateContent` message (#L463-L469). The webview parses it with `DOMParser` and reconciles with `morphdom`, skipping nodes that compare equal (VSC/../preview-src/index.ts#L379-L445). There is no DOMPurify step, so markup and `data:` URLs pass as rendered.
- **Scroll sync** reads `data-line` from `.code-line` elements (VSC/../preview-src/scroll-sync.ts#L9, #L55).
- **`markdown.validateLink`** accepts `data:image/…` (VSC/src/markdownEngine.ts#L295-L302). Not needed when the cover arrives as an HTML string from a renderer rule.
- **previewScripts** run inside the preview and "are loaded asynchronously and reloaded on every content change" (https://code.visualstudio.com/api/extension-guides/markdown-extension). They get the page nonce (VSC/src/preview/documentRenderer.ts#L247-L257), and the page fires `vscode.markdown.updateContent` after each update (VSC/../preview-src/index.ts#L444).
- **Engine.** VS Code 1.149.0 ships Electron 43.8.13 with Chromium 150.0.7871.250 (https://github.com/microsoft/vscode/blob/fd90a6deb021003d28f232fd2199a70348aa3d28/cgmanifest.json).

## 4. Experiments (measured, 2026-12-04)

All runs used the built `dist/` CLI against a scratch document outside the repo (frontmatter: `Title`, `Document Info`, `Theme`, `Style`, `Mode: pdf`; one paragraph of body). Renders used the repo's Playwright Chromium 159.0.8154.6, not VS Code's Chromium 150.

| What | Result |
|---|---|
| PDF export, cover plus one page, `modern`/`Cherry` | 4.40 s, 3.67 s, 4.00 s wall |
| HTML export, same document | 0.25 s wall |
| Cover photo `data:` URL (PDF cover, 2400 px cap) | 555 KB JPEG, background declaration 758,532 chars |
| Banner photo `data:` URL (HTML export, 1920 x 600) | 152,923 chars |
| A kit stylesheet already sent with every render (`css/modern/_base.css`) | 28,122 bytes |
| PDF-pipeline HTML (`--mode debug`) for `modern`, opened in Chromium | `.cover-page` is 794 x 1123 px; computed `background-image: none`; **the screenshot is entirely white** (white text on white) |
| Same file plus `.cover-page { <the @page cover background declaration> }` | Photo, gradient, title, info, address, slogan and logo all render correctly |
| `default`, `github`, `platen` covers in Chromium (box layouts) | Render correctly, but the document scrolls to 1202 / 1072 px in a 900 px viewport: decorations overflow the 210 mm box |
| `modern` at a 500 px viewport, cover wrapped in `container-type: inline-size; overflow: hidden` with `.cover-page { zoom: calc(100cqw / 210mm) }` | Cover scales to 500 x 707 px (`zoom: 0.62996`), document width stays 500 px |

Taken together, the cover HTML and CSS are browser-renderable once two preview transforms are applied. First, copy `PAGE_BG` onto `.cover-page`, which `buildCoverCss` already does for themes with an opaque background (`src/cover.ts:410`, `src/cover.ts:426-427`). Second, clip and scale the sheet to the pane width.

The `calc(<length> / <length>)` form is CSS typed arithmetic. I verified it only in Chromium 159; **whether Chromium 150 (VS Code 1.149) supports it is unverified**. A `previewScripts` fallback that sets `zoom` from `clientWidth` on load, resize and `vscode.markdown.updateContent` avoids the question.

## 5. Options

### Option 1 - render the cover inside the built-in preview (markdown-it plugin)

**Shape.**

1. **A new CLI command** builds the preview cover. Example: `--preview-cover <document>`, reading the editor's unsaved text on stdin and printing JSON `{ html, css, deps }` to stdout.
   - It reuses `extractFrontmatter(file, source, defaults)` (`src/frontmatter.ts:413-417`, which already takes the source as a string), `discoveredFrontmatterDefaults` (`src/index.ts:629`), theme selection, `applyStyleOverrides`, `validateDocumentColors` and `buildCoverPage` unchanged.
   - It adds two preview parameters to `buildCoverPage`/`buildCoverCss`. One caps the photo for screen (`COVER_MAX_PX` is 2400 for print, `src/cover.ts:87`). The other forces the element-level background copy that full-bleed themes need (`src/cover.ts:410`).
   - The CSS is passed through `scopeForPreview`, which drops `@page` and scopes the rest under `#pme-preview` (`src/preview-css.ts:149-153`).
   - stdin keeps unsaved edits live and writes nothing next to the document, as the rule in `CLAUDE.md:51` requires.
2. **Static per-theme cover CSS** could instead go into the kit (`planPreviewKit`, `src/preview-kit.ts:178-247`). Then only the per-document `.cover-page { --cover-photo: … }` line and the HTML come from the per-document call. Optional split: it saves recomputing the CSS but adds a second kit file per theme.
3. **The extension** keeps a per-document cache keyed by a hash of the frontmatter block, the forced theme and `EXPORT_THEME`. It runs the CLI asynchronously when the key changes, debounced and with at most one run in flight, the same collapse pattern as `refreshPreviewKit` (`vscode-extension/src/extension.ts:253-269`). When a run lands it calls `markdown.preview.refresh`. A file watcher on the returned `deps` refreshes when the hero photo or logo is edited, the case `--watch` already serves (`src/cover.ts:157-169`).
4. **The plugin.**
   - The core rule inserts a `platen_markdown_export_preview_cover` token right after our open token, carrying the `front_matter` token's `map` and the hash as `meta`. VS Code's source-map rule then gives it `data-line="0"` and `class="code-line"`, so scroll sync maps the cover to the frontmatter.
   - The renderer rule reads `env.currentDocument`, looks the hash up in the cache, and emits a `<div class="pme-cover" …attrs>` box with the cover HTML. While the cache is cold or the build failed it emits nothing, or a slim placeholder.
   - The rule (and with it the token) stays out when `Cover Page: false`, when there is no `Style`, or when the setting is off.
   - Rendering at render time mirrors how the stylesheet is already resolved (`vscode-extension/src/preview.ts:131-133`).
5. **The page.** `.pme-cover { container-type: inline-size; overflow: hidden }` plus a scale rule, or a ~20-line `previewScripts` file if Chromium 150 lacks typed arithmetic. Contributing a script adds the extension root to `localResourceRoots`, which is harmless.

**Feasibility:** high. Every hook used exists from 1.85 to 1.149 (section 3). Section 4 showed the cover renders in Chromium once the two transforms are applied.

**Reuses:** all of `cover.ts`, the theme templates and `cover.css`, `extractFrontmatter`, project defaults, `scopeForPreview`, the kit plumbing, `captureCli`, and the existing refresh path. No second implementation of cover logic.

**Risks:**
- **Message size.** The cover rides in every `updateContent` message (VSC/src/preview/preview.ts#L463-L469). At the 2400 px print cap that is about 0.76 MB per render, about 27x the kit stylesheet already sent **(measured)**. morphdom will not rebuild the unchanged node, but the string is still posted and re-parsed at most every 300 ms. A screen cap (for example 1200 px, quality 80) should cut it several-fold **(unverified estimate)**. The image cannot move to a file URL because `globalStorage` is not a resource root (section 3).
- **Paged-only CSS.** `@page` margin boxes, `page: cover` and `page-break-after` are dropped or inert on screen. Full-bleed themes need the element copy. Each theme's cover must be checked at narrow and wide pane widths, and a per-theme preview test in the spirit of `src/tests/cover.test.ts` would pin it.
- **`--page-width` / `--page-height`.** These come from `buildPageMetricsCss` (`src/index.ts:264`); the fallbacks give A4. The preview command should emit them, so that `Page Size: A3` or `Orientation` covers keep their proportions.
- **Fonts.** The cover uses the theme's `--font-heading` (e.g. `themes/modern/css/cover.css:29`), which the kit's vars already provide. The PDF-only fallback fonts (`src/index.ts:833`) are not needed in a browser.
- **Remote assets and privacy.** A `Style` image or `Cover Logo` URL would be fetched when a preview opens, not only on export. The extension already refuses untrusted workspaces (`vscode-extension/package.json:25-29`). Remote images are deliberately not disk-cached (`src/cache.ts:8-13`), so the frontmatter hash is what limits refetches. Fetching runs in the extension host, which bypasses the preview's own CSP choice: an `http:` image the Strict CSP would block reaches the preview as a `data:` URL. Decide whether the preview cover fetches remote assets at all.
- **Frontmatter display.** On 1.121+ the default `table` rendering of the frontmatter would appear beside the cover. Either leave it (it is the user's setting) or mark it hidden in themed documents.
- **Process churn.** One CLI spawn per frontmatter change. The HTML export of the same document, which does more work, took 0.25 s **(measured)**, so a cover-only call should be cheaper (unverified).

**Effort (my estimate):** medium. One CLI command with its `parseArgs`/`VALUE_FLAGS`/`--help`/README entries (`CLAUDE.md:49`, `CLAUDE.md:60`). Two parameters through `buildCoverPage`/`buildCoverCss`. A cover cache and spawner in the extension, with its hashing and keying as pure functions in `core.ts` (`CLAUDE.md:56`). A token and renderer rule in `preview.ts`, which stays `vscode`-free. Scale CSS or script. Tests in both packages, with new extension test files registered in `vscode-extension/package.json` (`CLAUDE.md:22`). Version bumps and CHANGELOG entries in both. Plus a per-theme visual check.

**Fit with repo rules:** good. No transient files in the document folder. Cover logic stays in one place, the CLI, as `preview.ts:13-16` demands. Editor-free logic goes in `core.ts`. MPE gets nothing from this: its parser runs in a sandbox with no filesystem or process (`docs/architecture/preview-kit.md:53`), so the cover there stays export-only unless the parser embeds a precomputed cover, which is out of scope.

### Option 2 - an extension-owned webview preview

**2a. Replace the preview** with a webview that shows the CLI's own HTML.

- **Reuse:** the whole `--mode html` pipeline, including diagrams. Since the HTML export shows the banner (section 1), showing the PDF cover would need the PDF-path cover added to it.
- **Cost:** 0.25 s for a one-paragraph document **(measured)**. Mermaid documents also start Chromium (`docs/architecture/runtime-requirements.md:14-18`), so per-edit latency grows with the document **(unverified magnitude)**.
- **Losses:** setting `webview.html` reloads the page ("similar to reloading an iframe", https://code.visualstudio.com/api/extension-guides/webview), so live updates need our own `postMessage` diffing. We also lose scroll sync, click-to-source, VS Code's link handling, the security levels and every other extension's markdown-it plugins.
- **Rules:** the CLI reads from disk, so unsaved edits need the stdin path anyway, and every preview tick would be a full export run.
- **Effort:** high, for a second preview product. Not recommended.

**2b. A cover-only side panel** ("Preview Cover" command) beside the built-in preview.

- **Reuse:** the same CLI command as option 1.
- **Advantages:** we own the CSP and `localResourceRoots`, so the photo can be a `globalStorage` file via `asWebviewUri` instead of a `data:` URL. No scroll sync is needed. It updates only on frontmatter change.
- **Cost:** a second pane to manage, and the cover is not "in the preview". `retainContextWhenHidden` has "high memory overhead" (https://code.visualstudio.com/api/extension-guides/webview), so the panel should re-render on show.
- **Effort:** low to medium. A reasonable fallback if option 1's message size proves too heavy.

### Option 3 - render the cover with WeasyPrint and embed the result

- **Fidelity:** exact, since it is the PDF's own renderer.
- **Latency:** a PDF export with a cover took 3.7-4.4 s **(measured)**, most of it WeasyPrint, against the preview's 300 ms cadence. Usable only as an asynchronous "last rendered" image that lags edits.
- **No raster output:** WeasyPrint has produced only PDF since 53.0 ("PDF is the only output format supported", https://doc.courtbouillon.org/weasyprint/stable/changelog.html, Version 53.0 section). The installed 70.0 has no format option **(measured, `weasyprint --help`)**. A rasteriser is needed:
  - **poppler:** the repo records that `pdftoppm` "fails to draw WeasyPrint 70's SVG gradients" (`docs/architecture/infographics.md:48`). Cover overlays are gradients, so this rules it out (unverified for cover gradients specifically).
  - **`sips` / Quartz:** macOS-only (same line).
  - **Playwright Chromium:** an optional dependency (`docs/architecture/runtime-requirements.md:18`). If Chromium renders the cover anyway, screenshotting the HTML directly skips WeasyPrint, which is option 1 rendered offline.
- **Embedding the PDF itself:** blocked under the default CSP, since `<iframe>` falls back to `default-src 'none'` (section 3).
- **Reuse:** the full PDF path, plus caching keyed like option 1.
- **Effort:** medium, but it adds a platform-specific rasteriser dependency. Not recommended for a live preview. It could suit a one-shot "show exact cover" command.

## 6. Recommendation

Build option 1. A new CLI command produces a scoped, screen-sized cover (`buildCoverPage` plus two preview parameters: a screen image cap and the full-bleed element background) from the editor's unsaved text on stdin. The extension caches it per frontmatter hash and refreshes the preview when it lands. The markdown-it plugin renders it at render time as its own token carrying the frontmatter's line map, inside a clipped, scale-to-width box. This keeps one implementation of the cover, honours the preview's CSP and scroll sync, writes nothing next to the document, and handles both the full-bleed and the overflow problems shown in section 4.

Before building, prove two things with a prototype in real VS Code: the `updateContent` cost of a screen-capped cover while typing, and the `zoom` scale in Electron's Chromium 150. If the message size hurts, fall back to option 2b with a file-backed image. Reject options 2a and 3 for live preview.

## 7. Open questions

1. **Cover or banner?** The PDF shows the cover and the HTML export shows the banner (section 1). Which does the preview show for `Mode: html` only, and for `Mode: pdf,html`? (My pick: the cover whenever `pdf` is in Mode, the banner for html-only.)
2. **Remote assets.** Should the preview cover fetch them at all, or only local files, with remote ones shown as a placeholder? It bypasses the Strict CSP's `http:` block, and opening a preview would trigger network requests.
3. **Frontmatter table.** On VS Code 1.121+, should a themed document still show the built-in frontmatter table under the cover, or should the plugin hide it, overriding `markdown.preview.frontMatter`?
4. **Typed arithmetic.** Does Chromium 150 (VS Code 1.149) support `calc(100cqw / 210mm)`? If not, which `previewScripts` fallback, and does the 1.85 floor need the script anyway? (unverified)
5. **Message size.** Which screen image cap keeps `updateContent` cheap? This needs a measurement while typing in a real editor, not an estimate.
6. **Project defaults.** `selectPreview` reads only the document (`src/preview-plugin.ts:157-177`), while a CLI-built cover would also apply `platen-markdown-export.json` defaults (`src/index.ts:629`). A folder-level default `Style` would give a cover with an unthemed body. Should the theme pick move to the CLI call too?
7. **Cover Page and the banner.** Is it intentional that the HTML banner ignores `Cover Page: false` (`src/index.ts:321-326`)? The preview should follow whichever rule is intended.
8. **Watch scope.** How should cover `deps` be watched: by the extension through a `FileSystemWatcher`, or only on save of the document?
