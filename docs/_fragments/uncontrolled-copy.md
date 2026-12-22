<!-- Fold into README.md, docs/FRONTMATTER.md and CHANGELOG.md, then delete this file. -->

## README.md

### Under "Document control"

**Uncontrolled copy.** A printed page cannot update itself. `Uncontrolled Copy: true` prints a line up the right margin of every page of the PDF that says so and gives the day it was exported:

```yaml
Uncontrolled Copy: true          # "Uncontrolled copy - exported 2026-12-22"
Uncontrolled Copy: Printed copies are not maintained
```

The standard phrase and the word before the date follow `Lang` (`nl`, `de`, `fr`, `es`, English otherwise). A string replaces the phrase and keeps the dated part. The date is that of the machine that exports, not the revision date in the footer. It stays on a released document, since a printed copy of a released document goes stale too.

The line stands in the side margin, so the header, classification, footer, logo and page number stay where they are. It is not on the cover, which has no margin, and it is PDF only. Keep the phrase short, because it is set as one line: a line too long for the page, or a right margin under 4 mm, is a warning.

## docs/FRONTMATTER.md

### Line for the YAML example, near `Watermark`

```yaml
Uncontrolled Copy: true              # margin line on every PDF page with the export date; or your own phrase
```

### Table row

| `Uncontrolled Copy`  | Prints a line up the **right** margin of every page with the export date: `true` for the standard phrase of `Lang`, or a phrase of your own. Not on the cover. PDF only. |

## CHANGELOG.md

### Added

- **Uncontrolled-copy line.** `Uncontrolled Copy: true` prints a line up the
  right margin of every PDF page, after the cover, with a phrase and the export
  date, in the document's `Lang`. A string replaces the phrase. Header, footer
  and page margins are unchanged.
