import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as path from 'path';
import { parseArgs } from '../cli';
import { extractFrontmatter } from '../frontmatter';
import { convertMarkdownToHtml, countReviewMarks, sourceForAudience } from '../markdown';
import { LINE_ATTR } from '../source-lines';
import { captureWarnings, exportDoc, makeDocDir, plain } from './export-helper';

// Where two features of 1.9.0 meet. Each feature has its own test file; these
// are the cases neither of them could have written alone.

const INTERNAL = 'Margin is 42 percent.';
const WITH_BLOCKS = [
    '---', 'Title: Quote', 'Mode: pdf', 'Attach Source: true', '---', '',
    '# Offer', '',
    '::: only internal', INTERNAL, ':::', '',
    '::: only customer', 'Thank you for your request.', ':::', '',
    'Delivery in week 12.', '',
].join('\n');

describe('the attached source and the audience', () => {
    it('leaves out of the attachment what the audience may not see on a page', () => {
        const attached = sourceForAudience(WITH_BLOCKS, 'customer', 'quote.md');
        assert.ok(!attached.includes(INTERNAL), 'the internal block is in the attachment');
        assert.ok(attached.includes('Thank you for your request.'));
        assert.ok(attached.includes('Delivery in week 12.'));
        assert.ok(attached.startsWith('---\nTitle: Quote\nMode: pdf\nAttach Source: true\n---\n'), 'the frontmatter changed');
    });

    it('leaves the "only" blocks out when nobody chose an audience, as the pages do', () => {
        const attached = sourceForAudience(WITH_BLOCKS, null, 'quote.md');
        assert.ok(!attached.includes(INTERNAL));
        assert.ok(!attached.includes('Thank you for your request.'));
    });

    it('attaches the source unchanged, markers included, when nothing is left out', () => {
        const all = WITH_BLOCKS.replace('::: only customer', '::: only internal');
        assert.equal(sourceForAudience(all, 'internal', 'quote.md'), all);
    });

    it('attaches a document without audience blocks byte for byte, CRLF and BOM included', () => {
        for (const source of [
            '---\nTitle: A\n---\n\n# One\n\nText.\n',
            '\uFEFF---\r\nTitle: A\r\n---\r\n\r\n# One\r\n\r\nText.\r\n',
            '# No frontmatter\n\n::: note\nA container that is no audience block.\n:::\n',
        ]) {
            assert.equal(sourceForAudience(source, 'customer', 'a.md'), source);
            assert.equal(sourceForAudience(source, null, 'a.md'), source);
        }
    });
});

describe('review marks and the audience', () => {
    let dir: string;
    before(() => { dir = makeDocDir(); });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const body = [
        '# Offer', '',
        '::: only internal', 'Check this {>> is the margin still right? <<} first.', ':::', '',
        'Delivery in week 12.', '',
    ].join('\n');
    const released = (audience: string): string =>
        `---\nTitle: Quote\nMode: html\nAudience: ${audience}\nDocument Info:\n    Status: Released\n    Revision: 1\n---\n\n${body}`;

    it('does not count a mark in a block the audience may not see', () => {
        const file = path.join(dir, 'count.md');
        assert.equal(countReviewMarks(file, released('customer'), 'customer'), 0);
        assert.equal(countReviewMarks(file, released('internal'), 'internal'), 1);
    });

    it('does not warn a released customer export about a mark only the internal one shows', async () => {
        const file = path.join(dir, 'released.md');
        const warningsFor = async (audience: string): Promise<string[]> => {
            const source = released(audience);
            const fm = extractFrontmatter(file, source);
            return (await captureWarnings(() => convertMarkdownToHtml(file, source, fm))).warnings;
        };
        assert.deepEqual((await warningsFor('customer')).filter(w => /review mark/i.test(w)), []);
        assert.equal((await warningsFor('internal')).filter(w => /review mark/i.test(w)).length, 1);
    });
});

describe('a region include and the audience', () => {
    let dir: string;
    before(() => {
        dir = makeDocDir();
        fs.writeFileSync(path.join(dir, 'notes.md'), [
            '# Notes', '',
            '::: only internal',
            '<!-- #region pricing -->',
            'Cost price is 310.',
            '<!-- #endregion -->',
            ':::', '',
            '<!-- #region terms -->',
            'Payment within 30 days.',
            '<!-- #endregion -->', '',
        ].join('\n'));
    });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const doc = '[!include](notes.md#region=pricing)\n\n[!include](notes.md#region=terms)';

    it('includes nothing of a region that lies in a block the audience may not see, and says nothing', async () => {
        const out = await exportDoc(dir, doc, 'Audience: customer');
        assert.ok(!out.body.includes('Cost price'), 'the hidden region was included');
        assert.ok(!out.body.includes('#region='), 'the directive was left in the page');
        assert.ok(out.body.includes('Payment within 30 days.'));
        assert.deepEqual(out.warnings, []);
    });

    it('includes the same region for the audience that may see it', async () => {
        const out = await exportDoc(dir, doc, 'Audience: internal');
        assert.ok(out.body.includes('Cost price is 310.'));
        assert.ok(out.body.includes('Payment within 30 days.'));
    });

    it('still warns about a region the file does not have', async () => {
        const out = await exportDoc(dir, '[!include](notes.md#region=nope)', 'Audience: customer');
        assert.equal(out.warnings.filter(w => /region/.test(w)).length, 1);
    });
});

describe('lint line numbers with audience blocks and review marks above the finding', () => {
    let dir: string;
    before(() => { dir = makeDocDir(); });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('reports a heading at its line in the file, not in the filtered text', async () => {
        const file = path.join(dir, 'lines.md');
        const source = [
            '---', 'Title: Lines', 'Audience: customer', '---', '',          // 1-5
            '# One', '',                                                      // 6-7
            '::: only internal', 'Three', 'lines', 'hidden.', ':::', '',      // 8-13
            '{++', 'An added block.', '++}', '',                              // 14-17
            '### Deep', '',                                                   // 18
        ].join('\n');
        const fm = extractFrontmatter(file, source);
        const { result } = await captureWarnings(() => convertMarkdownToHtml(file, source, fm, undefined, { sourceLines: true }));
        const deep = /<h3\b[^>]*>/.exec(result)?.[0] ?? '';
        assert.match(deep, new RegExp(`${LINE_ATTR}="18"`));
    });
});

describe('a caption with an id under a QR code', () => {
    let dir: string;
    before(() => { dir = makeDocDir(); });
    after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('numbers the QR code with the other figures and lets a reference name it', async () => {
        const out = await exportDoc(dir, [
            '![A picture](pic.png)', '', 'Figure: The first one', '',
            '```qr', 'https://example.com/manual', '```', '', 'Figure: Scan me {#fig-scan}', '',
            'See [](#fig-scan){.ref}.',
        ].join('\n'));
        assert.deepEqual(out.warnings, []);
        assert.match(out.body, /<p[^>]*\bid="fig-scan"[^>]*>/);
        assert.match(plain(out.body), /Figure 2\. Scan me/);
        assert.match(plain(out.body), /See Figure 2\./);
    });
});

describe('a batch and the flags that came after it', () => {
    it('hands --audience, --profile and --output-pattern on to every document', () => {
        const { batch } = parseArgs(['--audience', 'customer', '--profile', 'offer', '--output-pattern', '{name} ({audience})',
            'a.md', 'b.md']);
        assert.ok(batch, 'two documents are a batch');
        const argv = batch.argv.join(' ');
        assert.match(argv, /--audience customer/);
        assert.match(argv, /--profile offer/);
        assert.match(argv, /--output-pattern \{name\} \(\{audience\}\)/);
    });
});
