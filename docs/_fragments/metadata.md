<!-- Fold into README.md, docs/FRONTMATTER.md and CHANGELOG.md, then delete this file. -->

## README.md

### Under "Document control" (or a heading of its own beside it)

**Keywords and subject.** A document management system finds a PDF by what the file says about itself. Next to the title and author, the export writes `Keywords` and `Subject` into the PDF's document information, and into `<meta name="keywords">` and `<meta name="description">` in the HTML export:

```yaml
Keywords: [pump station, maintenance]     # or: pump station, maintenance
Subject: How to service the P-100 pump
```

`Keywords` is a list or a comma-separated string. Empty and repeated words are dropped, and a list entry that holds a comma counts as two words, because a PDF keeps its keywords as one comma-separated string. `Subject` is one line. A value of another shape (a mapping, or a list as `Subject`) is a warning and is ignored. An `.html` input that declares its own `keywords` or `description` keeps it.

## docs/FRONTMATTER.md

### Lines for the YAML example, under `Title`

```yaml
Subject: How to service the pump     # the PDF's Subject and the HTML description
Keywords: [pumps, maintenance]       # a list or "pumps, maintenance"
```

### Table rows (the table of keys)

| `Subject`            | One line saying what the document is about: the PDF's Subject, and `<meta name="description">` in the HTML export. |
| `Keywords`           | Search words, as a list or a comma-separated string: the PDF's Keywords, and `<meta name="keywords">` in the HTML export. |

## CHANGELOG.md

### Added

- **Keywords and subject.** `Keywords` (a list or a comma-separated string) and
  `Subject` in the frontmatter are written to the PDF's document information and
  to `<meta>` tags in the HTML export.
