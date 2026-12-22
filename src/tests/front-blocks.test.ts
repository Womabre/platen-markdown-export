import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { approvalWarnings, buildApprovalsBlock, buildRegisterBlock, describeIncludedDocument,
         APPROVALS_OPEN, REGISTER_OPEN } from '../front-blocks';
import { convertMarkdownToHtml } from '../markdown';
import { extractFrontmatter } from '../frontmatter';
import { injectTocWrapper, rebuildToc, placeFrontBlocks } from '../html';
import { describeDocument } from '../index';
import { resetWarnings, warningCount, setQuiet } from '../logger';

let dir: string;
const write = (name: string, text: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return file;
};

before(() => { setQuiet(true); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-front-blocks-')); });
after(()  => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });

const APPROVALS = [
    'Approvals:',
    '    - { Role: Prepared, Name: W. Breedveld, Date: 2026-12-01 }',
    '    - { Role: Approved, Name: J. Jansen, Date: "2026-12-03" }',
].join('\n');

const BODY = '## Contents\n\n- [One](#one)\n- [Two](#two)\n\n## One\n\nText.\n\n## Two\n\nMore.\n';

/** A document rendered and finished the way both pipelines finish it. */
async function finished(frontmatter: string, body = BODY): Promise<string> {
    const source = `---\nTitle: T\n${frontmatter}\n---\n\n${body}`;
    const html = await convertMarkdownToHtml(path.join(dir, 'doc.md'), source);
    return placeFrontBlocks(rebuildToc(injectTocWrapper(html), null));
}

const order = (html: string, ...needles: string[]): number[] => needles.map(n => html.indexOf(n));
const ascending = (xs: number[]): boolean => xs.every((x, i) => x !== -1 && (i === 0 || xs[i - 1]! < x));

describe('Approvals in the frontmatter', () => {
    it('reads each row and shows a YAML date as the date that was written', () => {
        const fm = extractFrontmatter(path.join(dir, 'doc.md'), `---\n${APPROVALS}\n---\n`);
        assert.deepEqual(fm.approvals, [
            { role: 'Prepared', name: 'W. Breedveld', date: '2026-12-01' },
            { role: 'Approved', name: 'J. Jansen',    date: '2026-12-03' },
        ]);
    });

    it('matches the row keys case-insensitively and keeps an open row', () => {
        const fm = extractFrontmatter(path.join(dir, 'doc.md'),
            '---\nApprovals:\n    - { role: Reviewed, NAME: "" }\n---\n');
        assert.deepEqual(fm.approvals, [{ role: 'Reviewed', name: '', date: '' }]);
    });

    it('is empty when the key is absent, and warns when it is not a list', () => {
        assert.deepEqual(extractFrontmatter(path.join(dir, 'doc.md'), '---\nTitle: T\n---\n').approvals, []);
        resetWarnings();
        assert.deepEqual(extractFrontmatter(path.join(dir, 'doc.md'), '---\nApprovals: yes\n---\n').approvals, []);
        assert.equal(warningCount(), 1);
    });
});

describe('the sign-off table', () => {
    it('has a row per approval and an empty cell to sign in', () => {
        const html = buildApprovalsBlock([{ role: 'Approved', name: 'J. Jansen', date: '2026-12-03' }], 'en');
        assert.match(html, /<th>Role<\/th><th>Name<\/th><th>Date<\/th><th>Signature<\/th>/);
        assert.match(html, /<td>Approved<\/td><td>J\. Jansen<\/td><td>2026-12-03<\/td><td class="approval-signature"><\/td>/);
    });

    it('is marked as generated, for the linter', () => {
        assert.match(buildApprovalsBlock([{ role: 'A', name: 'B', date: 'C' }], 'en'), /<table data-generated /);
    });

    it('follows Lang', () => {
        const html = buildApprovalsBlock([{ role: 'A', name: 'B', date: 'C' }], 'nl-NL');
        assert.match(html, /Goedkeuring/);
        assert.match(html, /<th>Rol<\/th><th>Naam<\/th><th>Datum<\/th><th>Handtekening<\/th>/);
    });

    it('escapes what the frontmatter says', () => {
        const html = buildApprovalsBlock([{ role: '<b>x</b>', name: 'A & B', date: '' }], 'en');
        assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
        assert.match(html, /A &amp; B/);
    });

    it('is nothing at all without approvals, and holds no blank line', () => {
        assert.equal(buildApprovalsBlock([], 'en'), '');
        assert.doesNotMatch(buildApprovalsBlock([{ role: 'A', name: 'B', date: 'C' }], 'en'), /\n\s*\n/);
    });

    it('holds no blank line even when a value has one', () => {
        const html = buildApprovalsBlock([{ role: 'A', name: 'line one\n\n# heading\r\n\r\nend', date: 'C' }], 'en');
        assert.doesNotMatch(html, /\n\s*\n/);
        assert.match(html, /<td>line one # heading end<\/td>/);
        assert.doesNotMatch(buildRegisterBlock(
            [{ file: '/x/a.md', title: 'T\n\n# x', revision: '1', status: 'S', date: 'D' }], 'en'), /\n\s*\n/);
    });
});

describe('where the sign-off table goes', () => {
    it('stands in front of the heading that introduces the table of contents', async () => {
        const html = await finished(APPROVALS);
        assert.ok(ascending(order(html, 'doc-approvals', '>Contents<', '<nav class="toc">', 'id="one"')), html);
        assert.ok(!html.includes(APPROVALS_OPEN), 'the placement markers are gone');
    });

    it('stays in front of the content when the document has no table of contents', async () => {
        const html = await finished(APPROVALS, '## One\n\nText.\n');
        assert.ok(ascending(order(html, 'doc-approvals', 'id="one"')));
    });

    it('goes where [!approvals] stands, once', async () => {
        const html = await finished(APPROVALS, `${BODY}\n## Sign-off\n\n[!approvals]\n`);
        assert.ok(ascending(order(html, '<nav class="toc">', 'id="sign-off"', 'doc-approvals')));
        assert.equal(html.split('doc-approvals').length - 1, 1);
        assert.doesNotMatch(html, /\[!approvals\]/);
    });

    it('keeps a multi-line value inside its cell where [!approvals] stands', async () => {
        // A blank line ends an HTML block in Markdown: without the value on one
        // line, the rest of it would be parsed as a heading and a link.
        const fm = 'Approvals:\n    - Role: Prepared\n      Name: |\n        line one\n\n        # injected {#evil}\n        **bold** [click](https://example.com)\n      Date: 2026-12-01';
        const html = await finished(fm, `${BODY}\n## Sign-off\n\n[!approvals]\n\nAfter.\n`);
        assert.doesNotMatch(html, /id="evil"/);
        assert.doesNotMatch(html, /<a href="https:\/\/example\.com"/);
        const table = /<div class="doc-block doc-approvals">[\s\S]*?<\/div>/.exec(html)![0];
        assert.match(table, /line one # injected \{#evil\} \*\*bold\*\*/);
        assert.match(table, /<\/table>\s*<\/div>$/);
    });

    it('leaves [!approvals] inside a code fence alone', async () => {
        const html = await finished(APPROVALS, '## One\n\n```\n[!approvals]\n```\n');
        assert.match(html, /<code>[\s\S]*\[!approvals\]/);
    });

    it('warns when [!approvals] has nothing to show', async () => {
        resetWarnings();
        const html = await finished('Lang: en', '## One\n\n[!approvals]\n');
        assert.equal(warningCount(), 1);
        assert.doesNotMatch(html, /\[!approvals\]/);
    });

    it('does not read a {{placeholder}} in a signature as a variable', async () => {
        resetWarnings();
        const html = await finished('Variables:\n    Who: Acme\nApprovals:\n    - { Role: "{{Who}}", Name: N, Date: D }');
        assert.match(html, /<td>\{\{Who\}\}<\/td>/);
        assert.equal(warningCount(), 0);
    });
});

describe('an open signature on a released document', () => {
    const open = [{ role: 'Approved', name: '', date: '' }, { role: 'Reviewed', name: 'X', date: '' }];

    it('is reported per row, naming what is missing', () => {
        assert.deepEqual(approvalWarnings(open, 'Released'), [
            'WARNING: Approvals: "Approved" has no name and no date, but Status is Released',
            'WARNING: Approvals: "Reviewed" has no date, but Status is Released',
        ]);
    });

    it('is the normal state of a document in work, so says nothing', () => {
        assert.deepEqual(approvalWarnings(open, 'Work in Progress'), []);
        assert.deepEqual(approvalWarnings(open, null), []);
    });

    it('is not reported when every row is signed', () => {
        assert.deepEqual(approvalWarnings([{ role: 'A', name: 'B', date: 'C' }], 'Released'), []);
    });

    it('counts as a warning of the export, so --strict refuses it', async () => {
        resetWarnings();
        await finished('Status: Vrijgegeven\nApprovals:\n    - { Role: Approved }');
        assert.equal(warningCount(), 1);
    });
});

describe('--inspect', () => {
    it('reports the approvals and how many are open', () => {
        const file = path.join(dir, 'doc.md');
        const out = describeDocument(extractFrontmatter(file,
            '---\nApprovals:\n    - { Role: A, Name: B, Date: C }\n    - { Role: D }\n---\n'), file);
        assert.deepEqual(out.approvals, [{ role: 'A', name: 'B', date: 'C' }, { role: 'D', name: '', date: '' }]);
        assert.equal(out.approvalsOpen, 1);
    });
});

describe('Document Register', () => {
    const binder = (extra = ''): string =>
        `${BODY}\n[!include](a.md)\n\n[!include](b.md)\n\n[!include](c.md#L1-L2)\n\n[!include](d.md "markdown")\n${extra}`;

    before(() => {
        write('a.md', '---\nTitle: Functional design\nStatus: Released\nRevisions:\n'
            + '    - { Revision: A, Date: 2026-10-01 }\n    - { Revision: B, Date: 2026-11-15 }\n---\n\n# FD\n\n[!include](nested.md)\n');
        write('nested.md', '---\nTitle: Nested chapter\n---\n\n## Nested\n');
        write('b.md', '---\nDocument Info:\n    Revision: 3\n    Status: Concept\n    Date: 01-12-2026\n---\n\n# Test plan {#tp}\n\nBody.\n');
        write('c.md', 'An excerpt line.\nSecond line.\n');
        write('d.md', '# Quoted as source\n');
    });

    it('describes a document by its title, newest revision, status and that revision\'s date', () => {
        assert.deepEqual(describeIncludedDocument('/x/a.md', {
            Title: 'T', Status: 'Released', Date: '2026-01-01',
            Revisions: [{ Revision: 'A', Date: '2026-10-01' }, { Revision: 'B', Date: new Date('2026-11-15') }],
        }, '# H\n'), { file: '/x/a.md', title: 'T', revision: 'B', status: 'Released', date: '2026-11-15' });
    });

    it('falls back to the first heading, then to the file name', () => {
        assert.equal(describeIncludedDocument('/x/b.md', {}, 'Intro\n\n## Test plan {#tp}\n').title, 'Test plan');
        assert.equal(describeIncludedDocument('/x/my-doc.md', {}, 'No heading.\n').title, 'my-doc');
    });

    it('does not take a comment in a code fence for the heading', () => {
        const body = 'Run this:\n\n```sh\n# install first\nmake\n```\n\n~~~~\n# also not\n~~~~\n\n## Real title\n';
        assert.equal(describeIncludedDocument('/x/b.md', {}, body).title, 'Real title');
        assert.equal(describeIncludedDocument('/x/only.md', {}, '```sh\n# x\n```\n').title, 'only');
    });

    it('lists each document included whole, in reading order, and nothing else', async () => {
        const html = await finished('Document Register: true', binder());
        const block = /<div class="doc-block doc-register">[\s\S]*?<\/div>/.exec(html)![0];
        const rows = [...block.matchAll(/<tr><td>([\s\S]*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g)]
            .map(m => m.slice(1, 5));
        assert.deepEqual(rows, [
            ['Functional design', 'B', 'Released', '2026-11-15'],
            ['Test plan',         '3', 'Concept',  '01-12-2026'],
        ]);
    });

    it('stands directly after the table of contents', async () => {
        const html = await finished('Document Register: true', binder());
        assert.ok(ascending(order(html, '<nav class="toc">', '</nav>', 'doc-register', 'id="one"')));
        assert.ok(!html.includes(REGISTER_OPEN));
    });

    it('keeps the sign-off before the contents and the register after it', async () => {
        const html = await finished(`Document Register: true\n${APPROVALS}`, binder());
        assert.ok(ascending(order(html, 'doc-approvals', '<nav class="toc">', 'doc-register', 'id="one"')));
    });

    it('is off by default', async () => {
        assert.doesNotMatch(await finished('Lang: en', binder()), /doc-register/);
    });

    it('warns when there is nothing to list', async () => {
        resetWarnings();
        const html = await finished('Document Register: true');
        assert.doesNotMatch(html, /doc-register/);
        assert.equal(warningCount(), 1);
    });

    it('follows Lang and is marked as generated', () => {
        const html = buildRegisterBlock([{ file: 'f', title: 'T', revision: '1', status: 'S', date: 'D' }], 'de');
        assert.match(html, /Dokumentenverzeichnis/);
        assert.match(html, /<table data-generated /);
    });
});
