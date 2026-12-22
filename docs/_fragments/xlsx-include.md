# Fragment: Excel include

## (a) README

Goes under **Includes**, directly after the **Data files become tables** bullet:

  - **Excel workbooks become tables** — `[!include](bom.xlsx)` renders the first visible sheet of an `.xlsx` or `.xlsm` file, `#Sheet name` another sheet, and `#Sheet name!A1:D20` a cell range. The sheet name is written as it is on the tab, spaces and parentheses included, with no escaping: `[!include](bom.xlsx#BOM (2)!A1:D20)`. Excel's own spelling, `'BOM (2)'!$A$1:$D$20`, is read too. The first row is the header; without a range the table runs from the first filled cell to the last, and empty rows are left out. Cells show what the workbook shows: a formula is the result the workbook stored, and numbers and dates follow the cell's number format, always with a decimal point and a comma for thousands. A date the workbook leaves to the reader's system settings (Excel's default short date) is written as an ISO date, `2026-03-05`, and a number without a format is written out in full. Number columns are right-aligned, and every cell is text, as in a `.csv`. A `Table: caption` line captions it, and `--watch` follows the file.
    - Hidden rows and columns inside the range **are included**; the progress line counts them. A merged cell has its text in its first cell.
    - A formula cell with no stored result, which is what a workbook written by a script can hold, is left blank with a warning. Opening and saving the workbook in Excel fills it in.
    - A sheet that does not exist (the warning lists the ones there are), a bad or empty range, a password-protected or damaged workbook, and a language title are each a warning, and the directive stays as written. So is `.xls` or `.xlsb`: save the workbook as `.xlsx`.
    - Bounds, each a warning when crossed: a 50 MB file, 100,000 cells and 5 million characters in one table, 64 MB for one unpacked sheet.

## (b) CHANGELOG

### Added

- **Excel includes.** `[!include](bom.xlsx)` renders a sheet of an Excel
  workbook as a table at every export: the first visible sheet, a named one with
  `#Sheet`, or a cell range with `#Sheet!A1:D20`. The first row is the header,
  formula cells show the result the workbook stored, numbers and dates follow
  the cell's format, and number columns are right-aligned. Every cell is read as
  text, so a workbook can never start markup. A workbook that is too large,
  damaged, encrypted, or has no such sheet or range is a warning and nothing is
  included. New dependencies, none with dependencies of its own: `fflate`
  (MIT), `sax` (BlueOak-1.0.0) and `numfmt` (MIT).

### Changed

- **An include of an `.xlsx`, `.xlsm`, `.xls` or `.xlsb` file no longer quotes the
  binary file as a code block.** The first two render a table; the last two are a
  warning that asks for an `.xlsx`.
