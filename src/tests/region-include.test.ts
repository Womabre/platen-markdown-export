import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { resolveIncludes, convertMarkdownToHtml } from '../markdown';
import { resetWarnings, warningCount } from '../logger';
import type { IncludedDocument } from '../types';

let dir: string;
const write = (name: string, lines: string[] | string, eol = '\n'): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof lines === 'string' ? lines : lines.join(eol) + eol);
    return file;
};

/** Runs `fn` and returns the warnings it raised; they go to stderr (`logger.ts`). */
function warningsOf(fn: () => void): string[] {
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try { fn(); } finally { console.error = original; }
    return lines.filter(l => l.includes('WARNING'));
}

/** The one WARNING an include raised, checking that it raised one and stayed as written. */
function refusal(directive: string): string {
    let out = '';
    const warnings = warningsOf(() => { out = resolveIncludes(directive, dir); });
    assert.equal(out, directive, 'the directive stays as written and nothing is included');
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    return warnings[0]!;
}

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-region-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { resetWarnings(); });

describe('[!include] of a region — marker styles', () => {
    // file name, opening marker, closing marker
    const styles: Array<[string, string, string]> = [
        ['a.ts',    '//#region setup',             '//#endregion'],
        ['b.ts',    '    // #region setup',        '    // #endregion setup'],
        ['a.py',    '# region setup',              '# endregion'],
        ['a.ps1',   '#region setup',               '#endregion'],
        ['a.sh',    '# #region setup',             '# #endregion'],
        ['a.sql',   '-- #region setup',            '-- #endregion'],
        ['a.lua',   '--#region setup',             '--#endregion'],
        ['a.html',  '<!-- #region setup -->',      '<!-- #endregion -->'],
        ['a.xml',   '<!--#region setup-->',        '<!--#endregion setup-->'],
        ['a.cpp',   '#pragma region setup',        '#pragma endregion'],
        ['a.css',   '/* #region setup */',         '/* #endregion */'],
        ['a.vb',    '#Region "setup"',             '#End Region'],
        ['a.ini',   '; #region setup',             '; #endregion'],
        ['a.bat',   'REM #region setup',           'REM #endregion'],
    ];
    for (const [name, open, close] of styles) {
        it(`${name}: ${open.trim()}`, () => {
            write(name, ['before', open, 'inside one', 'inside two', close, 'after']);
            const out = resolveIncludes(`[!include](${name}#region=setup)`, dir);
            assert.match(out, /^```\S*\ninside one\ninside two\n```$/);
            assert.equal(warningCount(), 0);
        });
    }

    it('reads a CRLF file and one that opens with a byte-order mark', () => {
        write('crlf.cs', ['\uFEFF#region setup', 'x();', '#endregion', 'y();'], '\r\n');
        const out = resolveIncludes('[!include](crlf.cs#region=setup)', dir);
        assert.equal(out.replace(/\r/g, ''), '```csharp\nx();\n```');
    });

    it('takes a name with spaces and punctuation', () => {
        write('named.ts', ["//#region Don't panic (v2)", 'calm();', '//#endregion']);
        assert.equal(resolveIncludes("[!include](named.ts#region=Don't panic (v2))", dir), '```typescript\ncalm();\n```');
    });

    it('does not take an ordinary comment for a marker', () => {
        write('prose.py', ['# region setup', '# regional settings', '# Region of interest', 'x = 1', '# endregion']);
        assert.equal(resolveIncludes('[!include](prose.py#region=setup)', dir),
            '```python\n# regional settings\n# Region of interest\nx = 1\n```');
    });
});

describe('[!include] of a region — the excerpt', () => {
    it('drops the marker lines of nested regions and keeps their content', () => {
        write('nested.ts', [
            '//#region outer', 'a();', '//#region inner', 'b();', '//#endregion', 'c();', '//#endregion', 'd();',
        ]);
        assert.equal(resolveIncludes('[!include](nested.ts#region=outer)', dir), '```typescript\na();\nb();\nc();\n```');
        assert.equal(resolveIncludes('[!include](nested.ts#region=inner)', dir), '```typescript\nb();\n```');
    });

    it('drops the indentation every line shares, and only that', () => {
        write('indent.ts', [
            'class A {', '    //#region setup', '    run() {', '', '        go();', '    }', '    //#endregion', '}',
        ]);
        assert.equal(resolveIncludes('[!include](indent.ts#region=setup)', dir),
            '```typescript\nrun() {\n\n    go();\n}\n```');
    });

    it('keeps the indentation of lines that share none', () => {
        write('mixed.py', ['# region setup', '\tif x:', '    y()', '# endregion']);
        assert.equal(resolveIncludes('[!include](mixed.py#region=setup)', dir), '```python\n\tif x:\n    y()\n```');
    });

    it('takes a language title', () => {
        write('Main.config', ['<a>', '<!-- #region db -->', '  <b/>', '<!-- #endregion -->', '</a>']);
        assert.equal(resolveIncludes('[!include](Main.config#region=db "xml")', dir), '```xml\n<b/>\n```');
    });

    it('records the file as a dependency, also when the region is missing', () => {
        const file = write('dep.ts', ['//#region a', 'x', '//#endregion']);
        for (const name of ['a', 'gone']) {
            const deps = new Set<string>();
            resolveIncludes(`[!include](dep.ts#region=${name})`, dir, new Set(), 0, deps);
            assert.ok(deps.has(file), name);
        }
    });

    it('keeps the header line of a data file', () => {
        write('rows.csv', ['Name,Qty', 'a,1', '# #region metric', 'M8,2', '# #endregion', 'b,3']);
        assert.match(resolveIncludes('[!include](rows.csv#region=metric)', dir),
            /\| Name \| Qty \|\n\| --- \| ---: \|\n\| M8 \| 2 \|/);
    });

    it('does not take the leading tab of a .tsv row for indentation', () => {
        write('rows.tsv', ['A\tB', '# #region gaps', '\t1', '\t2', '# #endregion']);
        assert.match(resolveIncludes('[!include](rows.tsv#region=gaps)', dir), /\|  \| 1 \|\n\|  \| 2 \|/);
    });
});

describe('[!include] of a region — Markdown', () => {
    it('splices the region inline, without a page break or a register entry', () => {
        write('part.md', ['---', 'Title: P', 'Revision: B', '---', '# Part', '', '<!-- #region safety -->',
            '## Safety', '', 'Wear *gloves*.', '<!-- #endregion -->', '', 'Rest.']);
        const documents: IncludedDocument[] = [];
        const out = resolveIncludes('[!include](part.md#region=safety)', dir, new Set(), 0, undefined, documents);
        assert.equal(out, '## Safety\n\nWear *gloves*.');
        assert.deepEqual(documents, []);
    });

    it('does not take a heading or a marker shown in a code block for a marker', () => {
        write('howto.md', [
            '<!-- #region howto -->', '# region setup', '', '```ts', '//#region demo', 'x();', '//#endregion',
            '<!-- #endregion -->', '```', 'End.', '<!-- #endregion -->',
        ]);
        assert.equal(resolveIncludes('[!include](howto.md#region=howto)', dir),
            '# region setup\n\n```ts\n//#region demo\nx();\n//#endregion\n<!-- #endregion -->\n```\nEnd.');
        assert.match(refusal('[!include](howto.md#region=demo)'), /howto/);
    });

    it('runs the includes inside the region, relative to its own file', () => {
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        write('sub/leaf.ts', ['leaf();']);
        write('sub/book.md', ['<!-- #region r -->', '[!include](leaf.ts)', '<!-- #endregion -->']);
        assert.equal(resolveIncludes('[!include](sub/book.md#region=r)', dir), '```typescript\nleaf();\n```');
    });
});

describe('[!include] of a region — refusals', () => {
    it('names the regions the file has when the name is misspelt, and includes nothing', () => {
        write('names.ts', ['SECRET', '//#region setup', 'a', '//#endregion', '//#region teardown', 'b', '//#endregion']);
        const warning = refusal('[!include](names.ts#region=setpu)');
        assert.match(warning, /"setpu"/);
        assert.match(warning, /"setup", "teardown"/);
    });

    it('says so when the file has no regions', () => {
        write('none.ts', ['x']);
        assert.match(refusal('[!include](none.ts#region=setup)'), /no named regions/);
    });

    it('refuses a region that is never closed', () => {
        write('open.ts', ['//#region setup', 'x', 'y']);
        assert.match(refusal('[!include](open.ts#region=setup)'), /never closed/);
    });

    it('refuses an empty region and an empty name', () => {
        write('void.ts', ['//#region setup', '', '//#endregion']);
        assert.match(refusal('[!include](void.ts#region=setup)'), /empty/);
        assert.match(refusal('[!include](void.ts#region=)'), /"setup"/);
    });

    it('takes the first of two regions with one name, and warns', () => {
        write('twice.ts', ['//#region x', 'a', '//#endregion', '//#region x', 'b', '//#endregion']);
        let out = '';
        const lines = warningsOf(() => { out = resolveIncludes('[!include](twice.ts#region=x)', dir); });
        assert.equal(out, '```typescript\na\n```');
        assert.ok(lines.some(l => /2 regions named "x"/.test(l)), lines.join('\n'));
    });

    it('shows a directive inside a fence at any depth and never runs it', async () => {
        write('f.ts', ['//#region x', 'SPLICED', '//#endregion']);
        for (const body of [
            '```\n[!include](f.ts#region=x)\n```',
            '- item\n\n  ```\n  [!include](f.ts#region=x)\n  ```',
            '10. - ```\n      [!include](f.ts#region=x)\n      ```',
            '!!! note\n    ```\n    [!include](f.ts#region=x)\n    ```',
        ]) {
            assert.equal(resolveIncludes(body, dir), body);
            const html = await convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\nTitle: T\n---\n\n${body}\n`);
            assert.doesNotMatch(html, /SPLICED/);
            assert.match(html, /\[!include\]/);
        }
        const run = await convertMarkdownToHtml(path.join(dir, 'doc.md'), '---\nTitle: T\n---\n\n[!include](f.ts#region=x)\n');
        assert.match(run, /SPLICED/, 'and outside a fence it runs');
    });
});
