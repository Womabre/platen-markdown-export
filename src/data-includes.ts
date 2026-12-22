import * as fs from 'fs';
import * as path from 'path';
import frontMatter from 'front-matter';

// ── Data includes ─────────────────────────────────────────────────────────────
//
// A table pasted into a document is a copy, and the copy rots the day the
// spreadsheet it came from changes. `[!include](parts.csv)` reads the file at
// export time instead and renders it as a table; `Variables File` does the same
// for the `{{Name}}` values. Both are data, so neither is ever read as markup.

/** Extensions `[!include]` renders as a table instead of quoting as code. */
export const TABLE_EXTENSIONS: Record<string, string | null> = {
    // null: sniffed from the first record. Excel writes `;` wherever the comma
    // is the decimal separator, which is most of Europe, under the same `.csv`.
    '.csv': null,
    '.tsv': '\t',
};

/** Extensions `[!include]` reads as an Excel workbook (`workbook.ts`). */
export const WORKBOOK_EXTENSIONS = new Set(['.xlsx', '.xlsm']);
/** Excel's binary formats, which are refused: quoted as code they would be noise. */
export const BINARY_WORKBOOK_EXTENSIONS = new Set(['.xls', '.xlsb']);

/**
 * Splits delimited text into records of fields (RFC 4180): a field may be
 * double-quoted, and inside quotes a delimiter or a line break is data and
 * `""` is one quote. A byte-order mark, which Excel writes, is dropped.
 * Records that are entirely empty are skipped.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
    const src = text.replace(/^\uFEFF/, '');
    const records: string[][] = [];
    let record: string[] = [];
    let field = '';
    let quoted = false;
    // A quote opens a quoted field only at the start of one; elsewhere it is
    // an ordinary character (`3" pipe`).
    let atFieldStart = true;

    const endField = (): void => { record.push(field); field = ''; atFieldStart = true; };
    const endRecord = (): void => {
        endField();
        if (record.some(f => f.trim() !== '')) records.push(record);
        record = [];
    };

    for (let i = 0; i < src.length; i++) {
        const ch = src[i]!;
        if (quoted) {
            if (ch === '"') {
                if (src[i + 1] === '"') { field += '"'; i++; }
                else quoted = false;
            } else {
                field += ch;
            }
            continue;
        }
        if (ch === '"' && atFieldStart) { quoted = true; atFieldStart = false; continue; }
        if (ch === delimiter) { endField(); continue; }
        if (ch === '\r') { if (src[i + 1] === '\n') i++; endRecord(); continue; }
        if (ch === '\n') { endRecord(); continue; }
        field += ch;
        atFieldStart = false;
    }
    // The last record, unless the file ended on its line break.
    if (field !== '' || record.length) endRecord();
    return records;
}

/**
 * The delimiter a `.csv` file uses, judged on its first line outside quotes:
 * whichever of `;`, `,` and tab occurs most, and the comma on a tie.
 */
export function sniffDelimiter(text: string): string {
    const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
    const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
    let quoted = false;
    for (const ch of firstLine) {
        if (ch === '"') quoted = !quoted;
        else if (!quoted && ch in counts) counts[ch]!++;
    }
    let best = ',';
    for (const d of [';', '\t']) if (counts[d]! > counts[best]!) best = d;
    return best;
}

/**
 * One field as the content of a Markdown table cell, read as text and nothing
 * else.
 *
 * Every ASCII punctuation character is backslash-escaped, which CommonMark
 * allows for all of them. That one rule covers the pipe that would end the
 * cell, the backtick that would start code, the brace markdown-it-attrs would
 * take as attributes, `{{Name}}` that would be substituted as a variable, and
 * a `<` that would start a tag. A line break inside a quoted field becomes
 * `<br>`, since a table row cannot span lines. A lone carriage return is a line
 * break too: markdown-it reads one as the end of the line, so it would end the
 * row as surely as a newline.
 */
export function escapeCell(field: string): string {
    return field.trim()
        .replace(/[!-/:-@[-`{-~]/g, ch => `\\${ch}`)
        .replace(/\r\n?|\n/g, '<br>');
}

/** Whether a column holds only numbers, and so reads better right-aligned. */
function isNumericColumn(rows: string[][], column: number): boolean {
    let seen = false;
    for (const row of rows) {
        const value = (row[column] ?? '').trim();
        if (value === '') continue;
        if (!/^[-+]?[\d.,\s]*\d[\d.,\s]*%?$/.test(value)) return false;
        seen = true;
    }
    return seen;
}

/**
 * Delimited text as a Markdown pipe table: the first record is the header, and
 * a column of numbers is right-aligned. Returns null when there is no record.
 */
export function tableFromDelimited(text: string, delimiter: string): { markdown: string; rows: number } | null {
    const records = parseDelimited(text, delimiter);
    if (!records.length) return null;
    const body = records.slice(1);
    return tableFromRecords(records, column => isNumericColumn(body, column));
}

/**
 * Rows of cell text as a Markdown pipe table, the first row the header. Every
 * cell goes through `escapeCell`, so this is the one place data becomes markup.
 */
export function tableFromRecords(
    records: string[][], isNumeric: (column: number) => boolean,
): { markdown: string; rows: number } {
    // A loop, not `Math.max(...lengths)`: a spread of a few hundred thousand
    // rows overflows the call stack.
    let width = 0;
    for (const record of records) if (record.length > width) width = record.length;
    const [header, ...rows] = records;
    const line = (cells: string[]): string =>
        `| ${Array.from({ length: width }, (_, i) => escapeCell(cells[i] ?? '')).join(' | ')} |`;
    const rule = `| ${Array.from({ length: width }, (_, i) => isNumeric(i) ? '---:' : '---').join(' | ')} |`;
    return { markdown: [line(header!), rule, ...rows.map(line)].join('\n'), rows: rows.length };
}

/**
 * The lines `range` selects from a data file, with the header line kept.
 *
 * A range on a source file is an excerpt; on a data file it is "these rows",
 * and rows mean nothing without their header.
 */
export function sliceDataLines(text: string, range: { from: number; to: number }): string {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const picked = lines.slice(range.from - 1, range.to);
    return (range.from > 1 ? [lines[0] ?? '', ...picked] : picked).join('\n');
}

// ── Variables File ────────────────────────────────────────────────────────────

/**
 * The one YAML document in `text`, without its document markers.
 *
 * A YAML file may open with `---` and close with `...`, and many do. Wrapped as
 * a frontmatter block unchanged, that opening `---` would read as the END of
 * the block: an empty mapping, every value lost, and nothing said. A marker
 * anywhere else starts a second document, which a variables file cannot mean.
 */
function yamlDocument(text: string): string {
    const lines = text.split(/\r?\n/);
    const isMarker = (line: string | undefined): boolean => /^(---|\.\.\.)\s*$/.test(line ?? '');
    while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
    if (/^---\s*$/.test(lines[0] ?? '')) lines.shift();
    if (isMarker(lines[lines.length - 1])) lines.pop();
    if (lines.some(isMarker))
        throw new Error('it holds more than one YAML document; a variables file is one mapping');
    return lines.join('\n');
}

/**
 * Reads the mapping a `Variables File` holds: JSON for `.json`, YAML otherwise.
 *
 * YAML is parsed by wrapping the text as a frontmatter block, so the reader is
 * the one the document's own frontmatter already goes through and no second
 * YAML dependency is taken on. Throws with a sentence saying what is wrong; the
 * caller turns that into a warning.
 */
export function readVariablesFile(file: string): Record<string, unknown> {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = path.extname(file).toLowerCase() === '.json'
        ? JSON.parse(text)
        : frontMatter(`---\n${yamlDocument(text)}\n---\n`).attributes;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('it must hold a mapping of names to values');
    return parsed as Record<string, unknown>;
}
