# Fragment: appendices

## README, Markdown features

After **Attributes**:

- **Appendices** — `## Drawings {.appendix}` labels the heading "Appendix A. Drawings", the next one "Appendix B.", in the document's `Lang` (`nl` gives "Bijlage A.", `de` "Anhang A.", `fr` "Annexe A.", `es` "Anexo A.", English otherwise). With `Numbered Headings` on, its sub-headings are numbered `A.1`, `A.1.1`; with it off, only the appendix headings themselves get a label. The table of contents, the running header and a numbered reference show the same label. An appendix runs until the next heading of its own level or higher, and an unmarked heading after it goes on with the ordinary numbers. The class works on any level, so it also marks a whole included document from its `#` title. Add `.page-break-before` to start an appendix on a new page: `## Drawings {.appendix .page-break-before}`.

## docs/FRONTMATTER.md

Add to the `Numbered Headings` row:

> A heading marked `{.appendix}` is lettered instead ("Appendix A."), and its sub-headings follow it (`A.1`). The letter does not need this key; the sub-heading numbers do.

And in the comment on `Lang`: `# en, nl, de, fr, es (glossary, caption, appendix and page-ref labels)`

## CHANGELOG

### Added

- **Appendices.** A heading marked `{.appendix}` is labelled "Appendix A.",
  "Appendix B." in the document's `Lang`, and with `Numbered Headings` on its
  sub-headings are numbered `A.1`, `A.1.1`. The labels are given in the same
  pass as the heading numbers, before the table of contents is rebuilt, so the
  two always agree. A numbered reference to an appendix shows "Appendix A".
