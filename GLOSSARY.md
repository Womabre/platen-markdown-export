# Platen Markdown Export

Turns an author's Markdown document into a branded PDF or self-contained HTML file, and keeps the document's own revision history current as it does so.

## Language

### The document and its history

**Source document**:
The Markdown file an export reads. It belongs to its author; the exporter may only change it through a source write-back.
_Avoid_: input file, the .md

**Source write-back**:
The edits an export makes to the source document it exported: TOC link cleanup on any export, the date stamp when the Status earns one, and the release edits on a release. Never carries a value the document did not state itself.
_Avoid_: source mutation, bump (for the whole set)

**Revision**:
The document's current revision identifier, as the document states it about itself. Moves on only through a release.
_Avoid_: version, revision number (for a revision row's own number)

**Revision history**:
The document's ordered list of revision rows, oldest first. The last row describes the revision currently in work.
_Avoid_: changelog, revisions table (for the concept; the table is how the PDF shows it)

**Revision row**:
One entry in the revision history, recording a single revision: its own revision identifier, date, author and remarks. A row keeps its own identifier for good; a release never renumbers existing rows.
_Avoid_: revision (for the row), history entry, revision entry

**Status**:
Where the document says it stands, in the author's own words. Two values carry meaning: *work in progress* (the current revision is still being written) and *released* (also *vrijgegeven*: the author declares the current revision final). Any other value is the author's label and the exporter leaves the document's history alone.
_Avoid_: state, lifecycle

**Date stamp**:
Today's date written onto the last revision row of a document whose Status is work in progress or released, earned when an export's first output lands. A document with any other Status is not stamped.
_Avoid_: revision date update

**Release**:
The deliberate act of signing off the current revision of a document whose Status says it is released: the release note is recorded on the last revision row, a new revision row is appended, the document's revision moves on to it, and the Status returns to work in progress.
_Avoid_: bump, revision bump (for the whole act)

**Approval**:
One row of the document's sign-off: a role, the name of who signed in it, and the date. An approval with no name or no date is *open*.
_Avoid_: signature (for the row; the signature is what goes in its empty cell on paper), signatory

**Sign-off table**:
The table an export builds from the document's approvals, with an empty cell per row to sign in.
_Avoid_: approval block (the name of the feature, not of the thing on the page), signature block

**Binder**:
A document whose content is mostly other documents, included whole.
_Avoid_: bundle, collection, master document

**Redline**:
An export of a document with the differences from an earlier version drawn on it: revision marks in the text, a change bar beside each changed block, and a legend. Made by `--diff`. It is a picture of a change, not a revision: it has its own file name and never writes the source document.
_Avoid_: diff (that is the comparison, not the document), track changes

**Change bar**:
The coloured line in the margin beside a block that was added, removed or changed in a redline.

**Document register**:
The table in a binder that lists each document it includes whole, with that document's own title, revision, status and date.
_Avoid_: document list, index (the caption indexes are the lists of tables and figures)

**Audience**:
The readers one export is for, by name. It decides which audience blocks are in that export. The document's own audience is the one its frontmatter names.
_Avoid_: target group, reader, variant

**Profile**:
A named set of export settings a project keeps for one kind of export. It replaces what the document says for that export only, and never becomes part of the document.
_Avoid_: preset, configuration, environment

**Audience block**:
A part of the document marked with who it is for (`only`) or who it is not for (`except`). An export leaves it out, without a trace, for the readers it is not for.
_Avoid_: conditional block, hidden block

**Review mark**:
A reviewer's remark or suggested change written in the source document itself, in CriticMarkup: a comment, a highlight, an insertion, a deletion or a substitution. An export draws it; it never settles it.
_Avoid_: annotation, tracked change (a redline shows those), comment (that is one of the five kinds)

**Review date**:
The day a document has to be looked at again. Past it, the document is overdue for review.
_Avoid_: expiry date, valid until

**Uncontrolled copy**:
A printed or handed-on copy that nobody will update. The margin line of that name says so on every page, with the day of the export.
_Avoid_: disclaimer, print notice

**Release tag**:
The git tag that marks the commit holding a document exactly as it was released: `<name>-Rev<revision>`.
_Avoid_: version tag, release (that is the act of cutting one)

**Output pattern**:
The rule that names an export's file from the document's own details, such as its title and revision.
_Avoid_: file name template (a template is a starting document), naming scheme

**Batch**:
One run that exports several documents, each as it would be exported on its own.
_Avoid_: bulk export, multi-export

### What an export shows

**Cover**:
The branded first page of a PDF export: the document's title and details set over the theme's photo and logos, in the theme's cover layout.
_Avoid_: cover page (for the concept; `Cover Page` is the frontmatter key), title page

**Banner**:
The branded header at the top of an HTML export: a screen-sized strip with the title, document details and logos. It is not the cover: it does not use the theme's cover layout, and a document without a cover still gets one.
_Avoid_: hero, HTML cover

**Preview**:
The live view of a source document inside the editor, styled by the document's theme while the author types. It shows how the document looks without running an export.
_Avoid_: live export, HTML preview

**Step**:
One numbered action of a work instruction: its number, its text and the picture that goes with it, kept together on a page.
_Avoid_: instruction (that is the whole list), task

**Callout**:
A numbered marker drawn on an image at a place the text refers to.
_Avoid_: annotation, hotspot, pin

**Numbered reference**:
A link that shows what its target is called, such as "Figure 3" or "2.1", read from the target itself.
_Avoid_: cross-reference (that is any internal link, with or without a page number), auto-reference

**Appendix**:
A heading lettered instead of numbered ("Appendix A."), with the sub-headings under it.
_Avoid_: annex, attachment (that is a file embedded in the PDF)

**Region**:
A named stretch of a file, between `#region` and `#endregion` markers, that an include can take by name.
_Avoid_: snippet, section, excerpt (that is what any partial include yields, a line range included)
