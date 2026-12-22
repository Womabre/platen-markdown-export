# Fragment: numbered references

## README, Markdown features

Paste the first bullet directly after **Captions** and the second directly in front of **Cross-references**:

- **Caption ids** — give a caption an id of your own with `Figure: Pump layout {#fig-pump}` (or `Table: Sizes {#tbl-sizes}`), so a reference can point at it. A class may stand beside the id. A caption without one keeps its generated id (`figure-1`, `table-1`), which shifts when a caption is added above it.
- **Numbered references** — `[](#fig-pump){.ref}` renders what its target is called, as a link: "Figure 3" or "Table 2" for a caption, in the document's `Lang` (`nl` gives "Figuur 3"), "2.1" for a numbered heading, "Appendix A" for an appendix. The label is read from the caption or heading itself, so the two cannot disagree, and it follows when something is inserted above. A target may stand before or after the reference. Text between the brackets is kept in front: `[as shown in](#fig-pump){.ref}` gives "as shown in Figure 3" (a label you typed yourself is not repeated). When headings are not numbered, a reference to one shows the heading's text. `{.ref .page-ref}` adds the page number in the PDF: "Figure 3 (page 12)". A reference to an anchor that does not exist, or to something that is neither a caption nor a heading, is a warning, so `--strict` refuses it; the page then shows the anchor (`#fig-pump`) and never an empty link.

In the `--lint` rule table, `broken-anchor` already covers a dangling `.ref` link; no new rule.

## docs/FRONTMATTER.md

Under "Two related print features need no frontmatter switch", after **Cross-references with page numbers**:

- **Numbered references** — add `{.ref}` to a link to a caption or a heading and it renders the target's own label: `See [](#fig-pump){.ref}` → "See Figure 3". Give the caption its id on the caption line: `Figure: Pump layout {#fig-pump}`. The word follows `Lang`. Combines with `{.page-ref}`.

## CHANGELOG

### Added

- **Numbered references.** `[](#fig-pump){.ref}` renders the label and number
  of the caption it points at ("Figure 3", in the document's `Lang`), or the
  number of a numbered heading, as a link. Text between the brackets is kept in
  front, and `{.ref .page-ref}` adds the page number. A caption takes an id of
  its own on its line: `Figure: Pump layout {#fig-pump}`. A reference to an
  anchor that does not exist, or that has no number, is a warning. The label is
  read from the target, so it cannot differ from it.

### Fixed

- **A caption or heading with a `$` in it is listed as written.** A caption such
  as `Table: Costs $1000` put a copy of the table of contents in the middle of
  its List of Tables entry, and `$&` in a heading did the same to the table of
  contents: the text was read as a replacement pattern.
- **A redline keeps the attributes of a link with the link.** In a changed
  paragraph, `[text](#anchor){.page-ref}` could be cut in two by a revision
  mark, which showed `{.page-ref}` as text and lost the page number.
