import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { extractFrontmatter } from '../frontmatter';
import { injectDocumentMetadata } from '../html';
import { convertMarkdownToHtml } from '../markdown';
import { buildHtmlPipeline, main } from '../index';
import { setActiveTheme } from '../theme';
import { attrOf, findTags } from '../attributes';
import { resetWarnings, warningCount, setQuiet } from '../logger';

let dir: string;
before(() => {
    setQuiet(true);
    setActiveTheme('default');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-metadata-'));
});
after(() => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });

const frontmatter = (extra: string) =>
    extractFrontmatter(path.join(dir, 'x.md'), `---\nTitle: T\n${extra}\n---\n`);

/** The `content` of every `<meta name="…">` in a document, as written in the source. */
const metas = (html: string, name: string): string[] => findTags(html, 'meta')
    .filter(tag => attrOf(tag, 'name') === name)
    .map(tag => attrOf(tag, 'content') ?? '');

describe('Keywords in the frontmatter', () => {
    it('reads a list and a comma-separated string alike', () => {
        const expected = ['pump station', 'maintenance', '2026'];
        assert.deepEqual(frontmatter('Keywords: [pump station, maintenance, 2026]').keywords, expected);
        assert.deepEqual(frontmatter('keywords: " pump station,maintenance , 2026,"').keywords, expected);
    });

    it('drops empty and repeated entries, and splits an entry at its commas as a PDF would', () => {
        assert.deepEqual(frontmatter('Keywords: [a, "", "b, c", a, ~]').keywords, ['a', 'b', 'c']);
    });

    it('is empty without the key, and reads an unquoted date as it was written', () => {
        assert.deepEqual(frontmatter('Status: x').keywords, []);
        assert.deepEqual(frontmatter('Keywords:').keywords, []);
        assert.deepEqual(frontmatter('Keywords: [2026-01-31]').keywords, ['2026-01-31']);
    });

    it('warns for a mapping, and for a mapping inside the list', () => {
        for (const [value, left] of [['{ a: b }', []], ['true', []], ['[a, { b: c }]', ['a']]] as Array<[string, string[]]>) {
            resetWarnings();
            assert.deepEqual(frontmatter(`Keywords: ${value}`).keywords, left, value);
            assert.equal(warningCount(), 1, value);
        }
    });
});

describe('Subject in the frontmatter', () => {
    it('reads one line of text', () => {
        assert.equal(frontmatter('Subject: |\n    Care of\n    pumps').subject, 'Care of pumps');
        assert.equal(frontmatter('Subject: 2026-01-31').subject, '2026-01-31');
        assert.equal(frontmatter('Subject: "  "').subject, null);
        assert.equal(frontmatter('Status: x').subject, null);
    });

    it('warns for a list or a mapping', () => {
        for (const value of ['[a, b]', '{ a: b }']) {
            resetWarnings();
            assert.equal(frontmatter(`Subject: ${value}`).subject, null);
            assert.equal(warningCount(), 1);
        }
    });
});

describe('the meta tags', () => {
    const doc = '<!DOCTYPE html><html><head></head><body></body></html>';

    it('are keywords and description, the names WeasyPrint writes to the PDF', () => {
        const html = injectDocumentMetadata(doc, { keywords: ['a', 'b'], subject: 'About pumps' });
        assert.deepEqual(metas(html, 'keywords'), ['a, b']);
        assert.deepEqual(metas(html, 'description'), ['About pumps']);
    });

    it('keep the text text', () => {
        const hostile = 'a "b" \'c\' & <script> $& name=x';
        const html = injectDocumentMetadata(doc, { keywords: [hostile], subject: hostile });
        const escaped = 'a &quot;b&quot; \'c\' &amp; &lt;script&gt; $&amp; name=x';
        assert.deepEqual(metas(html, 'keywords'), [escaped]);
        assert.deepEqual(metas(html, 'description'), [escaped]);
        assert.ok(!html.includes('<script'), html);
    });

    it('are not there without a value', () => {
        assert.equal(injectDocumentMetadata(doc, { keywords: [], subject: null }), doc);
    });

    it('leave a document that declares its own as it is', () => {
        const own = "<html><head><meta name='Keywords' content=x><meta content=y name=description></head><body></body></html>";
        assert.equal(injectDocumentMetadata(own, { keywords: ['a'], subject: 'b' }), own);
    });

    it('are added when only the body has a tag of that name', () => {
        const html = injectDocumentMetadata('<html><head></head><body><meta name="keywords" content="x"></body></html>',
            { keywords: ['a'] });
        assert.deepEqual(metas(html, 'keywords'), ['a', 'x']);
    });
});

const KEYS = 'Keywords: pumps, maintenance\nSubject: Care of "pumps"';

describe('the exports', () => {
    it('put them in the HTML export', async () => {
        const file = path.join(dir, 'export.md');
        fs.writeFileSync(file, `---\nTitle: T\nMode: html\n${KEYS}\n---\n\n## One\n`);
        await main({ argv: ['--quiet', '--no-bump', '--strict', file] });
        const html = fs.readFileSync(path.join(dir, 'export.html'), 'utf8');
        const head = html.slice(0, html.indexOf('</head>'));
        assert.deepEqual(metas(head, 'keywords'), ['pumps, maintenance']);
        assert.deepEqual(metas(head, 'description'), ['Care of &quot;pumps&quot;']);
    });

    it('put them in the document WeasyPrint is given', async () => {
        const file = path.join(dir, 'doc.md');
        const source = `---\nTitle: T\n${KEYS}\n---\n\n## One\n`;
        const fm = extractFrontmatter(file, source);
        const html = await buildHtmlPipeline(await convertMarkdownToHtml(file, source, fm), file, null, fm,
            Promise.resolve(null), Promise.resolve(''));
        const head = html.slice(0, html.indexOf('</head>'));
        assert.deepEqual(metas(head, 'keywords'), ['pumps, maintenance']);
        assert.deepEqual(metas(head, 'description'), ['Care of &quot;pumps&quot;']);
    });

    it('add neither tag to a document without the keys', async () => {
        const file = path.join(dir, 'plain.md');
        fs.writeFileSync(file, '---\nTitle: T\nMode: html\n---\n\n## One\n');
        await main({ argv: ['--quiet', '--no-bump', file] });
        const html = fs.readFileSync(path.join(dir, 'plain.html'), 'utf8');
        assert.deepEqual([...metas(html, 'keywords'), ...metas(html, 'description')], []);
    });
});
