import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { applyPdfForms, hasFormFields, pdfFormsProblem, pdfFormsRefusal } from '../pdf-forms';
import { buildApprovalsBlock } from '../front-blocks';
import { replaceTaskListInputs } from '../html';
import { attrOf, findTags, hasAttr } from '../attributes';
import { buildWeasyprintArgs } from '../weasyprint';
import { PDF_VARIANTS } from '../config';
import { extractFrontmatter } from '../frontmatter';
import { convertMarkdownToHtml } from '../markdown';
import { buildHtmlExportPipeline, executeExport } from '../index';
import { openSourceDocument } from '../source-writeback';
import { resolveExportPlan } from '../plan';
import { setActiveTheme } from '../theme';
import { resetWarnings, warningCount, setQuiet } from '../logger';
import { fakeWeasyprint, EVERY_FLAG, type FakeWeasyprint } from './fake-weasyprint';

let dir: string;
before(() => { setQuiet(true); setActiveTheme('default'); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-forms-')); });
after(()  => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => resetWarnings());

const inputs = (html: string): string[] => findTags(html, 'input');
const names  = (html: string): Array<string | null> => inputs(html).map(t => attrOf(t, 'name'));
const render = (body: string, yaml = ''): Promise<string> =>
    convertMarkdownToHtml(path.join(dir, 'doc.md'), `---\nTitle: T\n${yaml}\n---\n\n${body}`);

describe('PDF Forms in the frontmatter', () => {
    it('is off by default, on for true, and warns on anything else', () => {
        const forms = (yaml: string): boolean => extractFrontmatter(path.join(dir, 'x.md'), `---\n${yaml}\n---\n`).pdfForms;
        assert.equal(forms('Title: T'), false);
        assert.equal(forms('pdf forms: true'), true);
        assert.equal(warningCount(), 0);
        assert.equal(forms('PDF Forms: checkboxes'), false);
        assert.equal(warningCount(), 1);
    });
});

describe('task-list checkboxes as fields', () => {
    it('become one checkbox field each, and a ticked item starts ticked', async () => {
        const html = applyPdfForms(await render('- [ ] Mounted\n- [x] Powered\n    - [ ] Earthed\n'), 'en');
        assert.deepEqual(inputs(html).map(t => attrOf(t, 'type')), ['checkbox', 'checkbox', 'checkbox']);
        assert.deepEqual(inputs(html).map(t => hasAttr(t, 'checked')), [false, true, false]);
        assert.deepEqual(names(html), ['task-1', 'task-2', 'task-3']);
        assert.ok(!html.includes('<svg'), 'no static checkbox beside the live one');
        assert.ok(hasFormFields(html));
    });

    it('are described by the item\'s own text, up to where a nested list starts', async () => {
        const html = applyPdfForms(await render('- [ ] Pump **mounted** & "level"\n    - [ ] Earthed\n'), 'en');
        assert.deepEqual(inputs(html).map(t => attrOf(t, 'title')), ['Pump mounted &amp; “level”', 'Earthed']);
    });

    it('cannot be renamed, ticked or broken by that text', async () => {
        const html = applyPdfForms(await render('- [ ] name=evil checked type=text $& "> x &#99999999;\n'), 'en');
        const [tag, ...rest] = inputs(html);
        assert.equal(rest.length, 0);
        // The description comes last, so nothing in it is read before the real attributes.
        assert.match(tag, /^<input title="name&#61;evil [^"<>=]*" class="form-check" type="checkbox" name="task-1">$/);
    });

    it('have no description when there is no text to take one from', () => {
        const html = applyPdfForms('<table><tr><td><input type="checkbox"></td></tr></table>', 'en');
        assert.equal(attrOf(inputs(html)[0], 'title'), null);
        assert.equal(attrOf(inputs(html)[0], 'name'), 'task-1');
    });
});

describe('the sign-off table as fields', () => {
    const block = (lang = 'en'): string => buildApprovalsBlock([
        { role: 'Prepared', name: 'W. Breedveld', date: '2026-12-01' },
        { role: 'Reviewed', name: 'J. Jansen',    date: '' },
        { role: 'Approved "final" & <b>', name: '', date: '' },
    ], lang);

    it('gives every empty cell a text field and leaves a filled one alone', () => {
        const html = applyPdfForms(block(), 'en');
        assert.deepEqual(names(html), ['approval-1-signature',
            'approval-2-date', 'approval-2-signature',
            'approval-3-name', 'approval-3-date', 'approval-3-signature']);
        assert.ok(inputs(html).every(t => attrOf(t, 'type') === 'text'));
        assert.match(html, /<td>W\. Breedveld<\/td><td>2026-12-01<\/td>/);
        assert.match(html, /<td>J\. Jansen<\/td>/);
    });

    it('names each field for the reader by role and column, in the document\'s language', () => {
        const titles = inputs(applyPdfForms(block('nl'), 'nl')).map(t => attrOf(t, 'title'));
        assert.equal(titles[0], 'Prepared: Handtekening');
        assert.equal(titles[3], 'Approved &quot;final&quot; &amp; &lt;b&gt;: Naam');
    });

    it('keeps field names unique when the table stands twice', () => {
        const all = names(applyPdfForms(`${block()}\n${block()}`, 'en'));
        assert.equal(new Set(all).size, all.length);
        assert.equal(all.length, 12);
    });

    it('leaves every other table alone', () => {
        const table = '<table><tr><td></td><td></td><td></td><td class="approval-signature"></td></tr></table>';
        assert.equal(applyPdfForms(table, 'en'), table);
        assert.equal(hasFormFields(table), false);
    });
});

describe('form controls the document wrote itself', () => {
    it('never become live fields, however they are spelled', () => {
        const html = applyPdfForms([
            '<form action="https://example.invalid/x"><INPUT\ntype=submit name=a value="Send"><input/type="text" name="b">',
            '<button name="c" style="appearance:auto !important">Go</button><select name="d"><option>1</option></select>',
            '<textarea name="e">t</textarea><input type=\'checkbox\' name=f></form><input name="g" x=">"',
            '<input type="checkbox" name="h" checked>',
        ].join('\n'), 'en');
        assert.deepEqual(names(html), ['task-1'], 'only the generated field is left');
        assert.doesNotMatch(html, /<\/?(?:button|select|textarea)\b/i);
        assert.ok(html.includes('>Go<') && html.includes('value="Send"'), 'their text stays in the document');
    });

    it('is not fooled by a class the exporter uses', () => {
        assert.equal(hasFormFields(applyPdfForms('<input class="form-check" type="text" name="x">', 'en')), false);
    });
});

describe('which PDF variants take a form', () => {
    it('allows it in an ordinary PDF and PDF/UA, and refuses it in PDF/A and PDF/X', () => {
        for (const v of [null, ...PDF_VARIANTS]) {
            const allowed = v === null || v === 'debug' || v.startsWith('pdf/ua');
            assert.equal(pdfFormsRefusal(v) === null, allowed, String(v));
        }
    });

    it('asks the binary only when the variant allows it', async () => {
        const never = async (): Promise<boolean> => { throw new Error('asked'); };
        assert.match((await pdfFormsProblem('pdf/a-3b', never))!, /^WARNING: PDF Forms: .*pdf\/a-3b/);
        assert.match((await pdfFormsProblem(null, async () => false))!, /^WARNING: .*--pdf-forms/);
        assert.equal(await pdfFormsProblem(null, async () => true), null);
    });
});

describe('the WeasyPrint arguments for a form', () => {
    it('gain --pdf-forms and nothing else', () => {
        const plain = buildWeasyprintArgs('u', 'o.pdf', 150, null, true);
        assert.ok(!plain.includes('--pdf-forms'));
        assert.deepEqual(buildWeasyprintArgs('u', 'o.pdf', 150, null, true, { forms: false }), plain);
        assert.deepEqual(buildWeasyprintArgs('u', 'o.pdf', 150, null, true, { forms: true }),
                         [...plain.slice(0, -2), '--pdf-forms', 'u', 'o.pdf']);
    });
});

describe('the HTML export of a document with PDF Forms', () => {
    it('is the same as without the key', async () => {
        const yaml = 'Approvals:\n  - { Role: Approved }';
        const body = '- [ ] a\n- [x] b\n\n<input type="text" name="own">\n';
        const file = path.join(dir, 'doc.md');
        const html = async (extra: string): Promise<string> => {
            const fm = extractFrontmatter(file, `---\nTitle: T\n${yaml}\n${extra}\n---\n`);
            return buildHtmlExportPipeline(await render(body, `${yaml}\n${extra}`), path.join(dir, 'doc.html'), null, fm);
        };
        const on = await html('PDF Forms: true');
        assert.equal(on, await html(''));
        assert.ok(on.includes('<svg xmlns'), 'print-safe checkboxes');
    });
});

// ── A whole export, against a stand-in for the binary ─────────────────────────

describe('exporting with PDF Forms', { skip: process.platform === 'win32' }, () => {
    const BODY = '\n## One\n\n- [ ] a\n- [x] b\n\n<input type="text" name="own">\n';

    async function run(name: string, extra: string, wp: FakeWeasyprint, body = BODY): Promise<string> {
        const file = path.join(dir, `${name}.md`);
        fs.writeFileSync(file, `---\nTitle: Forms\nMode: pdf\nCover Page: false\n${extra}\n---\n${body}`);
        const source = openSourceDocument(file, { writes: false, release: false, note: null });
        const fm = extractFrontmatter(file, source.content);
        const htmlFile = path.join(dir, `${name}.html`);
        const plan = resolveExportPlan({
            inputFile: file, htmlFile, revision: fm.revision, cliTheme: null, fmTheme: fm.theme,
            cliStylesheet: null, themeStylesheetFile: null, cliMode: null, fmMode: fm.mode, cliOutput: null,
            cliDpi: null, cliPdfVariant: null, fmPdfVariant: fm.pdfVariant, cliInfographicIcons: null,
        });
        await executeExport({ inputFile: file, htmlFile, markdownFile: file, isMarkdownInput: true, fm, source,
            stylesheetPath: null, plan, weasyprintPath: wp.path, open: false, strict: false });
        return wp.html();
    }
    const APPROVALS = 'Approvals:\n  - { Role: Approved, Name: J. Jansen }';

    it('launches with --pdf-forms and hands over live fields', async () => {
        const wp   = fakeWeasyprint(dir, 'wp-forms');
        const html = await run('forms', `PDF Forms: true\n${APPROVALS}`, wp);
        const args = wp.launches().at(-1)!;
        assert.ok(args.includes('--pdf-forms'));
        assert.equal(args[args.indexOf('--allowed-protocols') + 1], 'http,https,data');
        assert.deepEqual(names(html), ['approval-1-date', 'approval-1-signature', 'task-1', 'task-2']);
        assert.equal(warningCount(), 0);
    });

    it('is the document it always was when the key is off', async () => {
        const wp   = fakeWeasyprint(dir, 'wp-off');
        const html = await run('off', APPROVALS, wp);
        assert.ok(!wp.launches().at(-1)!.includes('--pdf-forms'));
        assert.equal(html.match(/<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="15"/g)?.length, 2);
        assert.ok(html.includes('<input type="text" name="own">'), 'a hand-written control is not touched');
        assert.ok(!html.includes('form-check'), 'no form CSS either');
    });

    for (const [why, extra, flags] of [
        ['the binary has no --pdf-forms', '',                        EVERY_FLAG.filter(f => f !== '--pdf-forms')],
        ['the variant forbids it',        '\nPDF Variant: pdf/a-3b', EVERY_FLAG],
    ] as const) {
        it(`warns and gives exactly the static document when ${why}`, async () => {
            const wp   = fakeWeasyprint(dir, `wp-${flags.length}`, [...flags]);
            const html = await run(`static-${flags.length}`, `PDF Forms: true${extra}\n${APPROVALS}`, wp);
            assert.equal(warningCount(), 1);
            assert.ok(!wp.launches().at(-1)!.includes('--pdf-forms'));
            assert.equal(html, await run(`static-${flags.length}`, `${extra}\n${APPROVALS}`, fakeWeasyprint(dir, `wp-plain-${flags.length}`)));
        });
    }

    it('makes an ordinary PDF of a document with nothing to fill in', async () => {
        const wp = fakeWeasyprint(dir, 'wp-none');
        await run('none', 'PDF Forms: true', wp, '\n## One\n\n<input type="submit" name="own">\n');
        assert.ok(!wp.launches().at(-1)!.includes('--pdf-forms'));
        assert.equal(warningCount(), 0);
    });
});

describe('replaceTaskListInputs', () => {
    it('still draws the print-safe checkboxes', () => {
        assert.match(replaceTaskListInputs('<input type="checkbox" checked>'), /^<svg .*#2563eb.*<\/svg>$/);
    });
});
