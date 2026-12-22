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
