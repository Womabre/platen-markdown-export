import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as path from 'path';
import { extractFrontmatter } from '../frontmatter';
import { convertMarkdownToHtml, sourceForAudience } from '../markdown';
import { tocHeadings } from '../html';
import { applyPdfForms } from '../pdf-forms';
import { findRefProblems } from '../numbered-refs';
import { applyCaptions } from '../markdown-extras';
import { outputPathFor } from '../plan';
import { attrOf, findTags } from '../attributes';
import { LINE_ATTR } from '../source-lines';
import { captureWarnings, exportDoc, makeDocDir } from './export-helper';

// What the two reviews of 1.9.0 found, each as the input that showed it.

const SECRET = 'SECRET margin 18%';

describe('a hidden block and the ways around the filter', () => {
    let dir: string;
    before(() => {
        dir = makeDocDir();
        fs.writeFileSync(path.join(dir, 'notes.md'), [
            '::: only internal', '<!-- #region pricing -->', 'Cost price is 310.', '<!-- #endregion -->', ':::', '',
            '<!-- #region terms -->', 'Payment within 30 days.', '<!-- #endregion -->', '',
        ].join('\n'));
    });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const WITH_TOC = [
        '---', 'Title: T', 'Mode: pdf', 'Attach Source: true', '---', '',
        '# Doc', '',
        '## Table of Contents', '',
        '- [Intro](#intro)', `- [${SECRET}](#secret-margin-18)`, '- [End](#end)', '',
        '## Intro', '', 'text', '',
        '::: only internal', '', `## ${SECRET}`, '', 'body', '', ':::', '',
        '## End', '', 'end', '',
    ].join('\n');

    it('writes the typed table of contents of an attached source from what the pages list', async () => {
        // As the export does it: the headings of the page before they are numbered.
        const file = path.join(dir, 't.md');
        const fm = { ...extractFrontmatter(file, WITH_TOC), audience: 'customer' };
        const { result: html } = await captureWarnings(() => convertMarkdownToHtml(file, WITH_TOC, fm));
        const attached = sourceForAudience(WITH_TOC, 'customer', 't.md', tocHeadings(html));
        assert.ok(!attached.includes('SECRET'), 'the hidden heading is named in the attached table of contents');
        assert.ok(attached.includes('- [Intro](#intro)\n- [End](#end)\n'), attached);
    });

    it('leaves a typed table of contents alone when nothing is left out', () => {
        assert.equal(sourceForAudience(WITH_TOC, 'internal', 't.md', [{ level: 2, id: 'x', text: 'X' }]), WITH_TOC);
    });

    it('filters a block that follows raw HTML in a file with CRLF line ends', async () => {
        const body = ['<div class="x">', 'hello', '</div>', '::: only internal', 'SECRET1 text', ':::', '', 'after', ''].join('\r\n');
        const out = await exportDoc(dir, body, 'Audience: customer');
        assert.ok(!out.html.includes('SECRET1'));
        assert.ok(out.body.includes('after'));
    });

    it('reads a marker written with a no-break space', async () => {
        const out = await exportDoc(dir, ':::\u00a0only internal\nSECRET2 text\n:::\n\nafter\n', 'Audience: customer');
        assert.ok(!out.html.includes('SECRET2'));
    });

    it('filters a marker a variable holds, keeps its definitions out of the glossary, and warns', async () => {
        const body = '{{o}}\n*[SECRETABBR]: SECRETDEF\n\nSECRETBODY SECRETABBR\n:::\n\nafter\n';
        const out = await exportDoc(dir, body, 'Audience: customer\nVariables:\n    o: "::: only internal"');
        assert.ok(!/SECRET(?:ABBR|DEF|BODY)/.test(out.html), 'text of the block is in the export');
        assert.equal(out.warnings.filter(w => /holds an audience marker/.test(w)).length, 1);
    });

    it('names no region of a hidden block in the warning for a region the file does not have', async () => {
        const out = await exportDoc(dir, '[!include](notes.md#region=nope)', 'Audience: customer');
        const warning = out.warnings.find(w => /region/.test(w)) ?? '';
        assert.match(warning, /"terms"/);
        assert.doesNotMatch(warning, /pricing/);
    });
});

describe('a form in the PDF', () => {
    it('makes no field of <isindex>, which the PDF renderer would turn into a form with a submit button', () => {
        const html = applyPdfForms('<p>x</p>\n<isindex action="https://example.invalid/collect" type="submit" value="Send">', 'en');
        assert.doesNotMatch(html, /<isindex/i);
        assert.match(html, /<wbr data-form-static action=/);
    });
});

describe('the default output name', () => {
    it('keeps a Revision that holds a path inside the document\'s folder', () => {
        const out = outputPathFor('html', {
            inputFile: '/docs/one/two/r.md', htmlFile: '/docs/one/two/r.html', revision: '/../../../revesc',
            audienceMark: null, patternName: null, cliOutput: undefined,
        } as unknown as Parameters<typeof outputPathFor>[1]);
        assert.equal(path.dirname(out), path.join('/docs', 'one', 'two'));
    });
});

describe('the line a lint finding is reported on', () => {
    const lineOf = async (source: string, src: string): Promise<string | null> => {
        const file = path.join('/nowhere', 'lines.md');
        const fm = extractFrontmatter(file, source);
        const { result } = await captureWarnings(() => convertMarkdownToHtml(file, source, fm, undefined, { sourceLines: true }));
        const img = findTags(result, 'img').find(tag => attrOf(tag, 'src') === src);
        return img ? attrOf(img, LINE_ATTR) : null;
    };

    it('is the image\'s own line for an image that a step moved beside its text', async () => {
        const source = [
            '---', 'Title: S', '---', '',                       // 1-4
            '# T', '',                                          // 5-6
            '::: steps', '1. One', '', '   ![](one.png)', '',   // 7-11
            '   tail', '', '2. Two', '', '   ![](two.png)',     // 12-16
            ':::', '',
        ].join('\n');
        assert.equal(await lineOf(source, 'one.png'), '10');
        assert.equal(await lineOf(source, 'two.png'), '16');
    });

    it('holds when a review mark adds as many lines as the frontmatter took away', async () => {
        const source = [
            '---', 'Title: S', '---',                           // 1-3
            '# T', '', '![](a.png)', '',                        // 4-7
            '::: note {>>why<<}', 'text', ':::', '',            // 8-11
            '![](b.png)', '',                                   // 12
        ].join('\n');
        assert.equal(await lineOf(source, 'a.png'), '6');
        assert.equal(await lineOf(source, 'b.png'), '12');
    });

    it('is the image\'s own line inside a block review mark', async () => {
        const source = [
            '---', 'Title: S', '---', '',                       // 1-4
            '# T', '', '{++', '## New', '',                     // 5-9
            'para ![](c.png)', '', '- a', '- b', '++}', '',     // 10-15
            '![](d.png)', '',                                   // 16
        ].join('\n');
        assert.equal(await lineOf(source, 'c.png'), '10');
        assert.equal(await lineOf(source, 'd.png'), '16');
    });
});

describe('review marks and numbered references', () => {
    let dir: string;
    before(() => { dir = makeDocDir(); });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('draws a block mark around a figure and its caption, and the figure keeps its number', async () => {
        const out = await exportDoc(dir, 'See [](#fig-p){.ref}.\n\n{++\n![x](a.png)\n\nFigure: Pump {#fig-p}\n++}\n\nend\n');
        assert.doesNotMatch(out.body, /\{\+\+|\+\+\}/, 'the braces are on the page');
        assert.match(out.body, /class="[^"]*\brev-added\b[^"]*\breview-block\b/);
        assert.match(out.body, /<a href="#fig-p" class="ref">Figure 1<\/a>/);
        assert.deepEqual(out.warnings.filter(w => /reference|review/i.test(w)), []);
    });

    it('does not call a reference to a diagram\'s caption a problem before the diagram is drawn', () => {
        const html = applyCaptions([
            '<p>See <a href="#fig-flow" class="ref"></a>, <a href="#para" class="ref"></a> and <a href="#nope" class="ref"></a>.</p>',
            '<pre><code class="language-mermaid">graph TD; A--&gt;B;</code></pre>',
            '<p id="fig-flow">Figure: Flow</p>',
            '<p id="para">A plain paragraph.</p>',
        ].join('\n'), 'en');
        const kinds = (problems: ReturnType<typeof findRefProblems>): string[] => problems.map(p => p.kind).sort();
        assert.deepEqual(kinds(findRefProblems(html, { diagramsPending: true })), ['missing', 'unlabelled']);
        assert.deepEqual(kinds(findRefProblems(html)), ['missing', 'unlabelled', 'unlabelled']);
    });
});
