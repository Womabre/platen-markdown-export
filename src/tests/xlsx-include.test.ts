import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { zipSync, strToU8 } from 'fflate';
import { resolveIncludes, convertMarkdownToHtml } from '../markdown';
import { resetWarnings, warningCount } from '../logger';

// Two sources of workbooks. `book()` below writes one from the XML given here,
// so a test shows exactly what the file holds; `test-fixtures/xlsx/parts.xlsx`
// was saved by LibreOffice Calc from the `parts.fods` beside it.
const FIXTURE = path.resolve(__dirname, '..', '..', 'test-fixtures', 'xlsx', 'parts.xlsx');

let dir: string;
before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-xlsx-'));
    fs.copyFileSync(FIXTURE, path.join(dir, 'parts.xlsx'));
});
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { resetWarnings(); });

// ── Building a workbook ───────────────────────────────────────────────────────

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS  = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

interface Sheet { name: string; rows: string; state?: string; before?: string; type?: string }
interface Book {
    sheets: Sheet[];
    /** The `<si>` elements of the shared strings part. */
    strings?: string;
    /** Format codes; cell style `s="1"` uses the first. A number is a built-in id. */
    formats?: Array<string | number>;
    date1904?: boolean;
}

function parts(book: Book): Record<string, string> {
    const formats = book.formats ?? [];
    const files: Record<string, string> = {
        '_rels/.rels': `<Relationships><Relationship Id="r" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook ${NS} xmlns:r="${REL}">`
            + `<workbookPr${book.date1904 ? ' date1904="1"' : ''}/><sheets>`
            + book.sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`).join('')
            + '</sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships>'
            + book.sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${s.type ?? 'worksheet'}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
            + `<Relationship Id="s" Type="${REL}/styles" Target="styles.xml"/>`
            + `<Relationship Id="t" Type="${REL}/sharedStrings" Target="/xl/sharedStrings.xml"/></Relationships>`,
        'xl/styles.xml': `<styleSheet ${NS}><numFmts>`
            + formats.map((f, i) => typeof f === 'string' ? `<numFmt numFmtId="${200 + i}" formatCode="${xml(f)}"/>` : '').join('')
            + '</numFmts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs><xf numFmtId="0"/>'
            + formats.map((f, i) => `<xf numFmtId="${typeof f === 'string' ? 200 + i : f}"/>`).join('') + '</cellXfs></styleSheet>',
        'xl/sharedStrings.xml': `<sst ${NS}>${book.strings ?? ''}</sst>`,
    };
    book.sheets.forEach((s, i) => {
        files[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet ${NS}>${s.before ?? ''}<sheetData>${s.rows}</sheetData></worksheet>`;
    });
    return files;
}

function save(name: string, files: Record<string, string | Uint8Array>): string {
    const file = path.join(dir, name);
    const zipped: Record<string, Uint8Array> = {};
    for (const [k, v] of Object.entries(files)) zipped[k] = typeof v === 'string' ? strToU8(v) : v;
    fs.writeFileSync(file, zipSync(zipped));
    return file;
}
const book = (name: string, b: Book): string => save(name, parts(b));

/** Rows of cells: a string is an inline string, a number a number, raw XML when it starts with `<c`. */
function rows(...data: Array<Array<string | number>>): string {
    return data.map((cells, r) => `<row r="${r + 1}">${cells.map((v, c) => {
        const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
        if (v.startsWith('<c')) return v.replace('<c', `<c r="${ref}"`);
        return v === '' ? '' : `<c r="${ref}" t="inlineStr"><is><t>${xml(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
}

// ── Reading the result ────────────────────────────────────────────────────────

const render = (body: string): Promise<string> =>
    convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\nTitle: T\n---\n\n${body}\n`);

/** The text of every cell of the first table, row by row. */
function cells(html: string): string[][] {
    const table = /<table[\s\S]*?<\/table>/.exec(html)?.[0] ?? '';
    return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(row =>
        [...row[1]!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(c => c[1]!));
}
const table = async (directive: string): Promise<string[][]> => cells(await render(directive));

/** The one WARNING an include raises, checking that the directive stays as written. */
function refusal(directive: string): string {
    const original = console.error;
    const lines: string[] = [];
    let out = '';
    console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try { out = resolveIncludes(directive, dir); } finally { console.error = original; }
    assert.equal(out, directive, 'the directive stays as written');
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0]!, /WARNING: Cannot include /);
    return lines[0]!;
}

describe('[!include] of a workbook saved by LibreOffice Calc', () => {
    it('renders the first sheet: header, formats, stored formula results, a long number whole', async () => {
        assert.deepEqual(await table('[!include](parts.xlsx)'), [
            ['Part', 'Qty', 'Price', 'Total', 'Checked', 'EAN'],
            ['Bolt M8 | &lt;b&gt;zinc&lt;/b&gt;', '1200', '1.50', '1,800.00', '05-03-2026', '8712345678901'],
            ['Nut<br>M8', '3', '0.10', '0.30', '31-12-2025', '8712345678918'],
        ]);
        assert.equal(warningCount(), 0);
    });

    it('renders a named sheet whose name holds a space and parentheses', async () => {
        assert.deepEqual(await table('[!include](parts.xlsx#Rates (2))'),
            [['Rate', 'Value', 'Ok'], ['Scrap', '12.5%', 'TRUE']]);
    });

    it('renders a cell range', async () => {
        const expected = [['Qty', 'Price'], ['1200', '1.50'], ['3', '0.10']];
        for (const ref of ['Bill of materials!B1:C3', "'Bill of materials'!$B$1:$C$3", 'bill of materials!C3:B1'])
            assert.deepEqual(await table(`[!include](parts.xlsx#${ref})`), expected, ref);
    });

    it('right-aligns the number columns and nothing else', () => {
        assert.match(resolveIncludes('[!include](parts.xlsx)', dir),
            /\n\| --- \| ---: \| ---: \| ---: \| --- \| ---: \|\n/);
    });

    it('takes a caption, and is a dependency of the export', () => {
        const deps = new Set<string>();
        const out = resolveIncludes('[!include](parts.xlsx)\nTable: Parts\n', dir, new Set(), 0, deps);
        assert.match(out, /\|\n\nTable: Parts/);
        assert.ok(deps.has(path.join(dir, 'parts.xlsx')));
    });
});

describe('[!include] of a workbook — which cells', () => {
    it('starts the used range at the first filled cell and skips empty rows', async () => {
        book('offset.xlsx', { sheets: [{ name: 'S', rows:
            '<row r="1"><c r="A1" s="0"/></row>'
            + '<row r="3"><c r="C3"><v>1</v></c><c r="E3"><v>2</v></c><c r="G3" t="inlineStr"><is><t> </t></is></c></row>'
            + '<row r="9"><c r="D9"><v>3</v></c></row>' }] });
        assert.deepEqual(await table('[!include](offset.xlsx)'), [['1', '', '2'], ['', '3', '']]);
    });

    it('keeps the width of an explicit range', async () => {
        book('wide.xlsx', { sheets: [{ name: 'S', rows: rows(['a', 'b'], ['c', 'd']) }] });
        assert.deepEqual(await table('[!include](wide.xlsx#S!A1:D50)'), [['a', 'b', '', ''], ['c', 'd', '', '']]);
        assert.deepEqual(await table('[!include](wide.xlsx#S!B2)'), [['d']]);
    });

    it('places cells and rows that carry no reference', async () => {
        book('norefs.xlsx', { sheets: [{ name: 'S', rows:
            '<row><c><v>1</v></c><c><v>2</v></c></row><row><c r="B2"><v>3</v></c><c><v>4</v></c></row>' }] });
        assert.deepEqual(await table('[!include](norefs.xlsx)'), [['1', '2', ''], ['', '3', '4']]);
    });

    it('takes the first visible worksheet, and a hidden one by name', async () => {
        const b = (name: string, state?: string, type?: string): Sheet => ({ name, rows: rows([name]), state, type });
        book('hidden.xlsx', { sheets: [b('Chart', undefined, 'chartsheet'), b('Lists', 'hidden'), b('Parts'), b('More')] });
        assert.deepEqual(await table('[!include](hidden.xlsx)'), [['Parts']]);
        assert.deepEqual(await table('[!include](hidden.xlsx#Lists)'), [['Lists']]);
        assert.match(refusal('[!include](hidden.xlsx#Chart)'), /"Chart" is not a worksheet/);
    });

    it('finds a sheet whose name holds an exclamation mark, a quote or a hash', async () => {
        const names = ['Wow!', "Bob's", 'No #1', 'A!B2'];
        book('names.xlsx', { sheets: names.map(name => ({ name, rows: rows([xml(name).length, 'x']) })) });
        const first = async (ref: string): Promise<string> => (await table(`[!include](names.xlsx#${ref})`))[0]![0]!;
        assert.equal(await first('Wow!'), '4');
        assert.equal(await first('Wow!!A1'), '4');
        assert.equal(await first("Bob's!A1:B1"), '5');
        assert.equal(await first("'Bob''s'!A1:B1"), '5');
        assert.equal(await first('No #1'), '5');
        assert.equal(await first('A!B2'), '4');
    });

    it('reads elements with a namespace prefix', async () => {
        const files = parts({ sheets: [{ name: 'S', rows: '' }] });
        files['xl/worksheets/sheet1.xml'] =
            '<x:worksheet xmlns:x="m"><x:sheetData><x:row r="1"><x:c r="A1" t="str"><x:v>ok</x:v></x:c></x:row></x:sheetData></x:worksheet>';
        save('prefix.xlsx', files);
        assert.deepEqual(await table('[!include](prefix.xlsx)'), [['ok']]);
    });

    it('reads an .xlsm like an .xlsx', async () => {
        fs.copyFileSync(FIXTURE, path.join(dir, 'macro.XLSM'));
        assert.equal((await table('[!include](macro.XLSM)')).length, 3);
    });
});

describe('[!include] of a workbook — values', () => {
    const one = async (name: string, cell: string, rest: Partial<Book> = {}): Promise<string> => {
        book(`${name}.xlsx`, { sheets: [{ name: 'S', rows: `<row r="1">${cell}</row>` }], ...rest });
        return (await table(`[!include](${name}.xlsx)`))[0]![0]!;
    };

    it('joins the runs of a shared string, leaves out phonetics, and decodes _x000D_', async () => {
        const strings = '<si><t>no</t></si><si><r><t>Bolt </t></r><r><rPr><b/></rPr><t xml:space="preserve">M8</t></r>'
            + '<rPh sb="0" eb="1"><t>XX</t></rPh></si><si><t>a_x000D_&#10;b _x005F_x0041_</t></si>';
        assert.equal(await one('rich', '<c r="A1" t="s"><v>1</v></c>', { strings }), 'Bolt M8');
        assert.equal(await one('esc', '<c r="A1" t="s"><v>2</v></c>', { strings }), 'a<br>b _x0041_');
    });

    it('shows booleans, errors and formula strings as stored', async () => {
        assert.equal(await one('b0', '<c r="A1" t="b"><v>0</v></c>'), 'FALSE');
        assert.equal(await one('err', '<c r="A1" t="e"><f>1/0</f><v>#DIV/0!</v></c>'), '#DIV/0!');
        assert.equal(await one('str', '<c r="A1" t="str"><f>A2&amp;"x"</f><v>4 &lt; 5</v></c>'), '4 &lt; 5');
        assert.equal(await one('sum', '<c r="A1"><f>SUM(B1:B9)</f><v>42</v></c>'), '42');
    });

    // stored value, format code or built-in id, what the table shows
    const formats: Array<[string, string | number, string]> = [
        ['0.30000000000000004', 0,                  '0.3'],
        ['8712345678901',       '@',                '8712345678901'],
        ['1234567.891',         4,                  '1,234,567.89'],
        ['0.125',               10,                 '12.50%'],
        ['1234.5',              '_-"€"* #,##0.00_-;-"€"* #,##0.00_-', '€1,234.50'],
        ['1234.5',              '[$€-413] #,##0.00', '€ 1,234.50'],
        ['-3',                  '0;[Red](0)',       '(3)'],
        ['12',                  '0" pcs"',          '12 pcs'],
        ['46086',               'dd-mm-yyyy',       '05-03-2026'],
        ['46086',               15,                 '5-Mar-26'],
        ['46086',               '[$-413]d mmmm yyyy;@', '5 maart 2026'],
        ['46086.5',             'yyyy-mm-dd hh:mm', '2026-03-05 12:00'],
        ['1.5',                 '[h]:mm',           '36:00'],
        // Formats that follow the reader's own system: ISO, whatever this machine is set to.
        ['46086.5',             14,                 '2026-03-05'],
        ['46086.5',             22,                 '2026-03-05 12:00'],
        ['46086',               '[$-F800]dddd, mmmm dd, yyyy', '2026-03-05'],
        ['0.75',                '[$-F400]h:mm:ss AM/PM', '18:00:00'],
        ['46086',               50,                 '2026-03-05'],
        // Not a date a calendar has, and a code no formatter reads: the number itself.
        ['-5',                  'dd-mm-yyyy',       '-5'],
        ['7',                   'garbage[[',        '7'],
        ['7',                   '0'.repeat(300),    '7'],
    ];
    for (const [stored, format, shown] of formats) {
        it(`${stored} as ${String(format).slice(0, 40)} shows ${shown}`, async () => {
            assert.equal(await one('fmt', `<c r="A1" s="1"><v>${stored}</v></c>`, { formats: [format] }), shown);
        });
    }

    it('counts dates from 1904 when the workbook does', async () => {
        assert.equal(await one('mac', '<c r="A1" s="1"><v>44624</v></c>', { formats: ['yyyy-mm-dd'], date1904: true }), '2026-03-05');
    });

    it('warns about formula cells with no stored result, and leaves them blank', async () => {
        book('nocache.xlsx', { sheets: [{ name: 'S', rows:
            rows(['a', 'b'], [1, '<c><f>A2*2</f></c>'], [2, '<c><f>A3*2</f><v></v></c>'], ['x', '<c t="str"><f>""</f><v></v></c>']) }] });
        assert.deepEqual(await table('[!include](nocache.xlsx)'), [['a', 'b'], ['1', ''], ['2', ''], ['x', '']]);
        assert.equal(warningCount(), 1);
    });
});

describe('a workbook cell is text, never markup', () => {
    it('cannot break the table, start code, a tag, attributes, a link or a variable', async () => {
        const hostile = ['a | b', '`rm -rf`', '<b>x</b>', '<script>alert(1)</script>', 'text {.danger}', 'x {colspan=2}',
            '[x](http://example.com)', 'http://example.com', '{{Customer}}', '*bold* _it_ ==mark==', '[!include](parts.xlsx)',
            'multi\nline', 'cr\r    | c', '\\| back', '$x^2$', ':::', '# h'];
        const strings = hostile.map(h => `<si><t xml:space="preserve">${xml(h).replace(/\r/g, '&#13;')}</t></si>`).join('');
        book('hostile.xlsx', { strings, sheets: [{ name: 'S', rows:
            rows(['Kind', 'Value'], ...hostile.map((_, i) => [`k${i}`, `<c t="s"><v>${i}</v></c>`])) }] });
        const html = await render('Intro.\n\n[!include](hostile.xlsx)');
        const got  = cells(html);
        assert.equal(got.length, hostile.length + 1, 'every row is its own row');
        for (const row of got) assert.equal(row.length, 2, JSON.stringify(row));
        hostile.forEach((h, i) => {
            const shown = h.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?|\n/g, '<br>');
            assert.equal(got[i + 1]![1]!.replace(/<br>\s+/, '<br>'), shown.replace(/<br>\s+/, '<br>'));
        });
        const markup = /<table[\s\S]*?<\/table>/.exec(html)![0];
        assert.doesNotMatch(markup, /<(b|script|code|a|em|strong|mark|sub|span)\b/);
        assert.doesNotMatch(markup, /<t[dh]\s/, 'no cell gained an attribute');
        assert.doesNotMatch(html, /<pre/);
        assert.equal(warningCount(), 0);
    });

    it('applies to a cell whose number format holds markup', async () => {
        book('fmtmarkup.xlsx', { formats: ['0"<b>|`"'], sheets: [{ name: 'S', rows: rows(['h'], ['<c s="1"><v>1</v></c>']) }] });
        assert.deepEqual(await table('[!include](fmtmarkup.xlsx)'), [['h'], ['1&lt;b&gt;|`']]);
    });

    it('shows a directive inside a fence at any depth and never runs it', async () => {
        for (const body of [
            '```\n[!include](parts.xlsx#Rates (2)!A1:B2)\n```',
            '- item\n\n  ```\n  [!include](parts.xlsx)\n  ```',
            '10. - ```\n      [!include](parts.xlsx)\n      ```',
            '!!! note\n    ```\n    [!include](parts.xlsx)\n    ```',
        ]) {
            assert.equal(resolveIncludes(body, dir), body);
            assert.doesNotMatch(await render(body), /<table/);
        }
        assert.match(await render('- item\n\n  [!include](parts.xlsx)'), /<table/, 'and outside a fence it runs');
    });
});

describe('[!include] of a workbook — refusals', () => {
    it('refuses .xls and .xlsb, naming .xlsx', () => {
        for (const name of ['old.xls', 'old.xlsb']) {
            fs.writeFileSync(path.join(dir, name), Buffer.from('d0cf11e0a1b11ae1', 'hex'));
            assert.match(refusal(`[!include](${name})`), /save it as \.xlsx/i);
            assert.match(refusal(`[!include](${name}#Sheet1)`), /save it as \.xlsx/i);
        }
    });

    it('names the sheets when the sheet does not exist', () => {
        const warning = refusal('[!include](parts.xlsx#Bil of materials!A1:B2)');
        assert.match(warning, /no sheet "Bil of materials"/);
        assert.match(warning, /"Bill of materials", "Rates \(2\)"/);
        assert.match(refusal('[!include](parts.xlsx#)'), /names no sheet/);
        assert.match(refusal('[!include](parts.xlsx#L2-L3)'), /no sheet "L2-L3"/);
        assert.match(refusal('[!include](parts.xlsx#region=x)'), /no sheet "region=x"/);
    });

    it('refuses a bad range, naming it', () => {
        for (const range of ['A1:', 'A:D', 'A0:B2', 'A1:D20:E30', '1:3', 'AAAA1:B2', 'XFE1:XFE2', 'A1:B1048577', '', 'total'])
            assert.match(refusal(`[!include](parts.xlsx#Bill of materials!${range})`), /not a cell range/, range);
    });

    it('refuses a sheet or a range with nothing in it', () => {
        book('blank.xlsx', { sheets: [{ name: 'S', rows: '<row r="1"><c r="A1"/></row>' }] });
        assert.match(refusal('[!include](blank.xlsx)'), /"S" is empty/);
        assert.match(refusal('[!include](parts.xlsx#Rates (2)!X10:Z20)'), /X10:Z20.*is empty/);
    });

    it('refuses a language title: there is no source to quote', () => {
        assert.match(refusal('[!include](parts.xlsx "xml")'), /language title/);
    });

    it('says a password-protected workbook is encrypted', () => {
        fs.writeFileSync(path.join(dir, 'locked.xlsx'), Buffer.concat([
            Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600), Buffer.from('EncryptedPackage', 'utf16le')]));
        assert.match(refusal('[!include](locked.xlsx)'), /password/);
        fs.writeFileSync(path.join(dir, 'renamed.xlsx'), Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]));
        assert.match(refusal('[!include](renamed.xlsx)'), /old \.xls workbook.*save it as \.xlsx/i);
    });

    it('says a malformed workbook is malformed', () => {
        const good = parts({ sheets: [{ name: 'S', rows: rows(['a']) }] });
        const bytes = fs.readFileSync(FIXTURE);
        const deep = `<worksheet>${'<a>'.repeat(5000)}${'</a>'.repeat(5000)}</worksheet>`;
        const wide = `<worksheet ${Array.from({ length: 5000 }, (_, i) => `a${i}="1"`).join(' ')}/>`;
        const cases: Record<string, string | Uint8Array | Record<string, string | Uint8Array>> = {
            'text.xlsx':    'not a zip',
            'empty.xlsx':   '',
            'cut.xlsx':     bytes.subarray(0, bytes.length / 2),
            'noparts.xlsx': { 'a.txt': 'x' },
            'nosheet.xlsx': { ...good, 'xl/worksheets/sheet1.xml': '' },
            'badxml.xlsx':  { ...good, 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row></sheetData>' },
            'dtd.xlsx':     { ...good, 'xl/worksheets/sheet1.xml': '<!DOCTYPE w [<!ENTITY a "x">]><worksheet>&a;</worksheet>' },
            'utf8.xlsx':    { ...good, 'xl/worksheets/sheet1.xml': new Uint8Array([0x3c, 0x61, 0x3e, 0xff, 0xfe, 0x3c]) },
            'index.xlsx':   { ...good, 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>7</v></c></row></sheetData></worksheet>' },
            'ref.xlsx':     { ...good, 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="??" ><v>7</v></c></row></sheetData></worksheet>' },
            'deep.xlsx':    { ...good, 'xl/worksheets/sheet1.xml': deep },
            'wide-tag.xlsx': { ...good, 'xl/worksheets/sheet1.xml': wide },
        };
        for (const [name, content] of Object.entries(cases)) {
            if (typeof content === 'string' || content instanceof Uint8Array) fs.writeFileSync(path.join(dir, name), content);
            else save(name, content);
            assert.match(refusal(`[!include](${name})`), /not an \.xlsx workbook|malformed/, name);
        }
    });

    it('leaves a missing file to the warning every include has', () => {
        assert.equal(resolveIncludes('[!include](nowhere.xlsx#S)', dir), '[!include](nowhere.xlsx#S)');
        assert.equal(warningCount(), 1);
    });
});

describe('[!include] of a workbook — bounds', () => {
    it('refuses more than 100,000 cells, and takes a range of the same sheet', async () => {
        let many = '';
        for (let r = 1; r <= 25_001; r++) many += `<row r="${r}"><c r="A${r}"><v>1</v></c><c><v>2</v></c><c><v>3</v></c><c><v>4</v></c></row>`;
        book('many.xlsx', { sheets: [{ name: 'S', rows: many }] });
        assert.match(refusal('[!include](many.xlsx)'), /more than 100,000 cells.*range/);
        assert.deepEqual(await table('[!include](many.xlsx#S!A1:B2)'), [['1', '2'], ['1', '2']]);
    });

    it('counts the empty cells a far-flung value spans', () => {
        const scattered = Array.from({ length: 10 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c><c r="XFD${i + 1}"><v>1</v></c></row>`).join('');
        book('sparse.xlsx', { sheets: [{ name: 'S', rows: scattered }] });
        assert.match(refusal('[!include](sparse.xlsx)'), /more than 100,000 cells/);
    });

    it('refuses one long string repeated into a table no machine can hold', () => {
        const refs = Array.from({ length: 5_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join('');
        book('repeat.xlsx', { strings: `<si><t>${'x'.repeat(30_000)}</t></si>`, sheets: [{ name: 'S', rows: refs }] });
        assert.match(refusal('[!include](repeat.xlsx)'), /characters of text/);
    });

    it('refuses more shared strings than Excel files hold', () => {
        book('strings.xlsx', { strings: '<si/>'.repeat(1_000_001), sheets: [{ name: 'S', rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row>' }] });
        assert.match(refusal('[!include](strings.xlsx)'), /shared strings/);
    });

    it('refuses a file over the size limit before reading it', () => {
        const file = path.join(dir, 'huge.xlsx');
        fs.writeFileSync(file, '');
        fs.truncateSync(file, 51 * 1024 * 1024);
        assert.match(refusal('[!include](huge.xlsx)'), /larger than 50 MB/);
        fs.rmSync(file);
    });

    /** A workbook whose sheet inflates to `real` zero bytes and claims to be `claimed` long. */
    function bomb(name: string, real: number, claimed: number): void {
        const packed = zlib.deflateRawSync(Buffer.alloc(real), { level: 9 });
        const file   = save(name, parts({ sheets: [{ name: 'S', rows: '' }] }));
        const zip    = fs.readFileSync(file);
        // Rebuilt by hand, since no zip writer lets a file lie about its size.
        const locals: Buffer[] = [], central: Buffer[] = [];
        let offset = 0;
        const eocd = zip.length - 22;
        let at = zip.readUInt32LE(eocd + 16);
        for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
            const nameLen = zip.readUInt16LE(at + 28), size = zip.readUInt32LE(at + 20), local = zip.readUInt32LE(at + 42);
            const entry = zip.subarray(at + 46, at + 46 + nameLen);
            const isSheet = entry.toString() === 'xl/worksheets/sheet1.xml';
            const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
            const data  = isSheet ? packed : zip.subarray(start, start + size);
            const full  = isSheet ? claimed : zip.readUInt32LE(at + 24);
            const method = isSheet ? 8 : zip.readUInt16LE(at + 10);
            const head = Buffer.alloc(30);
            head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(method, 8);
            head.writeUInt32LE(data.length, 18); head.writeUInt32LE(full, 22); head.writeUInt16LE(nameLen, 26);
            const dirEntry = Buffer.alloc(46);
            dirEntry.writeUInt32LE(0x02014b50, 0); dirEntry.writeUInt16LE(method, 10);
            dirEntry.writeUInt32LE(data.length, 20); dirEntry.writeUInt32LE(full, 24);
            dirEntry.writeUInt16LE(nameLen, 28); dirEntry.writeUInt32LE(offset, 42);
            locals.push(head, entry, data); central.push(dirEntry, entry);
            offset += 30 + nameLen + data.length;
            at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
        }
        const dirBytes = Buffer.concat(central);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
        end.writeUInt32LE(dirBytes.length, 12); end.writeUInt32LE(offset, 16);
        fs.writeFileSync(file, Buffer.concat([...locals, dirBytes, end]));
    }

    it('refuses a zip bomb by its declared size, without inflating it', () => {
        bomb('bomb.xlsx', 300_000_000, 300_000_000);
        assert.ok(fs.statSync(path.join(dir, 'bomb.xlsx')).size < 1_000_000);
        const before = process.memoryUsage().arrayBuffers;
        assert.match(refusal('[!include](bomb.xlsx)'), /too large/);
        assert.ok(process.memoryUsage().arrayBuffers - before < 50_000_000);
    });

    it('holds a zip bomb that lies about its size to the size it claims', () => {
        bomb('liar.xlsx', 300_000_000, 1000);
        const before = process.memoryUsage().arrayBuffers;
        assert.match(refusal('[!include](liar.xlsx)'), /malformed/);
        assert.ok(process.memoryUsage().arrayBuffers - before < 50_000_000);
    });
});
