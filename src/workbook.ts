import * as fs from 'fs';
import * as path from 'path';
import { unzipSync } from 'fflate';
import * as sax from 'sax';
import { format as formatValue, getFormatFromId, isDateFormat } from 'numfmt';

// ── Excel workbooks as table data ─────────────────────────────────────────────
//
// `[!include](bom.xlsx)` renders one sheet, or one range of it, as a table. This
// module reads the cells; `data-includes.ts` turns them into Markdown, with every
// cell escaped as text.
//
// An .xlsx file is a zip of XML parts. `fflate` unpacks it, `sax` reads the XML
// and `numfmt` applies the number formats. The part in between is written here
// and not taken from a spreadsheet library, for two reasons: the ones that load
// under CommonJS on Node 20 read asynchronously, where includes are resolved
// synchronously, and none of them lets a caller bound what a file may cost.
// A workbook is untrusted input, so every step below has a bound that is checked
// before the memory is spent.

/** A workbook, sheet or range that cannot be included. The message says why, for the WARNING. */
export class WorkbookError extends Error {}

/** What one workbook include may cost. */
const LIMITS = {
    /** The file on disk. Pictures count here, and are never unpacked. */
    fileMb: 50,
    /** One unpacked part: the sheet, the shared strings or the styles. */
    partMb: 64,
    /** One unpacked part that only lists other parts. */
    indexMb: 4,
    /** Cells of the table, empty ones included. */
    cells: 100_000,
    /** Characters of text in the table: one long shared string can be used by every cell. */
    chars: 5_000_000,
    sharedStrings: 1_000_000,
    /** Element depth and attributes per element. Real parts stay below 20 of either; a parser keeps both in memory. */
    depth: 256,
    attributes: 256,
};
const MB = 1024 * 1024;
const count = (n: number): string => n.toLocaleString('en-US');

const MAX_COLUMN = 16_384;       // XFD
const MAX_ROW    = 1_048_576;

// ── The package: a zip of XML parts ───────────────────────────────────────────

/** The parts of a workbook file, unpacked one at a time and only when asked for. */
class Package {
    /** Part name in lower case (part names are case-insensitive) to its entry. */
    private readonly entries = new Map<string, { name: string; size: number }>();

    constructor(private readonly data: Uint8Array) {
        // The filter refuses every entry, so this reads the directory only.
        this.unzip(entry => {
            const key = entry.name.toLowerCase();
            const size = Math.max(entry.size, entry.originalSize);
            if (!this.entries.has(key)) this.entries.set(key, { name: entry.name, size });
            return false;
        });
    }

    private unzip(filter: (entry: { name: string; size: number; originalSize: number }) => boolean): Record<string, Uint8Array> {
        try {
            return unzipSync(this.data, { filter });
        } catch (err) {
            throw new WorkbookError(`the workbook is malformed (${(err as Error).message})`);
        }
    }

    /**
     * Unpacks one part, or returns null when the file has none by that name.
     *
     * The size is judged before anything is unpacked. An entry that lies about
     * it gains nothing: fflate inflates into a buffer of the declared size and
     * drops what does not fit, so the XML ends early and reads as malformed.
     */
    read(part: string, maxMb: number): Uint8Array | null {
        const entry = this.entries.get(part.toLowerCase());
        if (!entry) return null;
        if (entry.size > maxMb * MB)
            throw new WorkbookError(`${part} is too large to read (over ${maxMb} MB unpacked)`);
        let taken = false;
        const files = this.unzip(e => {
            // One entry only: a name may occur twice, and each would be unpacked.
            if (taken || e.name !== entry.name) return false;
            return taken = true;
        });
        return files[entry.name] ?? null;
    }

    require(part: string, maxMb: number): Uint8Array {
        const bytes = this.read(part, maxMb);
        if (!bytes) throw new WorkbookError(`the workbook is malformed (it has no ${part})`);
        return bytes;
    }
}

interface XmlHandlers {
    open?(name: string, attrs: Record<string, string>): void;
    close?(name: string): void;
    text?(text: string): void;
}

/** An element name without its namespace prefix: some writers use `<x:row>`. */
const localName = (name: string): string => name.slice(name.indexOf(':') + 1);

/** Reads one XML part. Anything that is not well-formed is a `WorkbookError`. */
function parseXml(bytes: Uint8Array, part: string, handlers: XmlHandlers): void {
    const malformed = (why: string): WorkbookError =>
        new WorkbookError(`the workbook is malformed (${part}: ${why.split('\n')[0]!.toLowerCase()})`);

    const parser = sax.parser(true);
    let depth = 0;
    let attributes = 0;
    let empty = true;
    parser.onerror   = (err: Error) => { throw malformed(err.message); };
    // No SpreadsheetML part has a DTD, and one is how XML entities are abused.
    parser.ondoctype = () => { throw malformed('it holds a DOCTYPE'); };
    parser.onattribute = () => {
        if (++attributes > LIMITS.attributes) throw malformed('an element with too many attributes');
    };
    parser.onopentag = tag => {
        attributes = 0;
        empty = false;
        if (++depth > LIMITS.depth) throw malformed('elements nested too deep');
        handlers.open?.(localName(tag.name), tag.attributes);
    };
    parser.onclosetag = name => { depth--; handlers.close?.(localName(name)); };
    parser.ontext = parser.oncdata = text => handlers.text?.(text);

    const utf16   = bytes[0] === 0xFF && bytes[1] === 0xFE;
    const decoder = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true });
    const decode  = (chunk?: Uint8Array): string => {
        try {
            return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
        } catch {
            throw malformed('text that is not valid UTF-8');
        }
    };
    const CHUNK = 64 * 1024;
    for (let i = 0; i < bytes.length; i += CHUNK) parser.write(decode(bytes.subarray(i, i + CHUNK)));
    parser.write(decode()).close();
    if (empty) throw malformed('it is empty');
}

/** An XML boolean, in the two spellings writers use. */
const isTrue = (value: string | undefined): boolean => value === '1' || value === 'true';

// ── The workbook: sheets, styles, shared strings ──────────────────────────────

interface Relationship { type: string; target: string }

/** The relationships of a part, by id. `type` is the last segment of the type URL. */
function readRelationships(pkg: Package, part: string): Map<string, Relationship> {
    const slash = part.lastIndexOf('/') + 1;
    const folder = part.slice(0, slash);
    const rels = new Map<string, Relationship>();
    const file = `${folder}_rels/${part.slice(slash)}.rels`;
    parseXml(pkg.require(file, LIMITS.indexMb), file, {
        open(name, a) {
            if (name !== 'Relationship' || !a.Id || !a.Target || a.TargetMode === 'External') return;
            rels.set(a.Id, {
                type: (a.Type ?? '').split('/').pop()!,
                // Absolute from the root of the package, or relative to the part.
                // Only ever a key to look an entry up by, never a path on disk.
                target: a.Target.startsWith('/') ? a.Target.slice(1) : path.posix.normalize(folder + a.Target),
            });
        },
    });
    return rels;
}

interface SheetEntry { name: string; visible: boolean; type: string; part: string }
interface Workbook { sheets: SheetEntry[]; date1904: boolean; styles: string | null; strings: string | null }

function readWorkbook(pkg: Package): Workbook {
    const root = [...readRelationships(pkg, '').values()].find(r => r.type === 'officeDocument');
    if (!root) throw new WorkbookError('the workbook is malformed (it names no workbook part)');

    const rels = readRelationships(pkg, root.target);
    const partOf = (type: string): string | null => [...rels.values()].find(r => r.type === type)?.target ?? null;
    const book: Workbook = { sheets: [], date1904: false, styles: partOf('styles'), strings: partOf('sharedStrings') };

    parseXml(pkg.require(root.target, LIMITS.indexMb), root.target, {
        open(name, a) {
            if (name === 'workbookPr') book.date1904 = isTrue(a.date1904);
            if (name !== 'sheet') return;
            // `r:id`, whatever prefix the writer bound to the namespace.
            const idKey = Object.keys(a).find(key => key.endsWith(':id'));
            const rel   = idKey ? rels.get(a[idKey]!) : undefined;
            if (!a.name || !rel) return;
            book.sheets.push({
                name: a.name, visible: !a.state || a.state === 'visible', type: rel.type, part: rel.target,
            });
        },
    });
    if (!book.sheets.length) throw new WorkbookError('the workbook is malformed (it lists no sheets)');
    return book;
}

/** How a cell style shows a number. */
type NumberFormat =
    | { kind: 'general' }
    | { kind: 'number'; code: string }
    | { kind: 'date'; code: string }
    // A date the workbook leaves to the reader's system settings: shown as ISO.
    | { kind: 'iso'; show: 'date' | 'time' | 'datetime' | 'auto' };

/** Excel's own limit on a format code. */
const MAX_FORMAT_LENGTH = 255;

/**
 * What a number format id, and the code the workbook gives it, mean.
 *
 * Some formats have no fixed look: the built-in short date (14, 22), the East
 * Asian ones and the `[$-F800]` / `[$-F400]` system formats follow the settings
 * of whoever opens the file. Those become ISO, so an export does not depend on
 * the machine it runs on.
 */
function resolveFormat(id: number, code: string | undefined): NumberFormat {
    if (code === undefined) {
        if (id === 14) return { kind: 'iso', show: 'date' };
        if (id === 22) return { kind: 'iso', show: 'datetime' };
        if ((id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return { kind: 'iso', show: 'auto' };
    }
    // A built-in currency format names no currency either, and `$` would be a guess.
    const builtIn = (): string => id >= 0 && id <= 49 ? getFormatFromId(id).replace(/\$/g, '') : 'General';
    const pattern = code ?? builtIn();
    if (pattern.length > MAX_FORMAT_LENGTH || /^(?:general|@)?$/i.test(pattern)) return { kind: 'general' };
    if (/\[\$-(?:F800|x-sysdate)/i.test(pattern)) return { kind: 'iso', show: 'date' };
    if (/\[\$-(?:F400|x-systime)/i.test(pattern)) return { kind: 'iso', show: 'time' };
    try {
        if (isDateFormat(pattern)) return { kind: 'date', code: pattern };
    } catch {
        return { kind: 'general' };
    }
    // `[$€-413]` is a euro sign entered on a Dutch system. The formatter would
    // take the tag as "use Dutch separators", for this column alone; Excel uses
    // one set of separators for the whole sheet.
    return { kind: 'number', code: pattern.replace(/\[\$([^\]-]*)-[^\]]*\]/g, '[$$$1]') };
}

/** The number format of every cell style, by the index a cell's `s` attribute holds. */
function readFormats(pkg: Package, part: string | null): NumberFormat[] {
    const bytes = part ? pkg.read(part, LIMITS.partMb) : null;
    if (!bytes) return [];
    const codes = new Map<number, string>();
    const ids: number[] = [];
    let inCellXfs = false;
    parseXml(bytes, part!, {
        open(name, a) {
            if (name === 'numFmt') codes.set(Number(a.numFmtId), a.formatCode ?? '');
            else if (name === 'cellXfs') inCellXfs = true;
            else if (name === 'xf' && inCellXfs) ids.push(Number(a.numFmtId ?? 0));
        },
        close(name) { if (name === 'cellXfs') inCellXfs = false; },
    });
    const known = new Map<number, NumberFormat>();
    return ids.map(id => {
        let resolved = known.get(id);
        if (!resolved) known.set(id, resolved = resolveFormat(id, codes.get(id)));
        return resolved;
    });
}

/** Undoes Excel's `_x000D_` spelling of characters XML cannot carry. */
const decodeEscapes = (text: string): string =>
    text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** Collects the text of a string item: its `<t>` runs, without the phonetic guide (`<rPh>`). */
class StringItem {
    private inText = false;
    private inPhonetic = false;
    text = '';
    open(name: string): void {
        if (name === 'rPh') this.inPhonetic = true;
        else if (name === 't') this.inText = !this.inPhonetic;
    }
    close(name: string): void {
        if (name === 'rPh') this.inPhonetic = false;
        else if (name === 't') this.inText = false;
    }
    add(text: string): void { if (this.inText) this.text += text; }
}

/** The shared strings `wanted` names, by index. The others are counted and dropped. */
function readSharedStrings(pkg: Package, part: string | null, wanted: Set<number>): Map<number, string> {
    const found = new Map<number, string>();
    if (!wanted.size) return found;
    const bytes = part ? pkg.read(part, LIMITS.partMb) : null;
    if (bytes) {
        let index = -1;
        let item: StringItem | null = null;
        parseXml(bytes, part!, {
            open(name) {
                if (name === 'si') {
                    if (++index >= LIMITS.sharedStrings)
                        throw new WorkbookError(`it holds more than ${count(LIMITS.sharedStrings)} shared strings`);
                    item = wanted.has(index) ? new StringItem() : null;
                } else item?.open(name);
            },
            text(text) { item?.add(text); },
            close(name) {
                if (name !== 'si') { item?.close(name); return; }
                if (item) found.set(index, decodeEscapes(item.text));
                item = null;
            },
        });
    }
    for (const index of wanted) {
        if (!found.has(index)) throw new WorkbookError(`the workbook is malformed (it has no shared string ${index})`);
    }
    return found;
}

// ── References: which sheet, which cells ──────────────────────────────────────

/** Inclusive, 1-based. */
interface CellRange { top: number; left: number; bottom: number; right: number }

/** `B7` or `$B$7` as a row and column, or null when it is not a cell of a sheet. */
function parseCell(ref: string): { row: number; column: number } | null {
    const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(ref);
    if (!m) return null;
    let column = 0;
    for (const letter of m[1]!.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
    const row = Number(m[2]);
    return column <= MAX_COLUMN && row <= MAX_ROW ? { row, column } : null;
}

/** `A1:D20`, either way round, or the single cell `A1`. */
function parseRange(ref: string): CellRange {
    const corners = ref.trim().split(':');
    const a = parseCell(corners[0]!);
    const b = corners.length > 1 ? parseCell(corners[1]!) : a;
    if (!a || !b || corners.length > 2)
        throw new WorkbookError(`"${ref}" is not a cell range (write it as A1:D20)`);
    return {
        top:  Math.min(a.row, b.row),       bottom: Math.max(a.row, b.row),
        left: Math.min(a.column, b.column), right:  Math.max(a.column, b.column),
    };
}

/** Sheet names for a warning, cut off when there are many. */
function listSheets(sheets: SheetEntry[]): string {
    const shown = sheets.slice(0, 20).map(s => `"${s.name}"`).join(', ');
    return sheets.length > 20 ? `${shown} and ${sheets.length - 20} more` : shown;
}

/**
 * Resolves what follows the `#`: `Sheet`, `Sheet!A1:D20`, or Excel's own
 * spelling with quotes, `'Bill of materials'!A1:D20`.
 *
 * The name is written as it is on the tab, with no escaping. A name may hold an
 * `!` itself, so the whole reference is tried as a name first, and otherwise the
 * last `!` separates the range.
 */
function resolveReference(reference: string | undefined, sheets: SheetEntry[]): { sheet: SheetEntry; range: string | null } {
    const worksheets = sheets.filter(s => s.type === 'worksheet');
    if (reference === undefined) {
        const sheet = worksheets.find(s => s.visible) ?? worksheets[0];
        if (!sheet) throw new WorkbookError('it has no worksheet');
        return { sheet, range: null };
    }
    const wanted = reference.trim();
    if (!wanted) throw new WorkbookError(`the directive names no sheet, it has ${listSheets(sheets)}`);

    // Excel itself treats sheet names as case-insensitive.
    const fold = (name: string): string => name.trim().toLowerCase();
    const find = (name: string): SheetEntry | undefined =>
        sheets.find(s => s.name === name) ?? sheets.find(s => fold(s.name) === fold(name));

    let name = wanted;
    let range: string | null = null;
    const quoted = /^'((?:[^']|'')+)'(?:!(.*))?$/.exec(wanted);
    if (quoted) {
        name  = quoted[1]!.replace(/''/g, "'");
        range = quoted[2] ?? null;
    } else if (!find(wanted) && wanted.includes('!')) {
        const bang = wanted.lastIndexOf('!');
        name  = wanted.slice(0, bang);
        range = wanted.slice(bang + 1);
    }
    const sheet = find(name);
    if (!sheet) throw new WorkbookError(`no sheet "${name}", it has ${listSheets(sheets)}`);
    if (sheet.type !== 'worksheet') throw new WorkbookError(`"${sheet.name}" is not a worksheet`);
    return { sheet, range };
}

// ── The sheet ─────────────────────────────────────────────────────────────────

/** A cell as stored: its type, its style and the text of its value. */
interface RawCell { type: string; style: number; value: string }

interface SheetData {
    /** Row number to column number to cell; only cells that hold something. */
    rows: Map<number, Map<number, RawCell>>;
    /** Formula cells for which the workbook stores no result. */
    uncalculated: number;
    hiddenRows: Set<number>;
    hiddenColumns: Array<{ min: number; max: number }>;
}

const tooManyCells = (): WorkbookError =>
    new WorkbookError(`the table would hold more than ${count(LIMITS.cells)} cells; name a smaller range, as in #Sheet1!A1:D20`);
const tooMuchText = (): WorkbookError =>
    new WorkbookError(`the table would hold more than ${count(LIMITS.chars)} characters of text; name a smaller range`);

/** Reads the filled cells of a sheet that fall inside `range`. */
function readSheet(bytes: Uint8Array, part: string, range: CellRange | null): SheetData {
    const data: SheetData = { rows: new Map(), uncalculated: 0, hiddenRows: new Set(), hiddenColumns: [] };
    let row = 0;
    let column = 0;
    let rowHidden = false;
    let cells = 0;
    let chars = 0;

    let cell: RawCell | null = null;
    let inline: StringItem | null = null;
    let inValue = false;
    let hasFormula = false;

    const inRange = (): boolean => !range
        || (row >= range.top && row <= range.bottom && column >= range.left && column <= range.right);

    const store = (c: RawCell): void => {
        if (c.value === '') {
            // An empty string is a result (`t="str"`); nothing at all is not.
            if (hasFormula && c.type !== 'str') data.uncalculated++;
            return;
        }
        chars += c.value.length;
        if (chars > LIMITS.chars) throw tooMuchText();
        let stored = data.rows.get(row);
        if (!stored) data.rows.set(row, stored = new Map());
        if (!stored.has(column) && ++cells > LIMITS.cells) throw tooManyCells();
        stored.set(column, c);
        if (rowHidden) data.hiddenRows.add(row);
    };

    parseXml(bytes, part, {
        open(name, a) {
            if (cell) {
                if (name === 'v') inValue = true;
                else if (name === 'f') hasFormula = true;
                else if (name === 'is') inline = new StringItem();
                else inline?.open(name);
                return;
            }
            if (name === 'col' && isTrue(a.hidden) && data.hiddenColumns.length < MAX_COLUMN) {
                data.hiddenColumns.push({ min: Number(a.min), max: Number(a.max) });
            } else if (name === 'row') {
                // The number is optional: without one, a row follows the last.
                row = a.r === undefined ? row + 1 : Number(a.r);
                column = 0;
                rowHidden = isTrue(a.hidden);
                if (!Number.isInteger(row) || row < 1 || row > MAX_ROW)
                    throw new WorkbookError(`the workbook is malformed (${part}: row "${a.r ?? row}")`);
            } else if (name === 'c') {
                const at = a.r === undefined ? { row, column: column + 1 } : parseCell(a.r);
                if (!at || at.column > MAX_COLUMN || at.row < 1)
                    throw new WorkbookError(`the workbook is malformed (${part}: cell "${a.r ?? ''}")`);
                ({ row, column } = at);
                cell = { type: a.t ?? 'n', style: Number(a.s ?? 0), value: '' };
                hasFormula = false;
            }
        },
        text(text) {
            if (!cell || !inRange()) return;
            if (inValue) cell.value += text;
            else inline?.add(text);
        },
        close(name) {
            if (!cell) return;
            if (name === 'v') inValue = false;
            else if (name === 'is') { cell.value = decodeEscapes(inline?.text ?? ''); inline = null; }
            else if (name === 'c') {
                if (inRange()) store(cell);
                cell = null;
            } else inline?.close(name);
        },
    });
    return data;
}

/** The last serial number Excel counts as a date, 9999-12-31. */
const MAX_DATE_SERIAL = 2_958_466;
/** Days between the two epochs a workbook may count from, 1900 and 1904. */
const DAYS_1904 = 1462;

/**
 * A stored number as the workbook shows it, and whether it reads as a number.
 *
 * With no format it is written out in full, to the 15 digits Excel keeps:
 * Excel's own `General` turns a 13-digit article number into `8.71235E+12` to
 * fit the column, and a document has no such column.
 */
function showNumber(raw: string, format: NumberFormat, date1904: boolean): { text: string; numeric: boolean } {
    const value = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(value)) return { text: raw, numeric: false };
    const plain = { text: String(Number(value.toPrecision(15))).toUpperCase(), numeric: true };
    if (format.kind === 'general') return plain;

    const show = (code: string, n: number): string => formatValue(code, n, { locale: 'en-US' });
    try {
        if (format.kind === 'number') return { text: show(format.code, value), numeric: true };

        const serial = date1904 ? value + DAYS_1904 : value;
        if (serial < 0 || serial >= MAX_DATE_SERIAL) return plain;
        if (format.kind === 'date') return { text: show(format.code, serial), numeric: false };

        const wanted = format.show !== 'auto' ? format.show
            : serial < 1 ? 'time' : Number.isInteger(serial) ? 'date' : 'datetime';
        const iso = { date: 'yyyy-mm-dd', time: 'hh:mm:ss', datetime: 'yyyy-mm-dd hh:mm' }[wanted];
        return { text: show(iso, serial), numeric: false };
    } catch {
        // A code the formatter cannot read: the number itself is still right.
        return plain;
    }
}

/** A cell as the text a reader sees in the workbook. */
function showCell(cell: RawCell, strings: Map<number, string>, formats: NumberFormat[], date1904: boolean): { text: string; numeric: boolean } {
    const text = (t: string): { text: string; numeric: boolean } => ({ text: t, numeric: false });
    switch (cell.type) {
        case 's':         return text(strings.get(Number(cell.value))!);
        case 'inlineStr': return text(cell.value);
        case 'str':       return text(decodeEscapes(cell.value));
        case 'b':         return text(isTrue(cell.value.trim()) ? 'TRUE' : 'FALSE');
        case 'e':         return text(cell.value);
        // An ISO 8601 date, which only strict-mode workbooks store.
        case 'd':         return text(cell.value.replace(/T00:00:00(?:\.0+)?Z?$/, '').replace('T', ' '));
        default:          return showNumber(cell.value, formats[cell.style] ?? { kind: 'general' }, date1904);
    }
}

// ── The table ─────────────────────────────────────────────────────────────────

export interface WorkbookTable {
    /** The sheet, as the workbook names it. */
    sheet: string;
    /** Rows of cell text, the first one the header. Every row has the same width. */
    records: string[][];
    /** Per column, whether everything under the header is a number. */
    numeric: boolean[];
    /** What the author should know although the table was read: a WARNING each. */
    warnings: string[];
    /** Rows and columns of the table that are hidden in the workbook. */
    hiddenRows: number;
    hiddenColumns: number;
}

/** Reads the file, refusing one that is too large or is not an .xlsx at all. */
function readFile(file: string): Uint8Array {
    let data: Buffer;
    try {
        if (fs.statSync(file).size > LIMITS.fileMb * MB)
            throw new WorkbookError(`the file is larger than ${LIMITS.fileMb} MB`);
        data = fs.readFileSync(file);
    } catch (err) {
        if (err instanceof WorkbookError) throw err;
        throw new WorkbookError(`the file cannot be read (${(err as Error).message})`);
    }
    // The old binary container. A password-protected .xlsx is one as well, with
    // the real workbook encrypted inside it.
    if (data.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') {
        throw new WorkbookError(data.includes(Buffer.from('EncryptedPackage', 'utf16le'))
            ? 'the workbook is encrypted; save a copy without a password'
            : 'this is an old .xls workbook under another name; save it as .xlsx');
    }
    if (data.subarray(0, 2).toString('latin1') !== 'PK') throw new WorkbookError('this is not an .xlsx workbook');
    return data;
}

/**
 * Reads one sheet, or one range of it, as rows of text.
 *
 * Without a range the table starts at the first filled row and column and ends
 * at the last. Rows with nothing in them are left out, as they are for a CSV
 * file. A merged cell has its text in its first cell, which is where the
 * workbook keeps it. Throws `WorkbookError` with a sentence that says what is
 * wrong; the caller turns that into a warning.
 *
 * @param reference What follows the `#` in the directive, if anything.
 */
export function readWorkbookTable(file: string, reference?: string): WorkbookTable {
    const pkg  = new Package(readFile(file));
    const book = readWorkbook(pkg);
    const { sheet, range: rangeText } = resolveReference(reference, book.sheets);
    const range = rangeText === null ? null : parseRange(rangeText);
    const data  = readSheet(pkg.require(sheet.part, LIMITS.partMb), sheet.part, range);

    const wanted = new Set<number>();
    for (const row of data.rows.values())
        for (const cell of row.values()) if (cell.type === 's') wanted.add(Number(cell.value));
    const strings = readSharedStrings(pkg, book.strings, wanted);
    const formats = readFormats(pkg, book.styles);

    // Shown text first: a cell that shows nothing does not stretch the table.
    const shown: Array<{ row: number; cells: Map<number, { text: string; numeric: boolean }> }> = [];
    let left  = range ? range.left  : Infinity;
    let right = range ? range.right : 0;
    let chars = 0;
    for (const [row, raw] of data.rows) {
        const cells = new Map<number, { text: string; numeric: boolean }>();
        for (const [column, cell] of raw) {
            const value = showCell(cell, strings, formats, book.date1904);
            if (value.text.trim() === '') continue;
            chars += value.text.length;
            if (chars > LIMITS.chars) throw tooMuchText();
            cells.set(column, value);
            if (!range) { left = Math.min(left, column); right = Math.max(right, column); }
        }
        if (cells.size) shown.push({ row, cells });
    }
    if (!shown.length) {
        throw new WorkbookError(rangeText === null ? `sheet "${sheet.name}" is empty`
            : `range ${rangeText} of sheet "${sheet.name}" is empty`);
    }
    const width = right - left + 1;
    if (shown.length * width > LIMITS.cells) throw tooManyCells();
    shown.sort((a, b) => a.row - b.row);

    const numeric = Array.from({ length: width }, (_, i) => {
        const column = shown.slice(1).flatMap(r => r.cells.get(left + i) ?? []);
        return column.length > 0 && column.every(c => c.numeric);
    });
    const hidden = (column: number): boolean => data.hiddenColumns.some(c => column >= c.min && column <= c.max);

    return {
        sheet: sheet.name,
        records: shown.map(r => Array.from({ length: width }, (_, i) => r.cells.get(left + i)?.text ?? '')),
        numeric,
        warnings: data.uncalculated
            ? [`${data.uncalculated} formula cell(s) hold no stored result and are left blank; `
                + 'open the workbook in a spreadsheet program and save it']
            : [],
        hiddenRows:    shown.filter(r => data.hiddenRows.has(r.row)).length,
        hiddenColumns: Array.from({ length: width }, (_, i) => left + i).filter(hidden).length,
    };
}
