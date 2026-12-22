import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import { convertMarkdownToHtml } from '../markdown';
import { setActiveTheme } from '../theme';
import { MODES, captureWarnings, exportDoc, makeDocDir } from './export-helper';

let dir: string;
before(() => { dir = makeDocDir(); setActiveTheme('default'); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Each `<pre>` of the content, whole. */
function blocks(body: string): string[] {
    return [...body.matchAll(/<pre\b[^>]*>[\s\S]*?<\/pre>/g)].map(m => m[0]);
}
/** The header of a block, as HTML, or null. */
function titleOf(block: string): string | null {
    return /<span class="code-title">([\s\S]*?)<\/span>/.exec(block)?.[1] ?? null;
}
/** What the Copy button copies: the text of `<code>`. */
function codeOf(block: string): string {
    return /<code>([\s\S]*)<\/code>/.exec(block)![1].replace(/<[^>]+>/g, '');
}

const fence = (info: string, code = 'const a = 1;\nconst b = 2;'): string => `\`\`\`${info}\n${code}\n\`\`\`\n`;

// ── The header (ISC-42) ──────────────────────────────────────────────────────

describe('title="…" on a code fence', () => {
    for (const mode of MODES) {
        it(`draws a header on the block, outside the code (${mode})`, async () => {
            const { html, body } = await exportDoc(dir, fence('ts title="src/index.ts"'), '', mode);
            const [block] = blocks(body);
            assert.match(block, /^<pre class="hljs"><span class="code-title">src\/index\.ts<\/span><code>/);
            assert.match(block, /hljs-keyword/, 'still highlighted as TypeScript');
            assert.equal(codeOf(block), 'const a = 1;\nconst b = 2;\n', 'the code is only the code');
            assert.match(html, /<style>[^<]*\.code-title \{/, 'and is styled');
        });
    }

    it('combines with line highlighting, the copy flags and line numbers, in any order', async () => {
        const doc = [fence('ts:2 title="a b.ts" copy'), fence('ts:2 nocopy title="a b.ts"')].join('\n');
        const { html, body } = await exportDoc(dir, doc, 'Code Line Numbers: true');
        const [on, off] = blocks(body);
        assert.match(on,  /^<pre class="hljs" data-copy="on"><span class="code-title">a b\.ts<\/span>/);
        assert.match(off, /^<pre class="hljs" data-copy="off"><span class="code-title">a b\.ts<\/span>/);
        for (const block of [on, off]) {
            assert.equal(block.split('class="code-line').length - 1, 2, 'the header is not a numbered line');
            assert.match(block, /<span class="code-line hljs-line-highlight"><span class="hljs-keyword">const<\/span> b/);
        }
        assert.match(html, /<body[^>]*code-line-numbers/);
    });

    it('does not read its own words as copy flags', async () => {
        const { body } = await exportDoc(dir, fence('sh title="how to copy it"'));
        assert.match(blocks(body)[0], /^<pre class="hljs"><span class="code-title">how to copy it</);
    });

    it('works without a language, and before it', async () => {
        const { body } = await exportDoc(dir, [fence('title="plain text"'), fence('title="x.ts" ts')].join('\n'));
        const [bare, before] = blocks(body);
        assert.equal(titleOf(bare), 'plain text');
        assert.ok(!bare.includes('hljs-keyword'));
        assert.equal(titleOf(before), 'x.ts');
        assert.match(before, /hljs-keyword/);
    });

    it('takes single quotes and a bare word too, and tildes', async () => {
        const { body } = await exportDoc(dir, [fence('ts title=\'say "hi"\''), fence('ts title=main.ts'), '~~~ts title="t.ts"\nx\n~~~\n'].join('\n'));
        assert.deepEqual(blocks(body).map(titleOf), ['say &quot;hi&quot;', 'main.ts', 't.ts']);
    });

    it('leaves markdown-it-attrs its braces', async () => {
        const { body } = await exportDoc(dir, fence('ts title="x.ts" {.wide #snippet}'));
        assert.match(blocks(body)[0], /^<pre [^>]*class="wide"[^>]*><span class="code-title">x\.ts<\/span><code>/);
        assert.match(blocks(body)[0], /^<pre [^>]*id="snippet"/);
    });

    it('works in a nested fence', async () => {
        const { body } = await exportDoc(dir, '- item\n\n  ```ts title="n.ts"\n  x\n  ```\n\n!!! note\n\n    ```ts title="m.ts"\n    x\n    ```\n');
        assert.deepEqual(blocks(body).map(titleOf), ['n.ts', 'm.ts']);
    });

    it('is only shown when it is itself inside a fence', async () => {
        const { body } = await exportDoc(dir, '- item\n\n  ````md\n  ```ts title="n.ts"\n  x\n  ```\n  ````\n');
        assert.equal(blocks(body).length, 1);
        assert.equal(titleOf(blocks(body)[0]), null);
        assert.match(codeOf(blocks(body)[0]), /```ts title=(?:"|&quot;)n\.ts(?:"|&quot;)/);
    });

    it('draws nothing for an empty title, or for a word that merely ends in it', async () => {
        const { html, body } = await exportDoc(dir, [fence('ts title=""'), fence('ts title="  "'), fence('ts subtitle="x"')].join('\n'));
        assert.deepEqual(blocks(body).map(titleOf), [null, null, null]);
        assert.ok(!html.includes('code-title'), 'no style either');
    });
});

// ── Text, never markup (ISC-43) ──────────────────────────────────────────────

describe('a code title is text', () => {
    it('shows markup, entities, Markdown, dollar patterns and backslashes as typed', async () => {
        const titles: Array<[typed: string, shown: string]> = [
            ['<b>x</b>',               '&lt;b&gt;x&lt;/b&gt;'],
            ['&lt;b&gt; &amp; c',      '&amp;lt;b&amp;gt; &amp;amp; c'],
            ['**bold** `c` [l](x)',    '**bold** `c` [l](x)'],
            ['$& $1 $` $$',            '$&amp; $1 $` $$'],
            ['C:\\_work\\.config\\*.x', 'C:\\_work\\.config\\*.x'],
            ['--- ... (c)',            '--- ... (c)'],
        ];
        for (const [typed, shown] of titles) {
            // A backtick may not stand in a backtick fence's info string: tildes.
            const { body } = await exportDoc(dir, `~~~ts title="${typed}"\nx\n~~~\n`);
            assert.equal(titleOf(blocks(body)[0]), shown, typed);
        }
    });
});

// ── Diagram fences ───────────────────────────────────────────────────────────

describe('title="…" on a diagram fence', () => {
    for (const [lang, source] of [['mermaid', 'graph TD; A-->B'], ['dot', 'digraph { a -> b }'], ['graphviz', 'digraph { a -> b }'], ['infographic', 'infographic list']]) {
        it(`changes nothing about a ${lang} diagram, and warns`, async () => {
            const render = (info: string): ReturnType<typeof captureWarnings<string>> =>
                captureWarnings(() => convertMarkdownToHtml('doc.md', `---\nTitle: x\n---\n\n${fence(info, source)}`));
            const titled = await render(`${lang} title="Flow"`);
            const bare   = await render(lang);
            assert.equal(titled.result, bare.result);
            assert.deepEqual(bare.warnings, []);
            assert.equal(titled.warnings.length, 1);
            assert.match(titled.warnings[0], /"Flow".*Figure:/);
        });
    }
});

describe('a document without code titles', () => {
    it('carries no trace of them', async () => {
        for (const mode of MODES) {
            const { html } = await exportDoc(dir, fence('ts:1 copy'), '', mode);
            assert.ok(!html.includes('code-title'), mode);
        }
    });
});
