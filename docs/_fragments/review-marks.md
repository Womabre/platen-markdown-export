# Fragment: review comments and suggested changes

Ready to paste at merge; then delete this file. Three places.

## 1. README, new section after "Document control"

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

Review marks are normal while a document is in work, so nothing is said about them. In a `Released` / `Vrijgegeven` document they raise a warning, and `--strict` then refuses the export. `--inspect` reports how many there are, in included documents too, as `reviewMarks`. An export never removes or accepts a mark: settle it in the source.

In a redline (`--diff`, see [Document control](#document-control)), a mark that did not change is drawn as usual, a new one is drawn as inserted, and one that is gone is struck through as it was typed.

The VS Code live preview does not show review marks.

## 2. README, in the Markdown feature list, after "Redline marks"

- **Review marks** - `{>> comment <<}`, `{== highlighted ==}`, `{++ added ++}`, `{-- removed --}` and `{~~ old ~> new ~~}`, for reviewing in the document itself. See [Review marks](#review-marks).

## 3. CHANGELOG, under "Added"

- **Review marks.** The five CriticMarkup forms render: `{>> comment <<}` as a
  labelled note in the line, `{== text ==}` highlighted, `{++ text ++}` and
  `{-- text --}` with the insert and delete tints, `{~~ old ~> new ~~}` as
  both. They work in table cells, headings and included documents, and a mark
  on lines of its own holds whole blocks. Comment text never starts markup,
  removed text reads no file, and marks in code stay as typed. A released
  document that still has any warns, so `--strict` refuses it; `--inspect`
  reports `reviewMarks`. The comment label follows `Lang`.
