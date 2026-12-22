# Fragment: code titles

## README, Markdown features

After **Code line highlighting**:

- **Code titles** — ` ```ts title="src/index.ts" ` puts a header on the code block, in the PDF and the HTML export. It combines with line highlighting (` ```ts:2,4-6 title="src/index.ts" `), `Code Line Numbers` and the `copy` / `nocopy` flags, in any order after the language; the Copy button copies the code and not the title. The title is text and is shown exactly as typed: `<b>`, `**` and backslashes are characters. There is no escape for a quote, so put a title that holds a `"` in single quotes: `title='say "hi"'`. A diagram fence (` ```mermaid `, ` ```dot `, ` ```infographic `) has no header: a title there is a warning and the diagram renders as usual. Use a `Figure:` caption instead.

## CHANGELOG

### Added

- **Code titles.** `title="src/index.ts"` in a fence's info string draws a
  header on the code block, in the PDF and the HTML export. It works beside
  line highlighting, line numbers and the `copy` / `nocopy` flags, and is not
  part of what the Copy button copies. The title is text, never markup. On a
  diagram fence it is a warning and changes nothing.
