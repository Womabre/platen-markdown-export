<!-- Fold into README.md, docs/FRONTMATTER.md and CHANGELOG.md, then delete this file. -->

## README.md

### Under "Document control", after "Document register"

**Review date.** `Review Date` in the frontmatter is the day the document has to be looked at again, written `YYYY-MM-DD`:

```yaml
Review Date: 2027-03-01
```

Once that day has passed, the export warns that the document is overdue for review, so `--strict` refuses it, and `--lint` reports a `review-overdue` finding. On the day itself it is still in time; "today" is the date on the machine that exports. A future date, or none, says nothing. A value that is not a real date (`01-03-2027`, `2027-02-30`, `next spring`) is a warning and is ignored. `--inspect` reports `reviewDate` and `reviewOverdue`. The date is not printed in the document; put it in `Document Info` as well if readers should see it.

### Row for the rule table under "Linting a document"

| `review-overdue` | A `Review Date` in the frontmatter that lies before today |

### Sentence to adjust under "Linting a document"

"`--lint` reads the document and reports structural mistakes a reviewer would otherwise find in the PDF" also covers an overdue review now: append "It also reports a document whose `Review Date` has passed."

## docs/FRONTMATTER.md

### Line for the YAML example, near `Approvals`

```yaml
Review Date: 2027-03-01              # past this day the export warns and --lint reports review-overdue
```

### Table row

| `Review Date`        | The day (`YYYY-MM-DD`) the document must be reviewed again. Once past, the export warns (`--strict` exits 6) and `--lint` reports `review-overdue`. A value that is not a date warns. See the README, Document control. |

## CHANGELOG.md

### Added

- **Review date.** `Review Date: 2027-03-01` in the frontmatter records when a
  document has to be looked at again. Once that day has passed the export warns,
  so `--strict` refuses it, and `--lint` reports `review-overdue` (which
  `--lint-skip` accepts). `--inspect` reports `reviewDate` and `reviewOverdue`.
  A value that is not a date warns.
