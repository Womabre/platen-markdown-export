import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { buildUncontrolledCopyCss } from '../uncontrolled-copy';
import { extractFrontmatter } from '../frontmatter';
import { convertMarkdownToHtml } from '../markdown';
import { buildHtmlPipeline, buildHtmlExportPipeline } from '../index';
import { setActiveTheme } from '../theme';
import { resetWarnings, warningCount, setQuiet } from '../logger';

// The line carries the export date, so the code is handed a clock and these
// tests give the same answer on any day.
const NOW = new Date(2030, 5, 5, 23, 45);   // 5 June 2030, late in the local evening

let dir: string;
before(() => {
    setQuiet(true);
    setActiveTheme('default');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-uncontrolled-'));
});
after(() => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });

const frontmatter = (extra: string) =>
    extractFrontmatter(path.join(dir, 'x.md'), `---\nTitle: T\n${extra}\n---\n`);

/** The text WeasyPrint prints: the `content` string of the margin box, CSS escapes undone. */
function printed(css: string): string {
    const m = /content: "((?:[^"\\\n]|\\.)*)";/.exec(css);
    assert.ok(m, `no content string in ${css}`);
    return m[1].replace(/\\([0-9a-f]{1,6}) ?|\\(.)/gi,
        (_all, hex: string | undefined, ch: string) => hex ? String.fromCodePoint(parseInt(hex, 16)) : ch);
}

const css = (value: true | string | null, lang = 'en', margins: string | null = null,
    pageSize: string | null = null, orientation: 'portrait' | 'landscape' = 'portrait'): string =>
    buildUncontrolledCopyCss(value, lang, { pageSize, margins, orientation }, NOW);

describe('Uncontrolled Copy in the frontmatter', () => {
    for (const value of ['true', 'yes', '"on"', '1']) {
        it(`${value} asks for the standard phrase`, () => {
            assert.equal(frontmatter(`Uncontrolled Copy: ${value}`).uncontrolledCopy, true);
        });
    }

    for (const line of ['Title2: x', 'Uncontrolled Copy: false', 'Uncontrolled Copy: no', 'Uncontrolled Copy: "off"',
        'Uncontrolled Copy: 0', 'Uncontrolled Copy:', 'Uncontrolled Copy: "  "']) {
        it(`is off for: ${line}`, () => {
            assert.equal(frontmatter(line).uncontrolledCopy, null);
        });
    }

    it('takes a string as the phrase, on one line, whatever the key casing', () => {
        assert.equal(frontmatter('uncontrolled copy: Printed copies are not maintained').uncontrolledCopy,
            'Printed copies are not maintained');
        assert.equal(frontmatter('Uncontrolled Copy: |\n    Do not\n    rely on paper').uncontrolledCopy,
            'Do not rely on paper');
    });

    it('warns for a list or a mapping and prints nothing', () => {
        for (const value of ['[a, b]', '{ a: b }']) {
            resetWarnings();
            assert.equal(frontmatter(`Uncontrolled Copy: ${value}`).uncontrolledCopy, null);
            assert.equal(warningCount(), 1);
        }
    });
});

describe('the margin line', () => {
    it('is nothing at all when the key is off', () => {
        assert.equal(css(null), '');
    });

    const PHRASES: Array<[string, string]> = [
        ['en',    'Uncontrolled copy - exported 2030-06-05'],
        ['nl',    'Niet-beheerste kopie - geëxporteerd op 2030-06-05'],
        ['de',    'Nicht gelenkte Kopie - exportiert am 2030-06-05'],
        ['fr',    'Copie non maîtrisée - exportée le 2030-06-05'],
        ['es',    'Copia no controlada - exportada el 2030-06-05'],
        ['nl-BE', 'Niet-beheerste kopie - geëxporteerd op 2030-06-05'],
        ['sv',    'Uncontrolled copy - exported 2030-06-05'],
    ];
    for (const [lang, line] of PHRASES) {
        it(`follows Lang ${lang}`, () => {
            assert.equal(printed(css(true, lang)), line);
        });
    }

    it('replaces the phrase with a string and keeps the dated part in the document language', () => {
        assert.equal(printed(css('Alleen ter informatie', 'nl')),
            'Alleen ter informatie - geëxporteerd op 2030-06-05');
    });

    it('keeps the text text: quotes, backslashes and a closing style tag cannot break out', () => {
        const hostile = 'a "b" \\ c\f} </style><script>x</script>';
        const out = css(hostile);
        assert.equal((out.match(/<\/style>/g) ?? []).length, 1, 'only the block\'s own closing tag');
        assert.ok(!out.includes('<script'), out);
        assert.equal(printed(out), 'a "b" \\ c } </style><script>x</script> - exported 2030-06-05');
    });

    it('stands vertically in the right margin, and not on the cover', () => {
        const out = css(true);
        assert.match(out, /@right-middle \{[\s\S]*?transform: rotate\(-90deg\);/);
        assert.match(out, /@page cover \{ @right-middle \{ content: none; \} \}/);
        assert.doesNotMatch(out, /#[0-9a-f]{3,8}\b/i, 'no hex colour');
    });

    // WeasyPrint lays a line that is wider than its box out from the box's left
    // edge, so the box is made wider than any line and centred on the margin.
    for (const [margins, offset] of [
        [null, '-115mm'], ['6mm', '-122mm'], ['20mm 30mm', '-110mm'], ['10mm 2cm 30mm', '-115mm'], ['1cm 1in 1cm 3cm', '-112.3mm'],
    ] as Array<[string | null, string]>) {
        it(`centres on the right margin of Margins ${margins ?? '(default)'}`, () => {
            const out = css(true, 'en', margins);
            assert.ok(out.includes(`width: 250mm; margin-left: ${offset}; margin-right: ${offset};`), out);
        });
    }

    it('warns when the right margin is too narrow to print in', () => {
        resetWarnings();
        css(true, 'en', '2cm 3mm');
        assert.equal(warningCount(), 1);
        resetWarnings();
        css(true, 'en', '2cm 4mm');
        assert.equal(warningCount(), 0);
    });

    // One line up the side, so it has to be shorter than the sheet is high.
    for (const [chars, size, orientation, warnings] of [
        [180, null, 'portrait', 0], [200, null, 'portrait', 1], [180, null, 'landscape', 1],
        [100, 'A5', 'portrait', 0], [140, 'A5', 'portrait', 1],
    ] as Array<[number, string | null, 'portrait' | 'landscape', number]>) {
        it(`warns ${warnings ? '' : 'not '}for a ${chars} character phrase on ${size ?? 'A4'} ${orientation}`, () => {
            resetWarnings();
            css('x'.repeat(chars), 'en', null, size, orientation);
            assert.equal(warningCount(), warnings);
        });
    }

    it('takes a margin box that no shipped theme uses', () => {
        const themes = path.join(__dirname, '..', '..', 'themes');
        for (const name of fs.readdirSync(themes)) {
            const folder = path.join(themes, name, 'css');
            if (!fs.existsSync(folder)) continue;
            for (const file of fs.readdirSync(folder))
                assert.doesNotMatch(fs.readFileSync(path.join(folder, file), 'utf8'), /@right-middle/, `${name}/${file}`);
        }
    });
});

describe('in the pipelines', () => {
    const build = async (extra: string, format: 'pdf' | 'html'): Promise<string> => {
        const file = path.join(dir, 'doc.md');
        const source = `---\nTitle: T\n${extra}\n---\n\n## One\n\nText.\n`;
        const fm = extractFrontmatter(file, source);
        const body = await convertMarkdownToHtml(file, source, fm);
        return format === 'pdf'
            ? buildHtmlPipeline(body, file, null, fm, Promise.resolve(null), Promise.resolve(''), undefined, NOW)
            : buildHtmlExportPipeline(body, file, null, fm);
    };

    it('reaches the document WeasyPrint is given', async () => {
        const html = await build('Uncontrolled Copy: true\nLang: nl\nMargins: 6mm', 'pdf');
        assert.match(html, /content: "Niet-beheerste kopie - geëxporteerd op 2030-06-05";/);
        assert.match(html, /margin-left: -122mm;/);
    });

    it('adds that one block and changes nothing else, margins included', async () => {
        const off = await build('Status: Draft', 'pdf');
        const on  = await build('Status: Draft\nUncontrolled Copy: true', 'pdf');
        const block = css(true) + '\n';
        assert.ok(on.includes(block), 'the block is in the head');
        assert.equal(on.replace(block, ''), off);
        assert.doesNotMatch(off, /right-middle/);
    });

    it('is left out of the HTML export', async () => {
        const html = await build('Uncontrolled Copy: true', 'html');
        assert.doesNotMatch(html, /right-middle|Uncontrolled copy/);
    });
});
