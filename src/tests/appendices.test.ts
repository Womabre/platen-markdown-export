import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as path from 'path';
import { numberHeadings } from '../html';
import { setActiveTheme } from '../theme';
import { MODES, exportDoc, headingTexts, makeDocDir, plain, tocTexts } from './export-helper';

let dir: string;
before(() => { dir = makeDocDir(); setActiveTheme('default'); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const ON = 'Numbered Headings: true';

const DOC = `# Manual

## Contents

- [Use](#use)
- [Care](#care)

## Use

### Start

## Drawings {.appendix}

### Pump

#### Impeller

### Valve

## Parts {.appendix}

### Seals
`;

// ── Labels (ISC-40) ──────────────────────────────────────────────────────────

describe('a heading marked {.appendix}', () => {
    for (const mode of MODES) {
        it(`is lettered, with its sub-headings, when headings are numbered (${mode})`, async () => {
            const { body } = await exportDoc(dir, DOC, ON, mode);
            assert.deepEqual(headingTexts(body), [
                'Manual', 'Contents', '1 Use', '1.1 Start',
                'Appendix A. Drawings', 'A.1 Pump', 'A.1.1 Impeller', 'A.2 Valve',
                'Appendix B. Parts', 'B.1 Seals',
            ]);
        });

        it(`is lettered alone when they are not (${mode})`, async () => {
            const { body } = await exportDoc(dir, DOC, '', mode);
            assert.deepEqual(headingTexts(body), [
                'Manual', 'Contents', 'Use', 'Start',
                'Appendix A. Drawings', 'Pump', 'Impeller', 'Valve', 'Appendix B. Parts', 'Seals',
            ]);
        });

        for (const numbering of ['', ON]) {
            it(`reads the same in the table of contents (${mode}, ${numbering || 'not numbered'})`, async () => {
                const { body } = await exportDoc(dir, DOC, numbering, mode);
                assert.deepEqual(tocTexts(body), headingTexts(body).slice(2));
                assert.ok(tocTexts(body).includes('Appendix B. Parts'));
            });
        }
    }

    it('is labelled in the document\'s Lang', async () => {
        for (const [lang, word] of [['nl', 'Bijlage'], ['nl-BE', 'Bijlage'], ['de', 'Anhang'], ['fr', 'Annexe'], ['es', 'Anexo'], ['sv', 'Appendix']]) {
            const { body } = await exportDoc(dir, '## Een {.appendix}\n', `Lang: ${lang}`);
            assert.deepEqual(headingTexts(body), [`${word} A. Een`], lang);
        }
    });

    it('keeps the anchor its text gives it, and its other classes', async () => {
        const { body } = await exportDoc(dir, '## Drawings {.appendix .page-break-before}\n');
        assert.match(body, /<h2 class="appendix page-break-before" id="drawings"/);
    });

    it('is not lettered twice, as when an exported page is the input', () => {
        const once = numberHeadings('<h2 class="appendix" id="a">A</h2><h3 id="b">B</h3>', { numbered: false });
        assert.match(once, /Appendix A\.<\/span> A<\/h2><h3 id="b">B<\/h3>/);
        assert.equal(numberHeadings(once, { numbered: false }), once);
    });

    it('goes on to AA after Z', async () => {
        const { body } = await exportDoc(dir, Array.from({ length: 28 }, (_, i) => `## H${i} {.appendix}`).join('\n\n'));
        const texts = headingTexts(body);
        assert.equal(texts[25], 'Appendix Z. H25');
        assert.equal(texts[26], 'Appendix AA. H26');
        assert.equal(texts[27], 'Appendix AB. H27');
    });
});

// ── Structure ────────────────────────────────────────────────────────────────

describe('what belongs to an appendix', () => {
    const texts = async (doc: string): Promise<string[]> => headingTexts((await exportDoc(dir, doc, ON)).body);

    it('ends at the next heading of its level, which numbers on as if it were not there', async () => {
        assert.deepEqual(await texts('## One\n\n## Extra {.appendix}\n\n### Sub\n\n## Two\n\n### Sub two\n'),
            ['1 One', 'Appendix A. Extra', 'A.1 Sub', '2 Two', '2.1 Sub two']);
    });

    it('can sit one level down, under a section that collects them', async () => {
        assert.deepEqual(await texts('## Appendices\n\n### Drawings {.appendix}\n\n#### Pump\n\n### Parts {.appendix}\n\n### Plain\n'),
            ['1 Appendices', 'Appendix A. Drawings', 'A.1 Pump', 'Appendix B. Parts', '1.1 Plain']);
    });

    it('can be a whole document: a level 1 heading, as an included file has', async () => {
        fs.writeFileSync(path.join(dir, 'manual.md'), '# Pump manual {.appendix}\n\n## Start\n\n### Power\n');
        assert.deepEqual(await texts('# Doc\n\n## One\n\n[!include](manual.md)\n'),
            ['Doc', '1 One', 'Appendix A. Pump manual', 'A.1 Start', 'A.1.1 Power']);
    });

    it('restarts the sub-numbers under each level', async () => {
        assert.deepEqual(await texts('## X {.appendix}\n\n### A\n\n#### B\n\n### C\n\n#### D\n'),
            ['Appendix A. X', 'A.1 A', 'A.1.1 B', 'A.2 C', 'A.2.1 D']);
    });

    it('takes a marked heading inside an appendix as the next appendix, and returns to the outer one after it', async () => {
        assert.deepEqual(await texts('## X {.appendix}\n\n### In\n\n### Y {.appendix}\n\n#### Deep\n\n### Back\n'),
            ['Appendix A. X', 'A.1 In', 'Appendix B. Y', 'B.1 Deep', 'A.2 Back']);
    });
});

describe('a numbered reference to an appendix', () => {
    it('shows its letter label, and a sub-heading its number', async () => {
        const doc = 'See [](#drawings){.ref}, [](#pump){.ref} and [in](#drawings){.ref}.\n\n## Drawings {.appendix}\n\n### Pump\n';
        const on = await exportDoc(dir, doc, `${ON}\nLang: nl`);
        assert.equal(plain(/<p>See[\s\S]*?<\/p>/.exec(on.body)![0]), 'See Bijlage A, A.1 and in Bijlage A.');
        const off = await exportDoc(dir, doc);
        assert.equal(plain(/<p>See[\s\S]*?<\/p>/.exec(off.body)![0]), 'See Appendix A, Pump and in Appendix A.');
        assert.deepEqual([...on.warnings, ...off.warnings], []);
    });
});

// ── Without it (ISC-41) ──────────────────────────────────────────────────────

describe('a document without an appendix', () => {
    it('numbers as before', () => {
        const html = '<h1 id="t">T</h1><h2 id="a">A</h2><h3 id="b">B</h3><h2 id="c">C</h2>';
        assert.equal(numberHeadings(html),
            '<h1 id="t">T</h1><h2 id="a"><span class="heading-number">1</span> A</h2>'
            + '<h3 id="b"><span class="heading-number">1.1</span> B</h3><h2 id="c"><span class="heading-number">2</span> C</h2>');
    });

    it('gets no number at all when headings are not numbered', async () => {
        const { body } = await exportDoc(dir, '## One\n\n### Two\n');
        assert.ok(!body.includes('heading-number'));
    });

    it('is not made one by the class elsewhere, a class that only contains the word, or the syntax shown as code', async () => {
        const doc = 'A paragraph. {.appendix}\n\n## One {.appendix-list}\n\n- x\n\n  ```md\n  ## Two {.appendix}\n  ```\n\n`## Three {.appendix}`\n';
        const { body } = await exportDoc(dir, doc);
        assert.deepEqual(headingTexts(body), ['One']);
        assert.ok(!body.includes('Appendix A'));
        assert.ok(body.includes('## Two {.appendix}'));
    });
});
