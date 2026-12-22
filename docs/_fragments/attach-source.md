# Docs fragment: Attach Source

## (a) README

### Under "Document control", after "Document register"

**The source in the PDF.** `Attach Source: true` embeds the document's own Markdown file in the PDF, under its own name. Open the attachments pane of a PDF reader to get it back, or `pdfdetach -save 1 document.pdf`. What is embedded is the source as this export rendered it, so with the revision date it stamps: after an ordinary export it is byte for byte the file on disk, and after `--release` it is the revision that was released, not the next one the document moves on to. It is one file: an `[!include]` line is in it as a line, and images and included files are not. PDF only; the HTML export carries no attachment.

The attachment is the whole source, for everyone who gets the PDF: the full frontmatter, HTML comments and any path you wrote in it.

A PDF conformance level (`PDF Variant`) may not allow it. An ordinary PDF, PDF/A-3, PDF/A-4e, PDF/A-4f and PDF/UA take the attachment. PDF/A-1 allows none, PDF/A-2 and PDF/A-4u only files that are PDF/A themselves, and PDF/X is a print-exchange format; there the export raises a warning and writes the PDF without the attachment. The same goes for a WeasyPrint without `--attachment`.

(The sentence "Both blocks appear in the PDF and the HTML export" that follows "Document register" is about the sign-off table and the register. Keep it in front of this paragraph.)

### Under "What a document can reach", in "Contained already"

- **`Attach Source` attaches the document and nothing else.** The key is a yes or a no: it takes no file name, and a value that looks like one is a warning. The exporter hands WeasyPrint the bytes through its own local server and never a path, so WeasyPrint keeps running with `http`, `https` and `data` as the only schemes it may read.

### Under "What a document can reach", in "Not contained — by design"

- **A document can attach other files from its own folder.** WeasyPrint embeds what a hand-written `<link rel="attachment" href="notes.txt">` names, with or without `Attach Source`, and no page of the PDF shows it. That reaches files in the document's directory and below; anything above it, and any `file://` URL, is refused.

## (b) docs/FRONTMATTER.md

Example block, after the `PDF Variant` line:

```yaml
Attach Source: true                  # embeds this Markdown file in the PDF
```

Table row, after `PDF Variant`:

| `Attach Source`      | Embeds the document's own Markdown file in the PDF, under its own name. `true` or `false`; it takes no file name. Not possible in PDF/A-1, PDF/A-2, PDF/A-4u and PDF/X, where it is a warning and the PDF has no attachment. PDF only. See the README, Document control. |

## (c) CHANGELOG, under Added

- **Attach the source.** `Attach Source: true` embeds the document's Markdown
  file in the PDF, byte for byte as it was rendered and under its own name.
  WeasyPrint reads it from the exporter's local server, so it still runs with
  `http`, `https` and `data` as the only schemes it may read. A `PDF Variant`
  that does not allow the attachment (PDF/A-1, PDF/A-2, PDF/A-4u, PDF/X), a
  WeasyPrint without `--attachment`, or an attachment it could not load is a
  warning, and the PDF is written without it.
