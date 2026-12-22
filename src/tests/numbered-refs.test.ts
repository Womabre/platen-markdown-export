import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as path from 'path';
import { main } from '../index';
import { applyCaptions } from '../markdown-extras';
import { resolveNumberedRefs } from '../numbered-refs';
import { setActiveTheme } from '../theme';
import { MODES, captureWarnings, contentOf, exportDoc, exportModes, makeDocDir, plain, tocTexts } from './export-helper';

let dir: string;
before(() => { dir = makeDocDir(); setActiveTheme('default'); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const FIGURE = (caption: string): string => `![A picture](pic.png)\n\nFigure: ${caption}\n`;
const TABLE  = (caption: string): string => `| a | b |\n|---|---|\n| 1 | 2 |\n\nTable: ${caption}\n`;

/** The text of each `.ref` link in the content, in order. */
function refs(body: string): string[] {
    return [...body.matchAll(/<a\b[^>]*\bclass="[^"]*\bref\b(?!-)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map(m => plain(m[1]));
}

// ── Author-given caption ids (ISC-36) ────────────────────────────────────────

describe('a caption with an id of its own', () => {
    it('is numbered, carries that id, and shows no braces', async () => {
        const { body } = await exportDoc(dir, `${FIGURE('Pump layout {#fig-pump}')}\n${TABLE('Sizes {#tbl-size}')}`);
        assert.match(body, /<p class="caption caption-figure" id="fig-pump"><span class="caption-label">Figure 1\.<\/span> Pump layout<\/p>/);
        assert.match(body, /<p class="caption caption-table" id="tbl-size"><span class="caption-label">Table 1\.<\/span> Sizes<\/p>/);
        assert.ok(!body.includes('{#'));
    });

    it('keeps a class given beside the id', async () => {
        const { body } = await exportDoc(dir, FIGURE('Pump {#fig-pump .wide}'));
        assert.match(body, /<p id="fig-pump" class="caption caption-figure wide"><span class="caption-label">Figure 1\./);
    });

    it('counts with the captions that have none', async () => {
        const { body } = await exportDoc(dir, [FIGURE('One'), FIGURE('Two {#two}'), FIGURE('Three')].join('\n'));
        assert.match(body, /id="figure-1"><span class="caption-label">Figure 1\./);
        assert.match(body, /id="two"><span class="caption-label">Figure 2\./);
        assert.match(body, /id="figure-3"><span class="caption-label">Figure 3\./);
    });

    it('is linked by that id from the List of Figures and the List of Tables', async () => {
        const doc = `## Contents\n\n- [One](#one)\n- [Two](#two)\n\n## One\n\n${FIGURE('Pump {#fig-pump}')}\n${TABLE('Sizes {#tbl-size}')}\n${FIGURE('Plain')}`;
        const { body } = await exportDoc(dir, doc, 'List of Tables: true\nList of Figures: true');
        assert.match(body, /<li><a href="#fig-pump">Figure 1\. Pump<\/a><\/li>\n<li><a href="#figure-2">Figure 2\. Plain<\/a><\/li>/);
        assert.match(body, /<li><a href="#tbl-size">Table 1\. Sizes<\/a><\/li>/);
    });

    it('never shares its id with a generated one', async () => {
        const { body } = await exportDoc(dir, `${FIGURE('One {#figure-2}')}\n${FIGURE('Two')}`);
        const ids = [...body.matchAll(/<p class="caption caption-figure" id="([^"]*)"/g)].map(m => m[1]);
        assert.equal(ids[0], 'figure-2');
        assert.equal(new Set(ids).size, 2, ids.join());
    });

    it('leaves a caption line with attributes but no id as it was', () => {
        const html = '<p><img src="x.png" alt="x"></p>\n<p class="wide">Figure: Pump</p>';
        assert.equal(applyCaptions(html), html);
    });
});

// ── What a reference renders (ISC-35) ────────────────────────────────────────

describe('a numbered reference', () => {
    const DOC = [
        '# Doc', 'Forward: [](#fig-b){.ref}, [](#tbl-a){.ref}.',
        '## First', FIGURE('A {#fig-a}'), FIGURE('B {#fig-b}'), TABLE('T {#tbl-a}'),
        '### Deep part', 'Backward: [](#fig-a){.ref}, [](#tbl-a){.ref}, [](#deep-part){.ref}, [](#second){.ref}.',
        '## Second', 'End.',
    ].join('\n\n');

    for (const mode of MODES) {
        it(`shows the caption's own label and number, forward and backward (${mode})`, async () => {
            const { body, warnings } = await exportDoc(dir, DOC, 'Numbered Headings: true', mode);
            assert.deepEqual(refs(body), ['Figure 2', 'Table 1', 'Figure 1', 'Table 1', '1.1', '2']);
            assert.match(body, /<a href="#fig-b" class="ref">Figure 2<\/a>/, 'linked');
            assert.deepEqual(warnings, []);
        });
    }

    it('follows Lang', async () => {
        for (const [lang, figure, table] of [['nl', 'Figuur', 'Tabel'], ['de', 'Abbildung', 'Tabelle'], ['fr', 'Figure', 'Tableau'], ['es', 'Figura', 'Tabla']]) {
            const { body } = await exportDoc(dir, DOC, `Lang: ${lang}`);
            assert.deepEqual(refs(body).slice(0, 2), [`${figure} 2`, `${table} 1`], lang);
        }
    });

    it('shows a heading\'s text when headings are not numbered', async () => {
        const { body, warnings } = await exportDoc(dir, DOC);
        assert.deepEqual(refs(body).slice(-2), ['Deep part', 'Second']);
        assert.deepEqual(warnings, []);
    });

    it('keeps the author\'s text in front, markup included', async () => {
        const { body } = await exportDoc(dir, `See [as *shown* in](#f){.ref}.\n\n${FIGURE('A {#f}')}`);
        assert.match(body, /<a href="#f" class="ref">as <em>shown<\/em> in Figure 1<\/a>/);
    });

    it('does not repeat a label the text already ends with', async () => {
        const doc = `[Figure 1](#f){.ref} [see Figure 1](#f){.ref} [Use](#use){.ref}\n\n${FIGURE('A {#f}')}\n## Use\n`;
        const { html, body } = await exportDoc(dir, doc);
        assert.deepEqual(refs(body), ['Figure 1', 'see Figure 1', 'Use']);
        // Which also makes a second pass, over a page this tool exported, change nothing.
        assert.equal(resolveNumberedRefs(html), html);
    });

    it('combines with .page-ref', async () => {
        const { html, body } = await exportDoc(dir, `See [](#f){.ref .page-ref} and [x](#f){.page-ref .ref}.\n\n${FIGURE('A {#f}')}`, '', 'pdf');
        assert.match(body, /<a href="#f" class="ref page-ref">Figure 1<\/a> and <a href="#f" class="page-ref ref">x Figure 1<\/a>/);
        assert.match(html, /a\.page-ref::after \{ content: " \(page " target-counter/);
    });

    it('leaves a .page-ref link alone', async () => {
        const { body } = await exportDoc(dir, `See [x](#f){.page-ref}.\n\n${FIGURE('A {#f}')}`);
        assert.match(body, /<a href="#f" class="page-ref">x<\/a>/);
    });

    it('reaches a caption without an id by its generated one, and an id that needs encoding', async () => {
        const { body, warnings } = await exportDoc(dir, `[](#figure-1){.ref} [](#übersicht){.ref}\n\n${FIGURE('A')}\n## Übersicht\n`, 'Numbered Headings: true');
        assert.deepEqual(refs(body), ['Figure 1', '1']);
        assert.deepEqual(warnings, []);
    });

    it('in a heading, shows the same number in the table of contents', async () => {
        const { body } = await exportDoc(dir, `## Contents\n\n- [x](#x)\n- [y](#y)\n\n## Reading [](#f){.ref}\n\n${FIGURE('A {#f}')}`);
        assert.deepEqual(tocTexts(body), ['Reading Figure 1']);
    });

    it('shows heading text as text, `$` patterns and escaped tags included', async () => {
        const { body } = await exportDoc(dir, '[](#costs){.ref}\n\n## Cost $& \\<b\\>x\\</b\\> $1 {#costs}\n');
        assert.deepEqual(refs(body), ['Cost $&amp; &lt;b&gt;x&lt;/b&gt; $1']);
    });
});

// ── Problems (ISC-36) ────────────────────────────────────────────────────────

describe('a reference that cannot be resolved', () => {
    it('warns once per export and shows the anchor, never an empty link', async () => {
        const both = await exportModes(dir, 'See [](#fig-pmup){.ref}.\n', '', MODES);
        for (const mode of MODES) assert.deepEqual(refs(both[mode].body), ['#fig-pmup'], mode);
        assert.equal(both.html.warnings.length, 1, both.html.warnings.join('\n'));
        assert.match(both.html.warnings[0], /WARNING: .*"#fig-pmup"/);
    });

    it('keeps the author\'s text, still with the warning', async () => {
        const { body, warnings } = await exportDoc(dir, 'See [the pump](#fig-pmup){.ref}.\n');
        assert.deepEqual(refs(body), ['the pump']);
        assert.equal(warnings.length, 1);
    });

    it('shows a strange anchor as text', async () => {
        const { body } = await exportDoc(dir, 'See [](#%3Cb%3Ex){.ref}.\n');
        assert.match(body, /class="ref">#&lt;b&gt;x<\/a>/);
    });

    it('warns when the target is neither a caption nor a heading', async () => {
        const { body, warnings } = await exportDoc(dir, 'See [](#note){.ref}.\n\nA paragraph. {#note}\n');
        assert.deepEqual(refs(body), ['#note']);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /"#note"/);
    });

    it('warns when the # was forgotten and the link would be empty', async () => {
        const { body, warnings } = await exportDoc(dir, `See [](fig-a){.ref}.\n\n${FIGURE('A {#fig-a}')}`);
        assert.deepEqual(refs(body), ['fig-a']);
        assert.equal(warnings.length, 1);
    });

    it('leaves a link to another document alone', async () => {
        const { body, warnings } = await exportDoc(dir, 'See [site](https://example.com){.ref}.\n');
        assert.match(body, /<a href="https:\/\/example\.com" class="ref">site<\/a>/);
        assert.deepEqual(warnings, []);
    });

    it('warns when two elements carry the id', async () => {
        const { body, warnings } = await exportDoc(dir, `[](#f){.ref}\n\n${FIGURE('A {#f}')}\n${FIGURE('B {#f}')}`);
        assert.deepEqual(refs(body), ['Figure 1']);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /"#f"/);
    });
});

// ── Where the syntax is only shown ───────────────────────────────────────────

describe('reference and caption syntax inside code', () => {
    it('is shown as typed, at any nesting depth, and raises nothing', async () => {
        const sample = '[](#nowhere){.ref}\nFigure: x {#y}';
        const nested = (indent: string): string => ['```md', ...sample.split('\n'), '```'].map(l => indent + l).join('\n');
        const doc = `Inline \`[](#nowhere){.ref}\`.\n\n${nested('')}\n\n- item\n\n${nested('  ')}\n\n  - deeper\n\n${nested('    ')}\n\n!!! note\n\n${nested('    ')}\n`;
        const { body, warnings } = await exportDoc(dir, doc);
        // The highlighter puts spans in the sample, so the text is what counts.
        assert.equal(plain(body).split('[](#nowhere){.ref}').length - 1, 5, body);
        assert.equal(plain(body).split('Figure: x {#y}').length - 1, 4, body);
        assert.deepEqual(refs(body), []);
        assert.deepEqual(warnings, []);
    });

    it('is not acted on inside an HTML comment', async () => {
        const { warnings } = await exportDoc(dir, '<!-- <a href="#gone" class="ref"></a> -->\n\nText.\n');
        assert.deepEqual(warnings, []);
    });
});

// ── Neighbours ───────────────────────────────────────────────────────────────

describe('a list of references is not a table of contents', () => {
    const LIST = '- [](#fig-a){.ref}\n- [](#fig-b){.ref}\n';

    it('in a document without one', async () => {
        const { body } = await exportDoc(dir, `See:\n\n${LIST}\n## One\n\n${FIGURE('A {#fig-a}')}\n${FIGURE('B {#fig-b}')}`);
        assert.deepEqual(refs(body), ['Figure 1', 'Figure 2']);
        assert.ok(!body.includes('<nav class="toc">'));
    });

    it('in an included document', async () => {
        fs.writeFileSync(path.join(dir, 'part.md'), `# Part\n\n${LIST}\n${FIGURE('A {#fig-a}')}\n${FIGURE('B {#fig-b}')}`);
        const { body } = await exportDoc(dir, '# Doc\n\nIntro.\n\n[!include](part.md)\n');
        assert.deepEqual(refs(body), ['Figure 1', 'Figure 2']);
    });
});

describe('--lint and numbered references', () => {
    async function lint(body: string, ...extra: string[]): Promise<string[]> {
        const file = path.join(dir, 'lint.md');
        fs.writeFileSync(file, `---\nTitle: Lint\nMode: html\n---\n\n${body}\n`);
        return (await captureWarnings(() => main({ argv: ['--lint', '--quiet', ...extra, file] }))).warnings;
    }

    it('finds no empty link in a reference that resolves', async () => {
        assert.deepEqual(await lint(`[](#fig-a){.ref}\n\n${FIGURE('A {#fig-a}')}`), []);
    });

    it('reports a dangling one once, as the broken anchor it is', async () => {
        const warnings = await lint('[](#fig-a){.ref}');
        assert.equal(warnings.length, 1, warnings.join('\n'));
        assert.match(warnings[0], /lint\(broken-anchor\)/);
        assert.deepEqual(await lint('[](#fig-a){.ref}', '--lint-skip', 'broken-anchor'), []);
    });

    it('reports a target that has no number', async () => {
        const warnings = await lint('[](#note){.ref}\n\nText. {#note}');
        assert.equal(warnings.length, 1, warnings.join('\n'));
        assert.match(warnings[0], /has no number to show/);
    });
});

describe('a redline keeps caption ids and references working', () => {
    async function redline(oldBody: string, newBody: string): Promise<{ body: string; warnings: string[] }> {
        const folder = fs.mkdtempSync(path.join(dir, 'redline-'));
        fs.copyFileSync(path.join(dir, 'pic.png'), path.join(folder, 'pic.png'));
        const head = '---\nTitle: Redline\nMode: html\n---\n\n';
        fs.writeFileSync(path.join(folder, 'old.md'), head + oldBody);
        fs.writeFileSync(path.join(folder, 'doc.md'), head + newBody);
        const { warnings } = await captureWarnings(() =>
            main({ argv: ['--quiet', '--no-bump', '--diff', path.join(folder, 'old.md'), path.join(folder, 'doc.md')] }));
        const out = fs.readdirSync(folder).find(f => f.endsWith('_redline.html'))!;
        return { body: contentOf(fs.readFileSync(path.join(folder, out), 'utf8')), warnings };
    }

    it('with a changed caption', async () => {
        const { body, warnings } = await redline(
            `See [](#fig-a){.ref}.\n\n${FIGURE('Old words {#fig-a}')}`, `See [](#fig-a){.ref}.\n\n${FIGURE('New words {#fig-a}')}`);
        assert.match(body, /<p class="caption caption-figure" id="fig-a">/);
        assert.deepEqual(refs(body), ['Figure 1']);
        assert.ok(!body.includes('{#fig-a}'), body);
        assert.deepEqual(warnings, []);
    });

    it('with words and a reference added around an unchanged one', async () => {
        const figures = `${FIGURE('A {#fig-a}')}\n${FIGURE('B {#fig-b}')}`;
        const { body, warnings } = await redline(
            `See [](#fig-a){.ref} here.\n\n${figures}`, `See the drawing [](#fig-a){.ref} and [](#fig-b){.ref} here.\n\n${figures}`);
        assert.deepEqual(refs(body), ['Figure 1', 'Figure 2']);
        assert.ok(!body.includes('{.ref}'), body);
        assert.match(body, /<ins>and <a href="#fig-b" class="ref">Figure 2<\/a><\/ins>/);
        assert.deepEqual(warnings, []);
    });

    it('with an added figure and an added reference', async () => {
        const { body, warnings } = await redline('Intro words.\n', `Intro words. See [](#fig-a){.ref}.\n\n${FIGURE('New {#fig-a}')}`);
        assert.match(body, /<p class="caption caption-figure" id="fig-a">/);
        assert.deepEqual(refs(body), ['Figure 1']);
        assert.ok(!body.includes('{#fig-a}'), body);
        assert.deepEqual(warnings, []);
    });
});
