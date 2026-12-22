import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { ExitError } from '../errors';
import { extractFrontmatter } from '../frontmatter';
import { injectTocWrapper, rebuildToc } from '../html';
import { describeDocument, main } from '../index';
import { cleanTocAttrs, convertMarkdownToHtml, countReviewMarks } from '../markdown';
import { redlineBody } from '../redline';
import { buildReviewCss, reviewMarkWarnings } from '../review-marks';
import { resetWarnings, setQuiet, warningCount } from '../logger';

let dir: string;
const write = (name: string, text: string): string => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
};

before(() => { setQuiet(true); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-review-marks-')); });
after(()  => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });

/** The document's own HTML, with each review note shortened to `[[text]]`. */
async function render(body: string, frontmatter = 'Title: T'): Promise<string> {
    const html = await convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\n${frontmatter}\n---\n\n${body}\n`);
    return html.slice(html.indexOf('</head>') + 1)
        .replace(/<span class="review-comment" role="note"><span class="review-comment-label">[^<]*: <\/span>(.*?)<\/span>/g, '[[$1]]');
}

const DELIMITERS = /\{(?:&gt;&gt;|>>|==|\+\+|--|~~)|(?:&lt;&lt;|<<|==|\+\+|--|~~)\}|\uFDD0|\uFDD1/;

/** Every warning of `run`, as text. */
async function warningsOf(run: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const real = console.error;
    const realWrite = process.stderr.write.bind(process.stderr);
    console.error = (...args: unknown[]) => { seen.push(args.join(' ')); };
    process.stderr.write = ((s: unknown) => { seen.push(String(s)); return true; }) as typeof process.stderr.write;
    try { await run(); } finally { console.error = real; process.stderr.write = realWrite; }
    return seen.filter(line => line.includes('WARNING'));
}

describe('the five review marks', () => {
    it('render in running text, with no brace left behind', async () => {
        const html = await render('A {>> why? <<} b {== seen ==} c {++ added ++} d {-- gone --} e {~~ old ~> new ~~} f.');
        assert.ok(html.includes('<p>A [[why?]] b <mark>seen</mark> c <ins>added</ins> d <del>gone</del> e <del>old</del> <ins>new</ins> f.</p>'), html);
        assert.doesNotMatch(html, DELIMITERS);
    });

    it('draw a comment as a labelled note, in the language of the document', async () => {
        const note = async (lang: string): Promise<string> =>
            /<span class="review-comment-label">([^<]*)</.exec(
                await convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\nLang: ${lang}\n---\n\nA {>> x <<}\n`))?.[1] ?? '';
        assert.deepEqual(await Promise.all(['en', 'nl', 'de', 'fr', 'es'].map(note)),
            ['Comment: ', 'Opmerking: ', 'Kommentar: ', 'Commentaire: ', 'Comentario: ']);
    });

    it('render in a list, a quote, an admonition, a footnote and a table cell', async () => {
        const html = await render([
            '- one {>> l1 <<}', '    - {++ two ++} {>> l2 <<}', '',
            '> quoted {>> over two', '> lines <<}', '',
            '!!! note "T"', '    in {-- box --} {>> n <<}', '',
            'Text.[^1]', '', '[^1]: foot {== note ==} {>> f <<}', '',
            '| a | b |', '|---|---|', '| x {>> c <<} | {~~ 1 ~> 2 ~~} |',
        ].join('\n'));
        for (const part of ['one [[l1]]', '<ins>two</ins> [[l2]]', '<p>quoted [[over two lines]]</p>', '<p>in <del>box</del> [[n]]</p>',
            'foot <mark>note</mark> [[f]]', '<td>x [[c]]</td>', '<td><del>1</del> <ins>2</ins></td>'])
            assert.ok(html.includes(part), `${part}\n${html}`);
        assert.doesNotMatch(html, DELIMITERS);
    });

    it('keep the Markdown of added and highlighted text, and nest', async () => {
        const html = await render('{++ a **b** `c` {>> in <<} ++} {== x {-- y --} ==} **{++z++}**');
        assert.ok(html.includes('<ins>a <strong>b</strong> <code>c</code> [[in]]</ins> <mark>x <del>y</del></mark> <strong><ins>z</ins></strong>'), html);
    });

    it('mark whole blocks when they have their lines to themselves', async () => {
        const html = await render('{++\n## New\n\n- a\n- b\n++}{>> ok? <<}\n\n{--\n## Old\n\ntext\n--}\n\n{==\none\n\ntwo\n==}\n\nafter');
        assert.match(html, /<div class="rev-added review-block">\s*<h2 id="new"[\s\S]*<li><ins>a<\/ins><\/li>[\s\S]*<\/div>\s*<p>\[\[ok\?\]\]<\/p>/);
        assert.match(html, /<div class="rev-removed review-block">\s*<p><del>Old<\/del><\/p>\s*<p><del>text<\/del><\/p>\s*<\/div>/);
        assert.match(html, /<div class="review-marked review-block">\s*<p>one<\/p>\s*<p>two<\/p>\s*<\/div>/);
        assert.doesNotMatch(html, DELIMITERS);
    });

    it('mark whole blocks inside a quote and a list item', async () => {
        const html = await render('> {--\n> - x\n> - y\n> --}\n>\n> z\n\n- a\n\n  {++\n  - b\n  - c\n  ++}\n\n- d');
        assert.match(html, /<blockquote>\s*<div class="rev-removed review-block">\s*<ul>\s*<li><del>x<\/del><\/li>[\s\S]*?<\/div>\s*<p>z<\/p>\s*<\/blockquote>/);
        assert.match(html, /<p>a<\/p>\s*<div class="rev-added review-block">\s*<ul>\s*<li><ins>b<\/ins>[\s\S]*?<\/div>\s*<\/li>\s*<li>\s*<p>d<\/p>/);
    });

    it('end a bare link where the mark ends', async () => {
        const html = await render('{++ https://e.x/b ++} and https://e.x/{++a++}');
        assert.ok(html.includes('<ins><a href="https://e.x/b">https://e.x/b</a></ins> and <a href="https://e.x/">https://e.x/</a><ins>a</ins>'), html);
    });

    it('mark whole rows of a table', async () => {
        const html = await render('| a | b |\n|---|---|\n| 1 | 2 |\n{++| 3 | 4 |++}\n{--| 5 | 6 |--}');
        assert.equal(html.match(/<tr>/g)?.length, 4, html);
        for (const cell of ['<ins>3</ins>', '<ins>4</ins>', '<del>5</del>', '<del>6</del>'])
            assert.ok(html.includes(`<td>${cell}</td>`), html);
    });

    it('work with Windows line endings', async () => {
        const html = await render('A {>> one\r\ntwo <<} b\r\n\r\n{++\r\n- x\r\n- y\r\n++}\r\n\r\n## H {.k} {>> h <<}\r\n');
        assert.ok(html.includes('A [[one two]] b'), html);
        assert.ok(html.includes('<li><ins>x</ins></li>'), html);
        assert.match(html, /<h2 class="k" id="h"/);
    });

    it('that are never closed stay as typed, and say so', async () => {
        let html = '';
        const warnings = await warningsOf(async () => {
            html = await render('{>> no end\n\nb {++ over\n\ntwo ++} blocks\n\nc {~~ no arrow ~~}\n\nd {++ fine ++}');
        });
        assert.ok(html.includes('<ins>fine</ins>'), html);
        assert.ok(html.includes('<p>{&gt;&gt; no end</p>'), html);
        assert.ok(html.includes('<p>c {~~ no arrow ~~}</p>'), html);
        assert.equal(warnings.length, 3, warnings.join(''));
    });
});

describe('review marks around the structure of a document', () => {
    it('keep a comment and deleted text out of a heading, its id and the TOC', async () => {
        const html = await render('## Contents\n\n- [Scope](#scope)\n\n## Scope {>> rename? <<}\n\ntext\n\n### A {-- old --} b\n\n## {-- Gone --}\n');
        const toc  = rebuildToc(injectTocWrapper(html), null);
        assert.match(html, /<h2 id="scope"[^>]*><a[^>]*>Scope<\/a><\/h2>\s*<p class="review-notes">\[\[rename\?\]\]<\/p>/);
        assert.match(html, /<h3 id="a-b"[^>]*><a[^>]*>A b<\/a><\/h3>\s*<p class="review-notes"><del>old<\/del><\/p>/);
        assert.equal(html.match(/<h2/g)?.length, 2, 'a deleted heading is no heading');
        const list = /<ul[\s\S]*?<\/ul>/.exec(toc)![0];
        assert.doesNotMatch(list, /rename|Gone|old/);
        assert.match(list, /href="#a-b"/);
    });

    it('leave captions and figures what they are', async () => {
        const html = await render('![p](https://e.x/p.png) {>> crop <<}\n\nFigure: A pump {>> which? <<}\n\n{++![q](https://e.x/q.png)++}\n\nTable: Rows {-- old --}\n\n| a |\n|---|\n| 1 |');
        assert.match(html, /<p class="review-notes">\[\[crop\]\]<\/p>\s*<p><img src="https:\/\/e\.x\/p\.png" alt="p"><\/p>\s*<p>Figure: A pump<\/p>\s*<p class="review-notes">\[\[which\?\]\]<\/p>/);
        assert.match(html, /<p><img src="https:\/\/e\.x\/q\.png" alt="q" class="review-image-added"><\/p>/);
        assert.match(html, /<p>Table: Rows<\/p>/);
    });

    it('do not switch off the line they stand on', async () => {
        write('part.md', 'Included text.\n');
        const html = await render([
            '[!include](part.md) {>> needed? <<}', '', '*[API]: Interface {>> full name <<}', '', 'The API and [r].', '',
            '[r]: https://e.x/r {>> dead? <<}', '', '!!! note "Title" {>> adm <<}', '    body', '', '> [!TIP] {>> alert <<}', '> tip',
        ].join('\n'));
        assert.ok(html.includes('Included text.'), html);
        assert.ok(html.includes('<abbr title="Interface">API</abbr>'), html);
        assert.ok(html.includes('<a href="https://e.x/r">r</a>'), html);
        assert.match(html, /admonition-heading">[\s\S]*?Title\s*<\/div>/);
        for (const note of ['needed?', 'full name', 'dead?', 'adm', 'alert']) assert.ok(html.includes(`[[${note}]]`), note);
    });

    it('leave markdown-it-attrs its attributes, on the same line', async () => {
        const html = await render([
            '## Head {.h} {>> 1 <<}', '', 'Para {>> 2 <<} {.p}', '', '- item {.li} {>> 3 <<}', '',
            '*em*{.e} {++ add ++} `c`{.co} {>> 4 <<}', '', '{== hi ==}{.m} [l](https://e.x){.a} {-- d --}', '',
            '| a | b |', '|---|---|', '| wide {colspan=2} {>> 5 <<} | |',
        ].join('\n'));
        for (const part of ['<h2 class="h" id="head"', '<p class="p">Para [[2]]</p>', '<li class="li">item [[3]]</li>',
            '<em class="e">em</em> <ins>add</ins> <code class="co">c</code> [[4]]',
            '<mark class="m">hi</mark> <a href="https://e.x" class="a">l</a> <del>d</del>', '<td colspan="2">wide [[5]]</td>'])
            assert.ok(html.includes(part), `${part}\n${html}`);
    });
});

describe('what a review mark may never do', () => {
    it('stays literal in inline and fenced code at every depth', async () => {
        const html = await render([
            'Real {++ mark ++}, `{>> a <<}` and ``{++ b ++}``.', '',
            '- item', '', '  ```md', '  {>> c <<} {-- d --}', '  ```', '',
            '- ```', '  {== e ==}', '  ```', '',
            '!!! note "T"', '    ~~~', '    {~~ f ~> g ~~}', '    ~~~', '',
            'x[^1]', '', '[^1]: foot', '', '    ```', '    {>> h <<}', '    ```', '',
            '    {++ i ++}', '', '| `{>> j <<}` |', '|---|', '| <code>{++ k ++}</code> |',
        ].join('\n'));
        assert.ok(html.includes('<ins>mark</ins>'), html);
        assert.equal(html.match(/<(?:ins|del|mark)>/g)?.length, 2, html);      // `mark`, and `i`: a footnote's own paragraph
        assert.ok(!html.includes('[['), html);
        for (const code of ['{&gt;&gt; a &lt;&lt;}', '{++ b ++}', '{&gt;&gt; c &lt;&lt;} {-- d --}', '{== e ==}', '{~~ f ~&gt; g ~~}',
            '{&gt;&gt; h &lt;&lt;}', '{&gt;&gt; j &lt;&lt;}', '{++ k ++}'])
            assert.ok(html.includes(code), `${code}\n${html}`);
    });

    it('stays literal when escaped, in a formula and in a template language', async () => {
        const html = await render('{++ real ++} \\{>> esc <<} $x^{++}$ {{-- blade --}}');
        assert.ok(html.includes('<ins>real</ins> {&gt;&gt; esc &lt;&lt;} '), html);
        assert.ok(html.includes('x^{++}'), html);
        assert.ok(html.includes('{{-- blade --}}'), html);
    });

    it('treats the text of a comment as text', async () => {
        const html = await render([
            'A {>> <script>alert(1)</script> <img src=x onerror=y> <<}', '', 'B {>> **bold** `code` [l](u) {{V}} "q" (c) <<}', '',
            '| a | b |', '|---|---|', '| 1 {>> x | y <<} | 2 |', '', '<div>', '{>> <b onclick=z>raw</b> <<}', '</div>',
        ].join('\n'), 'Variables:\n    V: SUBSTITUTED');
        assert.doesNotMatch(html, /<script>alert|<img|<strong>|SUBSTITUTED|<b onclick/);
        assert.ok(html.includes('[[&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=y&gt;]]'), html);
        assert.ok(html.includes('[[**bold** `code` [l](u) {{V}} &quot;q&quot; (c)]]'), html);
        assert.match(html, /<td>1 \[\[x \| y\]\]<\/td>\s*<td>2<\/td>/);
    });

    it('reads no file for deleted or commented text', async () => {
        write('secret.md', 'SECRET\n');
        let html = '';
        const warnings = await warningsOf(async () => {
            html = await render([
                '{-- [!include](secret.md) --}', '', '{-- [!include](missing.md) --}', '', '{--', '[!include](secret.md)', '', '![i](missing.png)', '--}', '',
                'a {-- ![i](missing.png) --} b', '', '{>>', '[!include](secret.md)', '<<}', '', '{~~', '[!include](missing.md)', '~>', 'kept', '~~}',
            ].join('\n'));
        });
        assert.doesNotMatch(html, /SECRET|<img/);
        assert.ok(html.includes('<del>[!include](secret.md)</del>'), html);
        assert.ok(html.includes('a <del>![i](missing.png)</del> b'), html);
        assert.ok(html.includes('<ins>kept</ins>'), html);
        assert.deepEqual(warnings, []);
    });

    it('leaves a document without marks untouched, and its styles out', async () => {
        assert.equal(buildReviewCss(await render('A ~~b~~ ++c++ ==d== {.x}')), '');
        assert.equal(buildReviewCss(await render('A {++ b ++}')), '', 'the tints are the theme\'s');
        assert.match(buildReviewCss(await convertMarkdownToHtml(path.join(dir, 'doc.md'), 'A {>> b <<}\n')), /\.review-comment \{/);
    });

    it('loses no comment from a contents list that is cleaned in the source', () => {
        assert.equal(cleanTocAttrs('- [Scope {>> why <<}](#scope)'), '- [Scope {>> why <<}](#scope)');
        const line = '- [Scope {>> why <<} {.cls}](#scope-cls)';
        assert.equal(cleanTocAttrs(line), '- [Scope {>> why <<}](#scope)');
    });

    it('takes linear time on a hostile body', async () => {
        const started = Date.now();
        const many = (unit: string): string => unit.repeat(3000);
        const html = await render([many('{>> a '), many('{++ '), `x ${many('`')}{++ x ++}`, many('<code> '), many('{-- x --} '),
            '{++ end ++}'].join('\n\n'));
        assert.ok(html.includes('<ins>end</ins>'));
        assert.ok(Date.now() - started < 10_000);
    });
});

describe('review marks in included files', () => {
    it('are drawn and counted, and never re-based or read', async () => {
        write('ch/one.md', '---\nTitle: One\n---\n\n# One {>> title? <<}\n\nBody {-- [!include](nope.md) --} {>> see ![x](img/x.png) <<}\n');
        const source = '---\nTitle: T\n---\n\nA {++ b ++}\n\n[!include](ch/one.md)\n\n{-- [!include](ch/one.md) --}\n';
        const html = await render(source.split('---\n\n')[1]);
        assert.ok(html.includes('Body <del>[!include](nope.md)</del> [[see ![x](img/x.png)]]'), html);
        assert.match(html, /<h1 id="one"/);
        assert.equal(countReviewMarks(path.join(dir, 'doc.md'), source), 5);
    });
});

describe('review marks and the document status', () => {
    it('warn in a released document only', async () => {
        assert.deepEqual(reviewMarkWarnings(0, 'Released'), []);
        assert.deepEqual(reviewMarkWarnings(3, 'Work in Progress'), []);
        assert.deepEqual(reviewMarkWarnings(3, null), []);
        assert.match(reviewMarkWarnings(1, 'Vrijgegeven')[0], /^WARNING: 1 review mark is still .* Status is Vrijgegeven$/);

        const marks = 'a {>> x <<} b {++ y ++}';
        assert.deepEqual(await warningsOf(() => render(marks, 'Status: Work in Progress')), []);
        const released = await warningsOf(() => render(marks, 'Status: Released'));
        assert.equal(released.length, 1);
        assert.match(released[0], /2 review marks are still/);
    });

    it('fail a released export under --strict with exit code 6, and no other', async () => {
        const doc = (name: string, status: string): string =>
            write(name, `---\nTitle: T\nMode: html\nStatus: ${status}\n---\n\n# T\n\nText {>> settle this <<}\n`);
        const run = (file: string): Promise<unknown> => main({ argv: ['--quiet', '--no-bump', '--strict', file] });
        resetWarnings();
        await assert.rejects(run(doc('rel.md', 'Released')), (err: unknown) => err instanceof ExitError && err.exitCode === 6);
        resetWarnings();
        await run(doc('wip.md', 'Work in Progress'));
        assert.equal(warningCount(), 0);
        assert.match(fs.readFileSync(path.join(dir, 'wip.html'), 'utf8'), /class="?review-comment/);
    });

    it('are counted by --inspect, which still prints nothing but JSON', async () => {
        write('inc.md', 'x {>> 1 <<}\n');
        const file = write('ins.md', '---\nTitle: T\nStatus: Released\n---\n\na {~~ b ~> c ~~} `{>> no <<}` {>> 2 <<}\n\n[!include](inc.md)\n\n[!include](gone.md)\n');
        const out: string[] = [];
        const real = console.log;
        console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
        try { await main({ argv: ['--inspect', file] }); } finally { console.log = real; setQuiet(true); }
        assert.equal((JSON.parse(out.join('\n')) as Record<string, unknown>).reviewMarks, 3);
        assert.equal(describeDocument(extractFrontmatter(file, 'x'), file).reviewMarks, 0);
    });
});

describe('review marks in a redline', () => {
    const diff = async (before: string, after: string): Promise<string> => render(redlineBody(before, after).body);

    it('keeps an unchanged mark whole, in text and in a table', async () => {
        assert.ok((await diff('Alpha beta {>> why **x** <<} end.', 'Alpha delta {>> why **x** <<} end.'))
            .includes('<p>Alpha <del>beta</del> <ins>delta</ins> [[why **x**]] end.</p>'));
        const table = (cell: string): string => `| a | b |\n|---|---|\n| 1 {>> p | q <<} | ${cell} |`;
        const html = await diff(table('2'), table('3'));
        assert.match(html, /<td>1 \[\[p \| q\]\]<\/td>\s*<td><del>2<\/del> <ins>3<\/ins><\/td>/);
    });

    it('shows a new mark as inserted and a settled one as struck source', async () => {
        assert.ok((await diff('Alpha beta gamma.', 'Alpha beta {>> new <<} gamma.')).includes('beta <ins>[[new]]</ins> gamma'));
        assert.ok((await diff('Alpha beta {>> old <<} gamma.', 'Alpha beta gamma.')).includes('beta <del>{&gt;&gt; old &lt;&lt;}</del> gamma'));
    });

    it('takes a mark over whole blocks as one', async () => {
        assert.match(await diff('x\n\ny', 'x\n\n{++\n## H\n\n- a\n++}\n\ny'), /<h2 id="h"[^>]*><a[^>]*><ins>H<\/ins>[\s\S]*<li><ins>a<\/ins>/);
        const gone = await diff('x\n\n{++\n[!include](nope.md)\n\n- a\n++}\n\ny', 'x\n\ny');
        assert.match(gone, /<div class="rev-removed">\s*<pre/);
        assert.ok(gone.includes('!include](nope.md)') && !gone.includes('<ins>'), gone);
    });
});
