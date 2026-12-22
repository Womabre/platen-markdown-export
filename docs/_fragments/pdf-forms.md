# Docs fragment: PDF Forms

## (a) README

### Under "Document control", after the sign-off table

**Fill in and sign off in the PDF.** `PDF Forms: true` makes the PDF a form. Every task-list checkbox can be ticked, one written as `[x]` starts ticked, and the empty name, date and signature cells of the sign-off table are text fields. A cell that has a value in `Approvals` stays text. The signature field takes a typed name; it is not a digital signature, and nothing locks the document after it is filled in. PDF only: the HTML export and the live preview show the same checkboxes as before.

A PDF conformance level (`PDF Variant`) may not allow it. An ordinary PDF and PDF/UA can be a form. In PDF/A and PDF/X the fields WeasyPrint makes are not valid, so there the export raises a warning and writes the static checkboxes and the empty table. The same goes for a WeasyPrint without `--pdf-forms`.

### Under "Markdown features", at the end of the "Task lists" item

`PDF Forms: true` makes them fillable in the PDF; see Document control.

### Under "What a document can reach", in "Contained already"

- **A form in the PDF has only the fields the exporter made.** `PDF Forms` turns task-list checkboxes and open sign-off cells into fields with generated names. Any other form control written as HTML in the document (`<input>`, `<button>`, `<select>`, `<textarea>`) is shown as static text, so a document cannot put in a button that sends what the reader typed to an address of its choosing.

## (b) docs/FRONTMATTER.md

Example block, after the `PDF Variant` line:

```yaml
PDF Forms: true                      # checkboxes and open sign-off cells can be filled in
```

Table row, after `Attach Source`:

| `PDF Forms`          | Makes task-list checkboxes and the empty name, date and signature cells of the `Approvals` table fillable in the PDF. `true` or `false`. Not possible in PDF/A and PDF/X, where it is a warning and the PDF is static. PDF only. See the README, Document control. |

## (c) CHANGELOG, under Added

- **Fillable PDF.** `PDF Forms: true` makes task-list checkboxes and the empty
  name, date and signature cells of the sign-off table fields that can be
  filled in; `[x]` starts ticked. Field names are generated, and a form control
  the document wrote as HTML is shown as static text, never as a live field.
  In PDF/A and PDF/X, or with a WeasyPrint without `--pdf-forms`, it is a
  warning and the PDF is static. The HTML export does not change.
