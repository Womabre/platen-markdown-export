import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { redlineBody, buildRedlineLegend, REDLINE_CSS, type RedlineLabels } from '../redline';
import { convertMarkdownToHtml, buildGlossary } from '../markdown';
import { applyCaptions } from '../markdown-extras';

let tmpDir: string;
let docFile: string;

before(() => {
    tmpDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-test-'));
    docFile = path.join(tmpDir, 'doc.md');
    fs.writeFileSync(path.join(tmpDir, 'part.md'), '## Included Part\n\nINCLUDED-SENTINEL\n');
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
    const cases: Array<[string, string, string, RegExp, RegExp]> = [
        ['code span', 'Run `foo bar` now.', 'Run `foo baz` now.', /<del>`foo bar`<\/del>/, /<ins>`foo baz`<\/ins>/],
        ['link',      'See [the old docs](https://example.com/a) today.', 'See [the new docs](https://example.com/a) today.',
            /<del>\[the old docs\]\(https:\/\/example\.com\/a\)<\/del>/, /<ins>\[the new docs\]\(https:\/\/example\.com\/a\)<\/ins>/],
        ['image',     'Logo ![a b](x.png) here.', 'Logo ![a c](x.png) here.', /<del>!\[a b\]\(x\.png\)<\/del>/, /<ins>!\[a c\]\(x\.png\)<\/ins>/],
        ['inline HTML', 'A <span class="k">word</span> b.', 'A <span class="j">word</span> b.',
            /<del><span class="k"><\/del>/, /<ins><span class="j"><\/ins>/],
        ['math',      'Then $x + 1$ holds.', 'Then $x + 2$ holds.', /<del>\$x \+ 1\$<\/del>/, /<ins>\$x \+ 2\$<\/ins>/],
    ];
    for (const [name, oldText, newText, del, ins] of cases) {
        it(`never splits a ${name}`, () => {
            const { body } = redlineBody(`${oldText}\n`, `${newText}\n`);
            assert.match(body, del, body);
            assert.match(body, ins, body);
        });
    }

    it('a changed link still renders as a link on both sides', async () => {
        const { body } = redlineBody('See [old](https://e.com/a).\n', 'See [new](https://e.com/b).\n');
        const html = await render(body);
        assert.match(html, /<del><a href="https:\/\/e\.com\/a">old<\/a><\/del>/);
        assert.match(html, /<ins><a href="https:\/\/e\.com\/b">new<\/a><\/ins>/);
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
        assert.match(body, /\\\[!approvals\\\]/);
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
