import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { redlineBody, buildRedlineLegend, REDLINE_CSS, type RedlineLabels } from '../redline';
import { convertMarkdownToHtml, buildGlossary } from '../markdown';
import { applyCaptions } from '../markdown-extras';
import { main } from '../index';
import { ExitError } from '../errors';

let tmpDir: string;
let docFile: string;

/** A 1×1 PNG; its base64 must never show up in a redline that only deleted it. */
const PIC_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

before(() => {
    tmpDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-test-'));
    docFile = path.join(tmpDir, 'doc.md');
    fs.writeFileSync(path.join(tmpDir, 'part.md'), '## Included Part\n\nINCLUDED-SENTINEL\n');
    fs.writeFileSync(path.join(tmpDir, 'extra.md'), 'EXTRA-SENTINEL\n');
    fs.writeFileSync(path.join(tmpDir, 'pic.png'), Buffer.from(PIC_B64, 'base64'));
});

after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Renders a redlined body through the real Markdown pipeline and returns the content HTML. */
async function render(body: string): Promise<string> {
    const html = await convertMarkdownToHtml(docFile, `---\nTitle: Redline\n---\n\n${body}`);
    const m = /<div class="github-markdown-content">([\s\S]*)<\/div>\s*<\/div>\s*<\/body>/.exec(html);
    assert.ok(m, 'rendered HTML has a content wrapper');
    return m[1];
}

/**
 * Runs a real `--diff` export (`main()`, html mode, no source write) in a
 * fresh folder holding pic.png, part.md and extra.md, and returns the redline HTML.
 */
async function exportRedline(name: string, oldBody: string, newBody: string, extra: string[] = []): Promise<string> {
    const folder = fs.mkdtempSync(path.join(tmpDir, `${name}-`));
    for (const f of ['pic.png', 'part.md', 'extra.md']) fs.copyFileSync(path.join(tmpDir, f), path.join(folder, f));
    const head = '---\nTitle: Redline\nMode: html\n---\n\n';
    fs.writeFileSync(path.join(folder, 'doc.md'), head + newBody);
    fs.writeFileSync(path.join(folder, 'old.md'), head + oldBody);
    await main({ argv: ['--quiet', '--no-bump', '--mode', 'html', '--diff', path.join(folder, 'old.md'), ...extra, path.join(folder, 'doc.md')] });
    const out = fs.readdirSync(folder).find(f => f.endsWith('_redline.html'));
    assert.ok(out, `a redline was written in ${folder}`);
    return fs.readFileSync(path.join(folder, out), 'utf8');
}

/** The text a reader sees inside every <del>, tags stripped and the common entities decoded. */
function struckText(html: string): string {
    return [...html.matchAll(/<del>([\s\S]*?)<\/del>/g)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
        .join(' ');
}

/** Every <div> opened in `html` is closed, and no close comes before its open. */
function assertDivsBalanced(html: string): void {
    let depth = 0;
    for (const m of html.matchAll(/<div\b[^>]*>|<\/div\s*>/g)) {
        depth += m[0].startsWith('</') ? -1 : 1;
        assert.ok(depth >= 0, `a </div> closed more than was opened, at ${m.index}:\n${html}`);
    }
    assert.equal(depth, 0, `unbalanced <div>s:\n${html}`);
}

function count(haystack: string, needle: RegExp): number {
    return [...haystack.matchAll(new RegExp(needle.source, needle.flags.includes('g') ? needle.flags : needle.flags + 'g'))].length;
}

/** The HTML inside the first element carrying `cls`, up to its matching close (div or li). */
function inside(html: string, tag: 'div' | 'li', cls: string): string {
    const open = new RegExp(`<${tag}[^>]*\\bclass="[^"]*\\b${cls}\\b[^"]*"[^>]*>`).exec(html);
    assert.ok(open, `no <${tag} class="${cls}"> in:\n${html}`);
    let depth = 1;
    const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'g');
    re.lastIndex = open.index + open[0].length;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
        depth += m[0].startsWith('</') ? -1 : 1;
        if (depth === 0) return html.slice(open.index + open[0].length, m.index);
    }
    assert.fail(`unclosed <${tag} class="${cls}">`);
}

// ── 1. Unchanged ──────────────────────────────────────────────────────────────

describe('redlineBody: unchanged document', () => {
    it('returns the body byte-identical with all-zero stats', () => {
        const body = '# Title\n\nSome *text* here.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nx();\n```\n';
        const result = redlineBody(body, body);
        assert.equal(result.body, body);
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 0 });
    });

    it('keeps CRLF line endings and trailing blank lines byte-identical', () => {
        const body = 'One.\r\n\r\n- a\r\n- b\r\n\r\n\r\n';
        assert.equal(redlineBody(body, body).body, body);
    });

    it('reflowing a paragraph (only line breaks moved) marks nothing', () => {
        const result = redlineBody('One two\nthree four.\n', 'One two three\nfour.\n');
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 0 });
        assert.ok(!/<ins>|<del>|rev-/.test(result.body), result.body);
    });
});

// ── 2. Inserted and deleted text ──────────────────────────────────────────────

describe('redlineBody: one changed word', () => {
    it('marks the deleted word with a raw <del> and the inserted one with a raw <ins>', async () => {
        const result = redlineBody('The quick brown fox jumps.\n', 'The quick red fox jumps.\n');
        assert.match(result.body, /The quick <del>brown<\/del> ?<ins>red<\/ins> fox jumps\./);
        const html = await render(result.body);
        assert.match(html, /<del>brown<\/del>/);
        assert.match(html, /<ins>red<\/ins>/);
        assert.ok(!html.includes('md-plain'), 'the marks are raw tags, not ++x++ (which the themes leave untinted)');
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 1 });
    });
});

// ── 3. Block wrappers ─────────────────────────────────────────────────────────

describe('redlineBody: block wrappers', () => {
    it('wraps added, removed and changed blocks and keeps Markdown inside them parsed', async () => {
        const oldBody = 'Kept paragraph.\n\nGone **bold** paragraph.\n\nEdited first version.\n';
        const newBody = 'Kept paragraph.\n\nEdited second version.\n\nBrand *new* paragraph.\n';
        const result  = redlineBody(oldBody, newBody);
        const html    = await render(result.body);

        assert.match(inside(html, 'div', 'rev-removed'), /<del>Gone <strong>bold<\/strong> paragraph\.<\/del>/);
        assert.match(inside(html, 'div', 'rev-added'), /<ins>Brand <em>new<\/em> paragraph\.<\/ins>/);
        assert.match(inside(html, 'div', 'rev-changed'), /<del>first<\/del> ?<ins>second<\/ins>/);
        assert.match(html, /<p>Kept paragraph\.<\/p>/);
        assert.ok(!/rev-\w+[^>]*>\s*<p>Kept/.test(html), 'the unchanged paragraph carries no wrapper');
    });

    it('REDLINE_CSS is a <style> block that draws the change bars and has a dark-mode block', () => {
        assert.match(REDLINE_CSS, /^<style>[\s\S]*<\/style>$/);
        for (const cls of ['rev-added', 'rev-removed', 'rev-changed']) {
            assert.match(REDLINE_CSS, new RegExp(`\\.${cls}\\b[^{]*\\{[^}]*border-left`), cls);
        }
        assert.match(REDLINE_CSS, /@media \(prefers-color-scheme: dark\)/);
    });
});

// ── 4. Word diff never splits an inline construct ─────────────────────────────

describe('redlineBody: inline constructs stay whole', () => {
    // [name, old, new, the struck text a reader sees, the inserted Markdown as written]
    const cases: Array<[string, string, string, string, RegExp]> = [
        ['code span', 'Run `foo bar` now.', 'Run `foo baz` now.', 'foo bar', /<ins>`foo baz`<\/ins>/],
        ['link',      'See [the old docs](https://example.com/a) today.', 'See [the new docs](https://example.com/a) today.',
            '[the old docs](https://example.com/a)', /<ins>\[the new docs\]\(https:\/\/example\.com\/a\)<\/ins>/],
        ['image',     'Logo ![a b](x.png) here.', 'Logo ![a c](x.png) here.', '![a b](x.png)', /<ins>!\[a c\]\(x\.png\)<\/ins>/],
        ['inline HTML', 'A <span class="k">word</span> b.', 'A <span class="j">word</span> b.',
            '<span class="k">', /<ins><span class="j"><\/ins>/],
        ['math',      'Then $x + 1$ holds.', 'Then $x + 2$ holds.', '$x + 1$', /<ins>\$x \+ 2\$<\/ins>/],
    ];
    for (const [name, oldText, newText, struck, ins] of cases) {
        it(`never splits a ${name}`, async () => {
            const { body } = redlineBody(`${oldText}\n`, `${newText}\n`);
            assert.match(body, ins, body);
            assert.ok(struckText(await render(body)).includes(struck), `struck "${struck}" whole:\n${body}`);
        });
    }

    it('a changed link renders as a link on the new side and as its text on the old side', async () => {
        const { body } = redlineBody('See [old](https://e.com/a).\n', 'See [new](https://e.com/b).\n');
        const html = await render(body);
        assert.ok(!html.includes('href="https://e.com/a"'), html);
        assert.ok(struckText(html).includes('[old](https://e.com/a)'), html);
        assert.match(html, /<ins><a href="https:\/\/e\.com\/b">new<\/a><\/ins>/);
    });

    describe('an atom that spans a line break is never cut', () => {
        const multi = 'Start `code\nspan` then $a +\nb$ then [link\ntext](https://e.com/x) then <a\nhref="https://e.com/y">tag</a> end.';
        const expectLive = (html: string): void => {
            assert.ok(!/&lt;\/?(?:ins|del)&gt;/.test(html), `a mark tag ended up as text:\n${html}`);
            assert.match(html, /<code>code span<\/code>/);
            assert.ok(html.includes('class="katex"'), 'the formula rendered');
            assert.ok(!/katex[\s\S]*?<(?:ins|del)>[\s\S]*?<\/annotation>/.test(html), 'no mark inside the formula');
            assert.match(html, /<a href="https:\/\/e\.com\/x">link\s+text<\/a>/);
            assert.match(html, /<a\s+href="https:\/\/e\.com\/y">tag<\/a>/);
        };

        it('in an added paragraph', async () => {
            const result = redlineBody('Kept.\n', `Kept.\n\n${multi}\n`);
            expectLive(await render(result.body));
        });

        it('in the inserted words of a changed paragraph', async () => {
            const result = redlineBody('Alpha beta gamma.\n', `Alpha ${multi}\n`);
            expectLive(await render(result.body));
        });

        it('a formula KaTeX closes at the start of the next line (a $ variable in prose)', async () => {
            const prose = 'Run $vault = Get-Service x\n$name then more words.';
            for (const body of [redlineBody('Kept.\n', `Kept.\n\n${prose}\n`).body, redlineBody('Alpha beta.\n', `Alpha ${prose}\n`).body]) {
                const html = await render(body);
                assert.ok(html.includes('class="katex"'), html);
                assert.ok(!/&lt;\/?(?:ins|del)&gt;/.test(html), `a mark tag ended up inside the formula:\n${html}`);
            }
        });

        it('in deleted text, which shows each one whole as text', async () => {
            const html = await render(redlineBody(`Kept.\n\n${multi}\n`, 'Kept.\n').body);
            assert.ok(!/&lt;\/?(?:ins|del)&gt;/.test(html), html);
            const text = struckText(html).replace(/\s+/g, ' ');
            for (const piece of ['code span', '$a + b$', '[link text](https://e.com/x)', '<a href="https://e.com/y">']) {
                assert.ok(text.includes(piece), `"${piece}" in ${text}`);
            }
            assert.ok(!html.includes('class="katex"'), 'a deleted formula is not rendered');
        });
    });
});

// ── 5. Tables, lists, fences ──────────────────────────────────────────────────

describe('redlineBody: tables, lists and fences', () => {
    it('one changed table row: only that row is marked and the table stays one table', async () => {
        const table = (cell: string) =>
            `| Name | Value |\n|------|-------|\n| alpha | 1 |\n| beta | ${cell} |\n| gamma | 3 |\n`;
        const result = redlineBody(table('2'), table('20'));
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 1 });
        const html = await render(result.body);
        assert.equal(count(html, /<table>/), 1);
        assert.equal(count(html, /<tr>/), 4);
        const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(m => m[1]);
        const marked = rows.filter(r => /<ins>|<del>/.test(r));
        assert.equal(marked.length, 1, `exactly one row marked:\n${html}`);
        assert.match(marked[0], /beta[\s\S]*<del>2<\/del>[\s\S]*<ins>20<\/ins>/);
        assert.ok(inside(html, 'div', 'rev-changed').includes('<table>'));
    });

    it('an added and a removed table row are marked row by row', async () => {
        const oldT = '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n';
        const newT = '| A | B |\n|---|---|\n| 1 | 2 |\n| 5 | 6 |\n| 7 | 8 |\n';
        const html = await render(redlineBody(oldT, newT).body);
        assert.equal(count(html, /<table>/), 1);
        assert.match(html, /<td><del>3<\/del><\/td>/);
        assert.match(html, /<td><ins>7<\/ins><\/td>/);
        assert.match(html, /<td>1<\/td>/);
    });

    it('one changed list item: only that <li> is marked and the list stays one list', async () => {
        const result = redlineBody('- apple\n- banana split\n- cherry\n', '- apple\n- banana bread\n- cherry\n');
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 1 });
        const html = await render(result.body);
        assert.equal(count(html, /<ul>/), 1);
        assert.equal(count(html, /<li\b/), 3);
        assert.equal(count(html, /class="rev-changed"/), 1);
        assert.match(html, /<li class="rev-changed">banana <del>split<\/del> ?<ins>bread<\/ins><\/li>/);
        assert.match(html, /<li>apple<\/li>/);
    });

    it('a changed nested item keeps both lists tight', async () => {
        const html = await render(redlineBody('- a\n  - one\n  - item two\n- b\n', '- a\n  - one\n  - item 2\n- b\n').body);
        assert.equal(count(html, /<ul>/), 2);
        assert.ok(!html.includes('<p>'), `no list turned loose:\n${html}`);
        assert.match(html, /<li class="rev-changed">item <del>two<\/del> ?<ins>2<\/ins><\/li>/);
    });

    it('an added and a removed list item carry their own class', async () => {
        const html = await render(redlineBody('1. one\n2. two\n3. three\n', '1. one\n2. three\n3. four\n').body);
        assert.equal(count(html, /<ol>/), 1);
        assert.match(html, /<li class="rev-removed"><del>two<\/del><\/li>/);
        assert.match(html, /<li class="rev-added"><ins>four<\/ins><\/li>/);
    });

    it('one changed fenced block: old block as removed, new block as added', async () => {
        const result = redlineBody('Intro.\n\n```js\nconst a = 1;\n```\n', 'Intro.\n\n```js\nconst a = 2;\n```\n');
        assert.deepEqual(result.stats, { added: 0, removed: 0, changed: 1 });
        const html = await render(result.body);
        assert.match(inside(html, 'div', 'rev-removed'), /<pre[^>]*>[\s\S]*1[\s\S]*<\/pre>/);
        assert.match(inside(html, 'div', 'rev-added'), /<pre[^>]*>[\s\S]*2[\s\S]*<\/pre>/);
        assert.equal(count(html, /<pre\b/), 2);
        assert.ok(!/<ins>|<del>/.test(html.replace(/<pre[\s\S]*?<\/pre>/g, '')), 'no inline marks around a fence');
    });
});

// ── 6. Deleted content cannot change structure ────────────────────────────────

describe('redlineBody: deleted content is inert', () => {
    it('a deleted heading renders no <h2>', async () => {
        const result = redlineBody('Intro.\n\n## Gone Section\n\nText.\n', 'Intro.\n\nText.\n');
        const html = await render(result.body);
        assert.ok(!/<h2\b/.test(html), html);
        assert.match(html, /<del>Gone Section<\/del>/);
        assert.deepEqual(result.stats, { added: 0, removed: 1, changed: 0 });
    });

    it('a changed heading shows the old text struck outside any heading and the new heading whole', async () => {
        const html = await render(redlineBody('## Old Name\n\nText.\n', '## New Name\n\nText.\n').body);
        assert.equal(count(html, /<h2\b/), 1);
        assert.match(html, /<h2 id="new-name"[^>]*>[\s\S]*<ins>New Name<\/ins>[\s\S]*<\/h2>/);
        const h2 = /<h2[\s\S]*?<\/h2>/.exec(html)![0];
        assert.ok(!h2.includes('Old'), 'deleted words never reach the heading (and so the TOC)');
    });

    it('a deleted include directive stays literal and reads no file', async () => {
        const result = redlineBody('Before.\n\n[!include](part.md)\n\nAfter.\n', 'Before.\n\nAfter.\n');
        const html = await render(result.body);
        assert.ok(!html.includes('INCLUDED-SENTINEL'), 'the included file was not read into the redline');
        assert.match(html, /<del>\[!include\]\(part\.md\)<\/del>/);
        assert.ok(!/<a href="part\.md"/.test(html), 'not rendered as a link either');
    });

    it('an added include directive is still executed', async () => {
        const html = await render(redlineBody('Before.\n', 'Before.\n\n[!include](part.md)\n').body);
        assert.ok(html.includes('INCLUDED-SENTINEL'));
        assert.ok(inside(html, 'div', 'rev-added').includes('INCLUDED-SENTINEL'));
    });

    it('a deleted [!approvals] directive is not left on a line of its own', () => {
        const { body } = redlineBody('Text.\n\n[!approvals]\n', 'Text.\n');
        assert.ok(!/^[ \t]*\[!approvals\][ \t]*$/im.test(body), body);
        assert.match(body, /<del>[^\n]*approvals[^\n]*<\/del>/);
    });

    it('a deleted caption line does not create a numbered caption', async () => {
        const table = '| A |\n|---|\n| 1 |\n';
        const html = applyCaptions(await render(redlineBody(`${table}\nTable: Old caption\n`, table).body));
        assert.ok(!html.includes('caption-table'), html);
        assert.match(html, /<del>Table: Old caption<\/del>/);
    });

    it('an unchanged caption under a changed table is still numbered', async () => {
        // A paragraph first: a table opening the body is taken for a frontmatter table and hidden.
        const oldT = 'Intro.\n\n| A |\n|---|\n| 1 |\n\nTable: Kept caption\n';
        const newT = 'Intro.\n\n| A |\n|---|\n| 2 |\n\nTable: Kept caption\n';
        const html = applyCaptions(await render(redlineBody(oldT, newT).body));
        assert.match(html, /<p class="caption caption-table" id="table-1">/);
    });

    it('deleted footnote and abbreviation definitions define nothing', async () => {
        const oldBody = 'Text with a note[^1] about HTML.\n\n[^1]: The note.\n\n*[HTML]: Hyper Text Markup Language\n';
        const newBody = 'Text about HTML.\n';
        const { body } = redlineBody(oldBody, newBody);
        const html = await render(body);
        assert.ok(!html.includes('class="footnotes"'), `no footnote list:\n${html}`);
        assert.ok(!html.includes('footnote-ref'), 'the deleted reference is not a footnote reference');
        assert.ok(!html.includes('<abbr'), 'no abbreviation applied');
        assert.equal(buildGlossary(body, 'en'), '', 'no glossary entry from a deleted definition');
    });
});

// ── 7. Multi-chunk structure survives ─────────────────────────────────────────

describe('redlineBody: structure across chunks', () => {
    it('a change inside a ::: container keeps the container intact', async () => {
        const doc = (w: string) => `::: warning Careful\nFirst para.\n\nSecond ${w} para.\n:::\n\nAfter.\n`;
        const result = redlineBody(doc('old'), doc('new'));
        assert.match(result.body, /^::: warning Careful$/m);
        const html = await render(result.body);
        assert.equal(count(html, /class="admonition admonition-warning"/), 1);
        const content = inside(html, 'div', 'admonition-content');
        assert.match(content, /<p>First para\.<\/p>/);
        assert.match(inside(content, 'div', 'rev-changed'), /<del>old<\/del> ?<ins>new<\/ins>/);
        assert.match(html, /<\/div>\s*<p>After\.<\/p>/);
    });

    it('a change inside nested columns keeps both containers intact', async () => {
        const doc = (w: string) =>
            `:::: columns\n::: column\nLeft side.\n:::\n::: column\nRight ${w}.\n:::\n::::\n\nAfter.\n`;
        const html = await render(redlineBody(doc('one'), doc('two')).body);
        assert.equal(count(html, /class="md-columns"/), 1);
        assert.equal(count(html, /class="md-column"/), 2);
        const columns = inside(html, 'div', 'md-columns');
        assert.match(columns, /<p>Left side\.<\/p>/);
        assert.match(columns, /rev-changed[\s\S]*<del>one\.?<\/del>/);
        assert.match(html, /<p>After\.<\/p>/);
        assert.ok(!columns.includes('After.'), 'the columns closed before the next paragraph');
    });

    it('a change inside a !!! admonition keeps the admonition and its indentation', async () => {
        const doc = (w: string) => `!!! note "Heads up"\n    First line.\n\n    Second ${w} line.\n\nOutside.\n`;
        const result = redlineBody(doc('old'), doc('new'));
        assert.match(result.body, /^ {4}<div class="rev-changed">$/m, result.body);
        const html = await render(result.body);
        assert.equal(count(html, /class="admonition admonition-note"/), 1);
        assert.match(html, /Heads up/);
        const content = inside(html, 'div', 'admonition-content');
        assert.match(content, /<p>First line\.<\/p>/);
        assert.match(content, /<del>old<\/del> ?<ins>new<\/ins>/);
        assert.ok(!content.includes('Outside.'));
    });

    it('a list item with a continuation paragraph keeps one list', async () => {
        const doc = (w: string) => `- First item.\n\n  Continued ${w} text.\n\n- Second item.\n`;
        const html = await render(redlineBody(doc('old'), doc('new')).body);
        assert.equal(count(html, /<ul>/), 1);
        assert.equal(count(html, /<li\b/), 2);
        assert.match(html, /<li>\s*<p>First item\.<\/p>\s*<div class="rev-changed">/);
    });

    it('a change inside <details> keeps the details element whole', async () => {
        const doc = (w: string) => `<details>\n<summary>More</summary>\n\nInner ${w} text.\n\n</details>\n\nAfter.\n`;
        const html = await render(redlineBody(doc('old'), doc('new')).body);
        assert.equal(count(html, /<details>/), 1);
        const details = html.slice(html.indexOf('<details>'), html.indexOf('</details>'));
        assert.match(details, /rev-changed[\s\S]*<del>old<\/del>/);
        assert.match(html, /<\/details>\s*<p>After\.<\/p>/);
    });

    it('a change inside a blockquote keeps one blockquote', async () => {
        const html = await render(redlineBody('> One.\n>\n> Two old.\n', '> One.\n>\n> Two new.\n').body);
        assert.equal(count(html, /<blockquote>/), 1);
        assert.match(inside(html, 'div', 'rev-changed'), /<del>old\.<\/del>/);
    });
});

// ── 8. Stats ──────────────────────────────────────────────────────────────────

describe('redlineBody: stats', () => {
    it('counts added, removed and changed blocks', () => {
        const oldBody = 'Alpha stays.\n\nBravo changes here.\n\nCharlie goes away entirely.\n';
        const newBody = 'Alpha stays.\n\nBravo changed here.\n\nDelta is brand new content.\n\nEcho too.\n';
        assert.deepEqual(redlineBody(oldBody, newBody).stats, { added: 2, removed: 1, changed: 1 });
    });
});

// ── 9. A deleted thing is only ever shown as the text of what it was ─────────

describe('redlineBody: deleted blocks are text, never live', () => {
    /** Renders the redline of `gone` deleted between two kept paragraphs. */
    async function deleted(gone: string): Promise<{ html: string; body: string }> {
        const { body, stats } = redlineBody(`Before.\n\n${gone}\n\nAfter.\n`, 'Before.\n\nAfter.\n');
        assert.ok(stats.removed >= 1, `counted as removed: ${JSON.stringify(stats)}`);
        const html = await render(body);
        assertDivsBalanced(html);
        assert.match(html, /<\/div>\s*<p>After\.<\/p>/, `"After." is outside the wrapper:\n${html}`);
        return { html, body };
    }

    for (const lang of ['mermaid', 'dot']) {
        it(`a deleted ${lang} fence is shown as source, not rendered as a diagram`, async () => {
            const { html } = await deleted(`\`\`\`${lang}\ngraph-source A -> B\n\`\`\``);
            assert.ok(!/mermaid-block|graphviz-block|data-src=|diagram-figure/.test(html), html);
            assert.match(inside(html, 'div', 'rev-removed'), /<pre[\s\S]*graph-source A -(?:&gt;|>) B[\s\S]*<\/pre>/);
        });
    }

    it('a deleted indented code block cannot be expanded by the include pass', async () => {
        const { html } = await deleted('    [!include](part.md)');
        assert.ok(!html.includes('INCLUDED-SENTINEL'), html);
        // A word joiner (U+2060, zero width) after the bracket defuses the line and reads the same.
        assert.match(inside(html, 'div', 'rev-removed'), /<pre[\s\S]*\[\u2060?!include\]\(part\.md\)[\s\S]*<\/pre>/);
    });

    it('a deleted $$ block cannot be expanded by the include pass and is not rendered as a formula', async () => {
        const { html } = await deleted('$$\n[!include](part.md)\nx^2\n$$');
        assert.ok(!html.includes('INCLUDED-SENTINEL'), html);
        assert.ok(!html.includes('katex'), html);
        assert.match(inside(html, 'div', 'rev-removed'), /<pre[\s\S]*x\^2[\s\S]*<\/pre>/);
    });

    it('a deleted fence keeps no language, so nothing highlights or renders it', async () => {
        const { body } = await deleted('```js\nconst a = 1;\n```');
        assert.ok(!/^`{3,}js/m.test(body), body);
    });

    it('a deleted rule draws no rule', async () => {
        const { html } = await deleted('***');
        assert.ok(!html.includes('<hr'), html);
    });

    it('a deleted figure and a deleted inline image are shown as their Markdown, with no <img>', async () => {
        const { html } = await deleted('![Logo](pic.png)\n\nFigure: The logo\n\nText with ![icon](pic.png) inline and ![remote](https://example.invalid/r.png).');
        assert.ok(!/<img\b/.test(html), html);
        assert.ok(!html.includes('data:'), html);
        const text = struckText(html);
        for (const piece of ['![Logo](pic.png)', '![icon](pic.png)', '![remote](https://example.invalid/r.png)']) assert.ok(text.includes(piece), piece);
        assert.ok(!applyCaptions(html).includes('caption-figure'), 'no numbered caption');
    });

    it('raw HTML in deleted text is shown as text and cannot close or open an element', async () => {
        const { html } = await deleted(
            'One </div> two </del> three <div> four <style>p{color:red}</style> five <script>alert(1)</script>'
            + ' six <img src="pic.png"> seven <h2 id="zz">Zed</h2> eight <!-- note --> nine <https://e.com/auto>.');
        assert.ok(!/<img\b|<style|<script|id="zz"|<h2/.test(html), html);
        const text = struckText(html);
        for (const piece of ['</div>', '</del>', '<div>', '<style>', '<script>', '<img src="pic.png">', '<h2 id="zz">', '<!-- note -->', 'nine']) {
            assert.ok(text.includes(piece), `"${piece}" shown struck in:\n${html}`);
        }
    });

    it('a deleted raw HTML tag at the start of a line is text too', async () => {
        const { html } = await deleted('<h2 id="zz">Zed</h2>\n\n<img src="pic.png">');
        assert.ok(!/<img\b|id="zz"|<h2/.test(html), html);
    });

    it('a deleted inline footnote creates no footnote and renumbers none', async () => {
        const oldBody = 'Kept[^a] text.\n\nGone ^[an inline note] text.\n\nAlso kept[^b].\n\n[^a]: First.\n\n[^b]: Second.\n';
        const newBody = 'Kept[^a] text.\n\nAlso kept[^b].\n\n[^a]: First.\n\n[^b]: Second.\n';
        const html = await render(redlineBody(oldBody, newBody).body);
        assert.equal(count(html, /<li id="fn\d+" class="footnote-item"/), 2, html);
        assert.ok(html.includes('class="footnotes"'), html);
        assert.ok(!html.slice(html.indexOf('class="footnotes"')).includes('an inline note'), 'not among the footnotes');
        assert.ok(struckText(html).includes('^[an inline note]'), html);
    });

    it('a deleted attribute block is literal text and sets no id or class', async () => {
        const { html } = await deleted('Para text {#dupid .cls}');
        assert.ok(!/id="dupid"|class="cls"/.test(html), html);
        assert.ok(struckText(html).includes('{#dupid .cls}'), html);
    });

    it('a deleted <div> with an id and a page break keeps neither', async () => {
        const { html } = await deleted('<div id="dupid" style="page-break-before: always">\n\nInner text.\n\n</div>');
        assert.ok(!/id="dupid"|page-break-before/.test(html.replace(/<del>[\s\S]*?<\/del>/g, '')), html);
        assert.ok(struckText(html).includes('Inner text.'));
    });

    it('a deleted admonition cannot act through its title', async () => {
        const { html } = await deleted('!!! note "Title with <img src=pic.png> and [^q]"\n    Body text.\n\n[^q]: Q note.');
        assert.ok(!/<img\b|admonition-note|footnote-ref/.test(html), html);
        const text = struckText(html);
        assert.ok(text.includes('Title with <img src=pic.png> and [^q]'), text);
        assert.ok(text.includes('Body text.'), text);
    });

    for (const head of ['::: columns', '::: note Careful', '::: landscape']) {
        it(`a deleted "${head}" container has no live head`, async () => {
            const { html } = await deleted(`${head}\nInside it.\n:::`);
            assert.ok(!/md-columns|admonition|landscape/.test(html.replace(/<del>[\s\S]*?<\/del>/g, '')), html);
            assert.ok(struckText(html).includes('Inside it.'));
        });
    }

    it('a deleted blockquote alert is not an alert', async () => {
        const { html } = await deleted('> [!WARNING]\n> Careful.');
        assert.ok(!/markdown-alert/.test(html), html);
    });
});

describe('main() --diff: deleted content reads no file', () => {
    it('a deleted local image is neither inlined nor read', async () => {
        const html = await exportRedline('img', 'Intro.\n\n![Logo](pic.png)\n\nOutro.\n', 'Intro.\n\nOutro.\n');
        assert.ok(!html.includes(PIC_B64.slice(0, 40)), 'the image bytes are not in the export');
        assert.ok(!/<img[^>]*pic\.png/.test(html));
    });

    it('--strict does not fail on a deleted image whose file is gone', async () => {
        await assert.doesNotReject(exportRedline('strict', 'Intro.\n\n![Gone](missing.png)\n\nText ![x](missing2.png).\n', 'Intro.\n', ['--strict']));
    });

    it('--strict still fails on an added image whose file is gone (the control)', async () => {
        await assert.rejects(exportRedline('strict-ctl', 'Intro.\n', 'Intro.\n\n![Gone](missing.png)\n', ['--strict']),
            (err: unknown) => err instanceof ExitError && err.exitCode === 6);
    });
});

describe('main() --diff: a deleted block at any indentation runs no directive', () => {
    const fence = (indent: string): string =>
        ['```', '[!include](extra.md)', '[!approvals]', '```'].map(l => indent + l).join('\n');

    /** The text of every code block, entities decoded and invisible format characters dropped. */
    const codeText = (html: string): string => [...html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
        .join('\n').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');

    const cases: Array<[string, string, string]> = [
        ['inside a kept admonition (indented 4)',
            `!!! note "Keep"\n    first para\n\n${fence('    ')}\n\n    last para\n`,
            '!!! note "Keep"\n    first para\n\n    last para\n'],
        ['in a deleted `10.` item (content indent 4)',
            `9. nine\n10. ten\n\n${fence('    ')}\n`,
            '9. nine\n'],
        ['in a deleted nested item (`- a` / `  - b`)',
            `- a\n  - b\n\n${fence('    ')}\n`,
            '- a\n'],
        ['inside a ::: container nested in a list item',
            `-   a\n\n    ::: note T\n    kept\n\n${fence('    ')}\n    :::\n`,
            '-   a\n\n    ::: note T\n    kept\n    :::\n'],
        ['indented with tabs inside a kept admonition',
            `!!! note "Keep"\n\tfirst para\n\n${fence('\t')}\n\n\tlast para\n`,
            '!!! note "Keep"\n\tfirst para\n\n\tlast para\n'],
    ];

    it('no line emitted for deleted content starts, at any indentation, as a raw directive or an abbreviation definition', () => {
        const old = `!!! note "Keep"\n    first para\n\n    \`\`\`\n    [!include](extra.md)\n    [!toc]\n    *[ZXQ]: Zebra\n    \`\`\`\n\n    last para\n`;
        const { body } = redlineBody(old, '!!! note "Keep"\n    first para\n\n    last para\n');
        const live = body.split('\n').filter(l => /^[ \t]*(?:\[!|\*\[)/.test(l));
        assert.deepEqual(live, [], body);
        assert.equal(count(body, /\u2060/), 3, body);
    });

    for (const [name, oldBody, newBody] of cases) {
        it(`${name}: no file is read, no approvals warning, the directives shown as code`, async () => {
            // --strict turns the "[!approvals] has nothing to show" warning into exit 6.
            const html = await exportRedline('directive', oldBody, newBody, ['--strict']);
            assert.ok(!html.includes('EXTRA-SENTINEL'), `extra.md was included:\n${html}`);
            const code = codeText(html);
            assert.ok(code.includes('[!include](extra.md)'), `the include is not shown as code:\n${html}`);
            assert.ok(code.includes('[!approvals]'), `the approvals directive is not shown as code:\n${html}`);
            assert.ok(html.includes('rev-removed'), html);
        });
    }
});

// ── 10. Scale ─────────────────────────────────────────────────────────────────

/** `n` paragraphs of 30 words, each drawn from a vocabulary no other call with a different `tag` shares. */
function paragraphs(n: number, tag: string): string[] {
    let seed = tag.split('').reduce((s, c) => s * 31 + c.charCodeAt(0), 7) >>> 0;
    const next = () => (seed = (seed * 1103515245 + 12345) >>> 0);
    return Array.from({ length: n }, () => Array.from({ length: 30 }, () => `${tag}${next() % 5000}`).join(' ') + '.');
}

describe('redlineBody: scale', () => {
    it('a fully rewritten document of 5,000 paragraphs finishes well within 5 s', () => {
        // About 0.3 s with the pairing scan bounded; unbounded it is quadratic
        // and takes about 15 s, so the limit leaves a slow runner 15x headroom.
        const started = Date.now();
        const { stats } = redlineBody(paragraphs(5000, 'o').join('\n\n') + '\n', paragraphs(5000, 'n').join('\n\n') + '\n');
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 5000, `took ${elapsed} ms`);
        assert.deepEqual(stats, { added: 5000, removed: 5000, changed: 0 });
    });

    it('past the alignment cap an unchanged block is never marked or counted', () => {
        const fence = '```js\nconst same = 1;\n```';
        const dup = '```js\nconst dup = 2;\n```';
        const oldP = paragraphs(2300, 'o');
        const newP = paragraphs(2300, 'n');
        const doc = (p: string[]) => [...p.slice(0, 700), dup, ...p.slice(700, 1100), fence, ...p.slice(1100, 1800), dup, ...p.slice(1800)].join('\n\n') + '\n';
        const { body, stats } = redlineBody(doc(oldP), doc(newP));
        assert.equal(stats.changed, 0, JSON.stringify(stats));
        assert.equal(stats.removed, 2300, JSON.stringify(stats));
        assert.equal(stats.added, 2300, JSON.stringify(stats));
        assert.equal(count(body, /const same = 1;/), 1, 'shown once, not as removed + added');
        assert.equal(count(body, /const dup = 2;/), 2);
        for (const m of body.matchAll(/^```js$/gm)) {
            const before = body.slice(0, m.index).trimEnd();
            assert.ok(!before.endsWith('<div class="rev-removed">') && !before.endsWith('<div class="rev-added">'), 'not inside a wrapper');
        }
    });

    it('a pair of identical blocks the pairing meets is never shown as changed', () => {
        // Moved past each other: one of them cannot be aligned, and the leftover must not be paired with its twin.
        const { stats, body } = redlineBody('```\nA\n```\n\n```\nB\n```\n', '```\nB\n```\n\n```\nA\n```\n');
        assert.equal(stats.changed, 0, body);
    });

    it('thousands of nested ::: containers (no indentation at all) degrade instead of crashing', () => {
        const levels = 3000;
        const deep = (w: string) => [
            ...Array.from({ length: levels }, (_, k) => `${':'.repeat(levels + 3 - k)} note`), w,
            ...Array.from({ length: levels }, (_, k) => ':'.repeat(k + 3)),
        ].join('\n') + '\n';
        const started = Date.now();
        const result = redlineBody(deep('old'), deep('new'));
        assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
        assert.ok(result.stats.added + result.stats.removed + result.stats.changed > 0);
        assert.ok(result.body.includes('new'));
    });

    it('one line padded with 450 spaces is not nesting: the rest of the document is still compared', () => {
        const pad = ' '.repeat(450);
        const { stats, body } = redlineBody(`Para one alpha.\n\n${pad}padded\n\nPara two.\n`, `Para one beta.\n\n${pad}padded\n\nPara two.\n`);
        assert.deepEqual(stats, { added: 0, removed: 0, changed: 1 }, body);
        assert.match(body, /<del>alpha\\?\.<\/del> <ins>beta\.<\/ins>/, body);
    });

    for (const [name, line] of [['blockquote', '> '], ['list', '- '], ['admonition', '!!! note ']] as const) {
        it(`thousands of nested ${name} levels degrade to removed + added instead of crashing`, () => {
            const indent = (k: number): string => (name === 'list' ? '  ' : '    ').repeat(k);
            const deep = (w: string) => Array.from({ length: 6000 }, (_, k) => (name === 'blockquote' ? line.repeat(k + 1) : indent(k) + line) + w).join('\n') + '\n';
            const started = Date.now();
            const result = redlineBody(deep('old'), deep('new'));
            assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
            assert.ok(result.stats.added + result.stats.removed + result.stats.changed > 0);
            assert.ok(result.body.includes('new'));
        });
    }
});

// ── 11. Smaller cases ─────────────────────────────────────────────────────────

describe('redlineBody: smaller cases', () => {
    it('an added item keeps its own class next to the redline one', async () => {
        const html = await render(redlineBody('- one\n', '- one\n- two {.mine}\n').body);
        assert.match(html, /<li class="(?:mine rev-added|rev-added mine)">/, html);
    });

    it('a changed item keeps its own class next to the redline one', async () => {
        const html = await render(redlineBody('- one\n- two old {.mine}\n', '- one\n- two new {.mine}\n').body);
        assert.match(html, /<li class="(?:mine rev-changed|rev-changed mine)">/, html);
        assert.equal(count(html, /<p>/), 0, 'the list stays tight');
    });

    it('a deleted stretch sits between the words around it, not glued to one and spaced from punctuation', async () => {
        const html = await render(redlineBody('Uses *foo* and *bar*, yes.\n', 'Uses *foo*, yes.\n').body);
        assert.match(html, /Uses <em>foo<\/em> <del>and <em>bar<\/em><\/del>, yes\./, html);
    });

    it('a line with text between two comments is a visible block: its deletion is shown and counted', async () => {
        const { body, stats } = redlineBody('Kept.\n\n<!-- a --> visible text <!-- b -->\n', 'Kept.\n');
        assert.equal(stats.removed, 1);
        assert.ok((await render(body)).includes('visible text'));
    });

    it('a table whose only change is its alignment row is a changed table', () => {
        const { stats } = redlineBody('Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n', 'Intro.\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n');
        assert.equal(stats.changed, 1);
    });
});

// ── 12. Found by the random-edit battery ──────────────────────────────────────

describe('redlineBody: blocks that ran to the end of their document', () => {
    for (const [name, open] of [['fence', '```'], ['$$ formula', '$$'], ['comment', '<!--'], ['::: container', '::: note Title']] as const) {
        it(`an unclosed ${name} in the new document does not swallow what the redline puts after it`, async () => {
            const oldBody = 'Intro.\n\nGone at the end.\n';
            const newBody = `Intro.\n\n${open}\nopen to the end\n`;
            const html = await render(redlineBody(oldBody, newBody).body);
            assertDivsBalanced(html);
            assert.ok(struckText(html).includes('Gone at the end.'), `the removed paragraph is still shown, struck:\n${html}`);
        });
    }

    it('an unclosed fence inside a container is closed inside it', async () => {
        const html = await render(redlineBody('::: note T\nKept.\n\nGone.\n:::\n', '::: note T\nKept.\n\n```\nopen\n:::\n').body);
        assertDivsBalanced(html);
        assert.ok(struckText(html).includes('Gone.'), html);
    });
});

describe('redlineBody: alerts and tables as markdown-it reads them', () => {
    it('an added alert is still an alert', async () => {
        const html = await render(redlineBody('Intro.\n', 'Intro.\n\n> [!NOTE]\n> Added note.\n').body);
        assert.match(html, /markdown-alert-note/, html);
        assert.match(html, /<ins>Added note\.<\/ins>/);
    });

    it('an added alert whose marker stands alone in its first paragraph is still an alert', async () => {
        const html = await render(redlineBody('Intro.\n', 'Intro.\n\n> [!NOTE]\n>\n> Body paragraph.\n').body);
        assert.match(html, /markdown-alert-note/, html);
    });

    it('an alert changed to a lone marker keeps the new type and strikes the old text below it', async () => {
        const html = await render(redlineBody('Intro.\n\n> [!NOTE] Old title\n> Body.\n', 'Intro.\n\n> [!TIP]\n').body);
        assert.match(html, /markdown-alert-tip/, html);
        const title = /<p class="markdown-alert-title">([\s\S]*?)<\/p>/.exec(html);
        assert.ok(title && !title[1].includes('<del>'), `struck text is not the title:\n${html}`);
        assert.ok(struckText(html).includes('Old title'), html);
    });

    it('an alert whose old first paragraph was removed is still an alert', async () => {
        const html = await render(redlineBody('Intro.\n\n> [!NOTE]\n', 'Intro.\n\n> [!NOTE]\n> A whole new body for the note, many words long.\n').body);
        assert.match(html, /markdown-alert-note/, html);
    });

    it('an alert whose type changed is the new type, with the old marker struck', async () => {
        const html = await render(redlineBody('Intro.\n\n> [!NOTE]\n> Body.\n', 'Intro.\n\n> [!TIP]\n> Body.\n').body);
        assert.match(html, /markdown-alert-tip/, html);
        assert.ok(struckText(html).includes('[!NOTE]'), html);
    });

    it('a pipe line over a bare --- is a heading, not a table, so its deleted words stay out of it', async () => {
        const { body, stats } = redlineBody('Intro.\n\nMode: pdf | html | debug\n---\n', 'Intro.\n\nMode: pdf | html | none\n---\n');
        assert.deepEqual(stats, { added: 0, removed: 0, changed: 1 });
        const html = await render(body);
        assert.ok(!html.includes('<table'), html);
        assert.equal(count(html, /<h2\b/), 1, html);
        assert.ok(!/<h2[\s\S]*?debug[\s\S]*?<\/h2>/.test(html), `the deleted word reaches no heading:\n${html}`);
    });
});

// ── Legend ────────────────────────────────────────────────────────────────────

describe('buildRedlineLegend', () => {
    const labels: RedlineLabels = {
        heading: 'Changes', added: 'Added', removed: 'Removed', changed: 'Changed', comparedWith: 'Compared with',
    };

    it('shows the counts and what the document was compared with, escaped', async () => {
        const legend = buildRedlineLegend({ added: 2, removed: 1, changed: 3 }, 'v1.0 <beta>', labels);
        for (const text of ['Changes', 'Added', 'Removed', 'Changed', 'Compared with']) assert.ok(legend.includes(text), text);
        assert.match(legend, /Added[^0-9]*2/);
        assert.match(legend, /Removed[^0-9]*1/);
        assert.match(legend, /Changed[^0-9]*3/);
        assert.ok(legend.includes('v1.0 &lt;beta&gt;'));
        assert.ok(!legend.includes('<beta>'));
        const html = await render(`${legend}\nBody.\n`);
        assert.match(html, /class="redline-legend"/);
        assert.match(html, /<p>Body\.<\/p>/);
        assert.ok(!/<h[1-6]/.test(html), 'the legend adds no heading to the TOC');
    });
});
