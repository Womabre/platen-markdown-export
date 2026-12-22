import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { parseDelimited, sniffDelimiter, escapeCell, tableFromDelimited, sliceDataLines,
         readVariablesFile } from '../data-includes';
import { resolveIncludes, convertMarkdownToHtml } from '../markdown';
import { extractFrontmatter } from '../frontmatter';
import { resetWarnings, warningCount } from '../logger';

let dir: string;
const write = (name: string, text: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return file;
};

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-data-includes-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Renders a document body the way an export does, from a file in the temp dir. */
async function render(body: string): Promise<string> {
    return convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\nTitle: T\n---\n\n${body}\n`);
}

/** The text of every cell of the first table, row by row. */
function cells(html: string): string[][] {
    const table = /<table[\s\S]*?<\/table>/.exec(html)?.[0] ?? '';
    return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(row =>
        [...row[1]!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(c => c[1]!));
}

describe('parseDelimited', () => {
    it('reads quoted fields, embedded delimiters, doubled quotes and line breaks', () => {
        assert.deepEqual(
            parseDelimited('a,b\n"x, y","say ""hi"""\n"two\nlines",z\n', ','),
            [['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', 'z']]);
    });

    it('treats a quote inside an unquoted field as an ordinary character', () => {
        assert.deepEqual(parseDelimited('size\n3" pipe\n', ','), [['size'], ['3" pipe']]);
    });

    it('drops a byte-order mark, accepts CRLF and skips empty records', () => {
        assert.deepEqual(parseDelimited('\uFEFFa;b\r\n\r\n1;2\r\n', ';'), [['a', 'b'], ['1', '2']]);
    });

    it('keeps the last record when the file does not end on a line break', () => {
        assert.deepEqual(parseDelimited('a\tb\n1\t2', '\t'), [['a', 'b'], ['1', '2']]);
    });
});

describe('sniffDelimiter', () => {
    it('picks the semicolon Excel writes where the comma is the decimal separator', () => {
        assert.equal(sniffDelimiter('Artikel;Prijs\nM8;0,12\n'), ';');
    });

    it('ignores delimiters inside quotes and defaults to the comma', () => {
        assert.equal(sniffDelimiter('"a;b;c",d\n'), ',');
        assert.equal(sniffDelimiter('single\n'), ',');
    });
});

describe('tableFromDelimited', () => {
    it('makes the first record the header and right-aligns a numeric column', () => {
        const table = tableFromDelimited('Part,Qty\nBolt,12\nNut,1.5\n', ',')!;
        assert.equal(table.rows, 2);
        assert.equal(table.markdown, '| Part | Qty |\n| --- | ---: |\n| Bolt | 12 |\n| Nut | 1\\.5 |');
    });

    it('pads a short row to the widest record', () => {
        assert.match(tableFromDelimited('a,b,c\n1\n', ',')!.markdown, /\| 1 \|  \|  \|$/);
    });

    it('returns null for a file with no records', () => {
        assert.equal(tableFromDelimited('\n\n', ','), null);
    });
});

describe('sliceDataLines', () => {
    it('keeps the header line in front of the selected lines', () => {
        assert.equal(sliceDataLines('h\nr1\nr2\nr3\n', { from: 3, to: 4 }), 'h\nr2\nr3');
    });

    it('does not repeat the header when the range starts at it', () => {
        assert.equal(sliceDataLines('h\nr1\nr2\n', { from: 1, to: 2 }), 'h\nr1');
    });
});

describe('[!include] of a data file', () => {
    it('renders a comma-separated file as a table whose rows match the file', async () => {
        write('parts.csv', 'Part,Description,Qty\nB-8,"Bolt, M8",12\nN-8,Nut M8,12\n');
        const html = await render('[!include](parts.csv)');
        assert.deepEqual(cells(html), [
            ['Part', 'Description', 'Qty'], ['B-8', 'Bolt, M8', '12'], ['N-8', 'Nut M8', '12'],
        ]);
    });

    it('reads a semicolon-separated .csv and a .tsv the same way', async () => {
        write('nl.csv', 'Artikel;Prijs\nM8;0,12\n');
        write('t.tsv', 'A\tB\n1\t2\n');
        assert.deepEqual(cells(await render('[!include](nl.csv)')), [['Artikel', 'Prijs'], ['M8', '0,12']]);
        assert.deepEqual(cells(await render('[!include](t.tsv)')),  [['A', 'B'], ['1', '2']]);
    });

    it('takes a line range and keeps the header', async () => {
        write('rows.csv', 'Name\none\ntwo\nthree\n');
        assert.deepEqual(cells(await render('[!include](rows.csv#L3-L4)')), [['Name'], ['two'], ['three']]);
    });

    it('quotes the file as code when a language title is given', () => {
        write('raw.csv', 'a,b\n1,2\n');
        const out = resolveIncludes('[!include](raw.csv "csv")', dir);
        assert.match(out, /^```csv\na,b\n1,2\n```$/);
    });

    it('takes a caption from the Table: line under the directive', async () => {
        write('cap.csv', 'a\n1\n');
        const out = resolveIncludes('[!include](cap.csv)\nTable: Parts\n', dir);
        // A blank line after the table, so the caption is its own paragraph.
        assert.match(out, /\| 1 \|\n\nTable: Parts/);
    });

    it('records the file as a dependency of the export', () => {
        const file = write('dep.csv', 'a\n1\n');
        const deps = new Set<string>();
        resolveIncludes('[!include](dep.csv)', dir, new Set(), 0, deps);
        assert.ok(deps.has(file));
    });

    it('warns and leaves the directive for a file with no rows', () => {
        write('empty.csv', '\n');
        resetWarnings();
        assert.equal(resolveIncludes('[!include](empty.csv)', dir), '[!include](empty.csv)');
        assert.equal(warningCount(), 1);
    });
});

describe('a data cell is text, never markup', () => {
    it('escapes every ASCII punctuation character and turns a line break into <br>', () => {
        assert.equal(escapeCell(' a|b `c` '), 'a\\|b \\`c\\`');
        assert.equal(escapeCell('two\nlines'), 'two<br>lines');
        assert.equal(escapeCell('two\r\nlines'), 'two<br>lines');
        assert.equal(escapeCell('two\rlines'), 'two<br>lines', 'a lone CR ends a line in markdown-it');
    });

    it('keeps a cell with a lone carriage return in its own row', async () => {
        // markdown-it reads a bare CR as a line break, so an unescaped one ends
        // the row, and four spaces after it would start a code block.
        write('cr.csv', 'Kind,Value\n"a\rb    | c",x\n"p\r    q",y\nlast,z\n');
        const html = await render('Intro.\n\n[!include](cr.csv)');
        const rows = cells(html);
        assert.equal(rows.length, 4, `four records, four rows: ${JSON.stringify(rows)}`);
        for (const row of rows) assert.equal(row.length, 2, JSON.stringify(row));
        assert.equal(rows[1]![0], 'a<br>b    | c');
        assert.match(rows[2]![0]!, /^p<br>\s*q$/);
        assert.doesNotMatch(html, /<pre/);
    });

    it('renders a file with a very large number of rows', () => {
        const text = `a,b\n${'1,2\n'.repeat(200_000)}`;
        assert.equal(tableFromDelimited(text, ',')!.rows, 200_000);
    });

    it('cannot break the table, start code, a tag, attributes, a link or a variable', async () => {
        write('hostile.csv', [
            'Kind,Value',
            'pipe,a | b',
            'code,`rm -rf`',
            'tag,<script>alert(1)</script>',
            'attrs,text {.danger}',
            'span,x {colspan=2}',
            'link,[x](http://example.com)',
            'variable,{{Customer}}',
            'emphasis,*bold* _it_ ==mark== ~sub~',
            '"multi\nline",ok',
        ].join('\n'));
        resetWarnings();
        const html = await render('[!include](hostile.csv)');
        const rows = cells(html);

        assert.equal(rows.length, 10, 'every record is its own row');
        for (const row of rows) assert.equal(row.length, 2, `two cells: ${JSON.stringify(row)}`);
        assert.equal(rows[1]![1], 'a | b');
        assert.equal(rows[2]![1], '`rm -rf`');
        assert.equal(rows[3]![1], '&lt;script&gt;alert(1)&lt;/script&gt;');
        assert.equal(rows[4]![1], 'text {.danger}');
        assert.equal(rows[5]![1], 'x {colspan=2}');
        assert.equal(rows[6]![1], '[x](http://example.com)');
        assert.equal(rows[7]![1], '{{Customer}}');
        assert.equal(rows[8]![1], '*bold* _it_ ==mark== ~sub~');
        assert.equal(rows[9]![0], 'multi<br>line');

        const table = /<table[\s\S]*?<\/table>/.exec(html)![0];
        assert.doesNotMatch(table, /<(script|code|a|em|strong|mark|sub)\b/);
        // No cell gained an attribute: the braces stayed text.
        assert.doesNotMatch(table, /<t[dh]\s/);
        // A `{{Name}}` in data is not a placeholder, so it is not reported as one.
        assert.equal(warningCount(), 0);
    });
});

describe('Variables File', () => {
    const doc = (frontmatter: string): string => `---\nTitle: T\n${frontmatter}\n---\n\nFor {{Customer}} in {{City}}.\n`;

    it('loads names from a YAML file', async () => {
        write('vars.yaml', 'Customer: Acme\nCity: Borne\n');
        const html = await convertMarkdownToHtml(path.join(dir, 'doc.md'), doc('Variables File: vars.yaml'));
        assert.match(html, /For Acme in Borne\./);
    });

    it('loads names from a JSON file', async () => {
        write('vars.json', JSON.stringify({ Customer: 'Globex', City: 'Holten' }));
        const html = await convertMarkdownToHtml(path.join(dir, 'doc.md'), doc('Variables File: vars.json'));
        assert.match(html, /For Globex in Holten\./);
    });

    it("lets the document's own Variables win, name by name", () => {
        write('shared.yaml', 'Customer: Acme\nCity: Borne\n');
        const fm = extractFrontmatter(path.join(dir, 'doc.md'),
            doc('Variables File: shared.yaml\nVariables:\n    City: Enschede'));
        assert.deepEqual(fm.variables, { Customer: 'Acme', City: 'Enschede' });
    });

    it('reports the file as an absolute path, for the watch loop', () => {
        const file = write('watched.yaml', 'A: 1\n');
        const fm = extractFrontmatter(path.join(dir, 'doc.md'), doc('Variables File: watched.yaml'));
        assert.equal(fm.variablesFile, file);
    });

    it('warns about a missing file and leaves the placeholders to be reported', () => {
        resetWarnings();
        const fm = extractFrontmatter(path.join(dir, 'doc.md'), doc('Variables File: nowhere.yaml'));
        assert.deepEqual(fm.variables, {});
        assert.equal(fm.variablesFile, null);
        assert.equal(warningCount(), 1);
    });

    it('warns about a file that does not hold a mapping, and still watches it', () => {
        const file = write('list.json', '[1, 2]');
        resetWarnings();
        const fm = extractFrontmatter(path.join(dir, 'doc.md'), doc('Variables File: list.json'));
        assert.deepEqual(fm.variables, {});
        assert.equal(fm.variablesFile, file);
        assert.equal(warningCount(), 1);
    });

    it('reads a YAML file that opens with the document marker', () => {
        // Wrapped as frontmatter unchanged, the leading `---` reads as the END of
        // the block: an empty mapping and every placeholder shipped as written.
        assert.deepEqual(readVariablesFile(write('marker.yaml', '---\nCustomer: Acme\nCity: Borne\n')),
            { Customer: 'Acme', City: 'Borne' });
        assert.deepEqual(readVariablesFile(write('markers.yaml', '---\r\nCustomer: Acme\r\n...\r\n\r\n')),
            { Customer: 'Acme' });
        assert.deepEqual(readVariablesFile(write('closed.yaml', '# shared\nCustomer: Acme\n---\n')),
            { Customer: 'Acme' });
    });

    it('refuses a file that holds a second YAML document, instead of reading half of it', () => {
        assert.throws(() => readVariablesFile(write('two.yaml', 'Customer: Acme\n---\nCity: Borne\n')),
            /more than one YAML document/);
    });

    it('keeps a value that merely contains dashes', () => {
        assert.deepEqual(readVariablesFile(write('dashes.yaml', 'Rule: "---"\nNote: a --- b\n')),
            { Rule: '---', Note: 'a --- b' });
    });

    it('warns about a file that holds no value, so --strict refuses the export', () => {
        const file = write('empty.yaml', '# nothing yet\n');
        resetWarnings();
        const fm = extractFrontmatter(path.join(dir, 'doc.md'), doc('Variables File: empty.yaml'));
        assert.deepEqual(fm.variables, {});
        assert.equal(fm.variablesFile, file);
        assert.equal(warningCount(), 1);
    });

    it('refuses a list or a scalar as the file content', () => {
        assert.throws(() => readVariablesFile(write('scalar.yaml', 'just text\n')), /mapping/);
    });

    it('is null when the document names no file', () => {
        assert.equal(extractFrontmatter(path.join(dir, 'doc.md'), doc('Lang: en')).variablesFile, null);
    });
});
