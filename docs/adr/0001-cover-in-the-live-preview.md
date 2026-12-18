---
Status: accepted
---

# The cover in the live preview

The VS Code preview showed only the look of the text ("Layer 1"); the cover stayed export-only by choice. We now add the cover to the preview as a deliberate Layer 2, because authors want to see how the document opens, not only how its text reads. The cover is built by the CLI from the editor's unsaved text, cached by the extension per frontmatter, and rendered by our markdown-it plugin inside the built-in preview, so the cover keeps one implementation and the preview keeps scroll sync, VS Code's security levels and other extensions' plugins.

## Considered Options

- **A separate cover side panel** (an extension-owned webview next to the preview). Kept as the fallback if the cover makes the preview's update messages too heavy while typing; it can load the photo from a file instead of a `data:` URL.
- **Replacing the preview with the CLI's own HTML export.** Rejected: every keystroke becomes a full export run, and scroll sync, click-to-source and other extensions' plugins are lost.
- **Rendering the cover through WeasyPrint as an image.** Rejected for the live preview: 4 s per render and no raster output without a platform-specific rasteriser.

## Consequences

- Accepted after a prototype in real VS Code (2026-12-18): the cover adds 5-15 ms to a preview update while typing, scales to the pane's width, and renders in all 13 themes.
- The preview's documented promise changes: the README's export-only list, the `preview.enabled` description and the "Layer 1" comment in `src/preview-kit.ts` must say the cover is shown.
- The preview shows the cover only for documents whose Mode includes `pdf` and whose `Cover Page` is not false; an html-only document gets no banner in the preview.
- The cover is built with the project's frontmatter defaults, and the preview body takes the theme the cover resolved, so the preview agrees with the PDF.
- Remote cover images are fetched for the preview through the same guarded fetch the export uses, tightened for the preview: HTTPS only (the preview's Strict CSP blocks `http:`, and inlining must not bypass it), the response must decode as an image, shorter timeout and size cap, kept in memory only, and a setting to turn remote fetching off.
- Markdown Preview Enhanced does not get the cover: its sandbox has no filesystem or process to build one.
- Paged-only cover CSS (`@page`, fixed A4 box, full-bleed photos painted on the page) needs a screen translation per theme.
- WeasyPrint and Chromium sometimes lay out the same cover CSS differently, so a theme may need preview-only cover rules to match its PDF.
