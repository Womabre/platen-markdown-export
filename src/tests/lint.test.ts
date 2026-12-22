import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as path from 'path';
import { LINT_RULES, lintRenderedHtml, parseLintSkip, type LintRule } from '../lint';
import { convertMarkdownToHtml } from '../markdown';
import { applyCaptions } from '../markdown-extras';
import { ExitError } from '../errors';
import { listTemplateEntries, renderTemplate } from '../templates';

/** The HTML the pipeline hands to lint: real markdown rendering plus captions. */
async function render(markdown: string): Promise<string> {
    const source = `---\nTitle: Lint\n---\n\n${markdown}`;
    return applyCaptions(await convertMarkdownToHtml(path.join(__dirname, 'lint-fixture.md'), source));
}

async function lint(markdown: string, skip?: ReadonlySet<LintRule>) {
    return lintRenderedHtml(await render(markdown), skip);
}

const rulesOf = (findings: ReadonlyArray<{ rule: LintRule }>): LintRule[] => findings.map(f => f.rule);

// ── Clean document ───────────────────────────────────────────────────────────

describe('lintRenderedHtml on a clean document', () => {
    it('finds nothing', async () => {
        const findings = await lint([
            '# Title', '', '## One', '', 'Text with [a link](#two) and a note[^1].', '',
            '## Two {#two}', '', '![A diagram](a.png)', '',
            '| a | b |', '|---|---|', '| 1 | 2 |', '', 'Table: Numbers', '',
            '### Deeper', '', '[^1]: The note.', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });
});

// ── heading-skip ─────────────────────────────────────────────────────────────

describe('heading-skip', () => {
    it('flags h2 followed by h4 and quotes both headings', async () => {
        const findings = await lint('## Alpha\n\n#### Omega\n');
        assert.deepEqual(rulesOf(findings), ['heading-skip']);
        assert.match(findings[0].message, /"Omega"/);
        assert.match(findings[0].message, /"Alpha"/);
    });

    it('does not flag one level at a time, or jumping back up several levels', async () => {
        assert.deepEqual(await lint('# A\n\n## B\n\n### C\n\n#### D\n\n# E\n\n## F\n'), []);
    });
});

// ── missing-alt ──────────────────────────────────────────────────────────────

describe('missing-alt', () => {
    it('flags an empty alt, a missing alt, and single-quoted or unquoted spellings', async () => {
        const findings = await lint([
            '![](empty.png)', '',
            '<img src="none.png">', '',
            "<img src='single.png'>", '',
            '<img src=bare.png>', '',
        ].join('\n'));
        assert.deepEqual(rulesOf(findings), ['missing-alt', 'missing-alt', 'missing-alt', 'missing-alt']);
        assert.match(findings[0].message, /empty\.png/);
        assert.match(findings[3].message, /bare\.png/);
    });

    it('does not flag an image with alt text in any spelling, or a data-alt lookalike', async () => {
        const findings = await lint([
            '![Shown](ok.png)', '',
            "<img src='a.png' alt='single'>", '',
            '<img src=b.png alt=bare>', '',
            '<img src="c.png" data-alt="x" alt="real">', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });

    it('treats data-alt alone as no alt', async () => {
        assert.deepEqual(rulesOf(await lint('<img src="c.png" data-alt="x">\n')), ['missing-alt']);
    });
});

// ── uncaptioned-table ────────────────────────────────────────────────────────

describe('uncaptioned-table', () => {
    const CAPTIONED = '| a | b |\n|---|---|\n| 1 | 2 |\n\nTable: Captioned\n\n';

    it('flags a table with no caption in a document that captions another, and names its first cell', async () => {
        const findings = await lint(`# Doc\n\n${CAPTIONED}| Region | Sales |\n|---|---|\n| North | 4 |\n`);
        assert.deepEqual(rulesOf(findings), ['uncaptioned-table']);
        assert.match(findings[0].message, /"Region"/);
    });

    it('says nothing in a document that captions no table at all', async () => {
        assert.deepEqual(await lint('# Doc\n\n| Region | Sales |\n|---|---|\n| North | 4 |\n\n| x |\n|---|\n| 1 |\n'), []);
    });

    it('flags only the uncaptioned one of two tables', async () => {
        const findings = await lint([
            '# Doc', '',
            '| A1 | A2 |', '|---|---|', '| 1 | 2 |', '', 'Table: First', '',
            '| B1 | B2 |', '|---|---|', '| 1 | 2 |', '',
        ].join('\n'));
        assert.equal(findings.length, 1);
        assert.match(findings[0].message, /"B1"/);
    });

    it('does not flag a table that has its caption', async () => {
        assert.deepEqual(await lint('| a | b |\n|---|---|\n| 1 | 2 |\n\nTable: Captioned\n'), []);
    });

    it('does not flag the abbreviation glossary the exporter appends', async () => {
        const html = await render('# Doc\n\nUse HTML here.\n\n*[HTML]: HyperText Markup Language\n');
        assert.match(html, /glossary-table/, 'the fixture must actually produce a glossary');
        assert.deepEqual(lintRenderedHtml(html), []);
    });

    it('does not flag the hidden frontmatter table, a generated table, a table in the TOC, or a native caption', () => {
        const html = [
            '<div class="frontmatter-table"><table><tr><td>k</td></tr></table></div>',
            '<h1>T</h1>',
            '<table data-generated><tr><td>valueless</td></tr></table>',
            '<table data-generated="list"><tr><td>valued</td></tr></table>',
            '<nav class="toc"><div><table><tr><td>toc</td></tr></table></div></nav>',
            '<table><caption>Native</caption><tr><td>c</td></tr></table>',
        ].join('\n');
        assert.deepEqual(lintRenderedHtml(html), []);
    });

    it('lints the outer table only, not one nested in a cell', () => {
        const nested = '<h1>T</h1><table><tr><td><table><tr><td>inner</td></tr></table></td></tr></table>'
            + '<p class="caption caption-table" id="table-1">Table 1. Outer</p>';
        assert.deepEqual(lintRenderedHtml(nested), []);
        const bare = '<h1>T</h1><table><tr><td><table><tr><td>inner</td></tr></table></td></tr></table>';
        assert.equal(lintRenderedHtml(nested + bare).length, 1);
        // An outer native caption still counts once a nested table has opened.
        const captioned = '<h1>T</h1><table><caption>Outer</caption><tr><td><table><tr><td>inner</td></tr></table></td></tr></table>';
        assert.deepEqual(lintRenderedHtml(captioned), []);
    });
});

// ── broken-anchor ────────────────────────────────────────────────────────────

describe('broken-anchor', () => {
    it('flags a link to an id that does not exist and quotes the fragment', async () => {
        const findings = await lint('# Doc\n\nSee [the plan](#nope).\n');
        assert.deepEqual(rulesOf(findings), ['broken-anchor']);
        assert.match(findings[0].message, /#nope/);
        assert.match(findings[0].message, /the plan/);
    });

    it('resolves headings, footnotes, {#id} attributes and percent-encoded fragments', async () => {
        const findings = await lint([
            '# Doc', '',
            '[heading](#some-heading) [custom](#custom) [note](#fn1) [enc](#caf%C3%A9) [raw](#plain)', '',
            'Note[^1].', '',
            '## Some heading', '',
            'Paragraph {#custom}', '',
            '<div id="café"></div> <a name="plain"></a>', '',
            '[^1]: Footnote text.', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });

    it('leaves a bare # to empty-link and external links alone', async () => {
        const findings = await lint('# Doc\n\n[x](#) and [y](https://example.com/#nope)\n');
        assert.deepEqual(rulesOf(findings), ['empty-link']);
    });
});

// ── empty-link ───────────────────────────────────────────────────────────────

describe('empty-link', () => {
    it('flags an empty href, a bare #, a missing href and a link with no text', async () => {
        const findings = await lint([
            '# Doc', '',
            '[no target]() ', '',
            '[hash](#) ', '',
            '<a>missing href</a> ', '',
            '[](https://example.com/empty)', '',
        ].join('\n'));
        assert.deepEqual(rulesOf(findings), ['empty-link', 'empty-link', 'empty-link', 'empty-link']);
        assert.match(findings[0].message, /no target/);
        assert.match(findings[3].message, /example\.com\/empty/);
    });

    it('does not flag a link whose text is an image, an id-only anchor target, or a code span', async () => {
        const findings = await lint([
            '# Doc', '',
            '[![Logo](logo.png)](https://example.com)', '',
            '<a id="target"></a> <a name="old"></a>', '',
            '[`code`](https://example.com)', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });
});

// ── Code samples are never linted ────────────────────────────────────────────

describe('code samples', () => {
    it('produces no findings for <img> and a broken anchor inside a fenced block', async () => {
        const findings = await lint([
            '# Doc', '',
            '```html', '<img src=x>', '<a href="#nope">x</a>', '<a href="">e</a>', '<table><tr><td>t</td></tr></table>', '<h4>h</h4>', '```', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });

    it('produces no findings for the same markup in inline code and a raw <pre><code>', async () => {
        const findings = await lint([
            '# Doc', '',
            'Write `<img src=x>` or `<a href="#nope">x</a>`.', '',
            '<pre><code><img src=y> <a href="#nope2">z</a></code></pre>', '',
        ].join('\n'));
        assert.deepEqual(findings, []);
    });

    it('still lints the document around a code sample', async () => {
        const findings = await lint('# Doc\n\n```html\n<img src=x>\n```\n\n![](real.png)\n');
        assert.deepEqual(rulesOf(findings), ['missing-alt']);
        assert.match(findings[0].message, /real\.png/);
    });
});

// ── skip and ordering ────────────────────────────────────────────────────────

describe('skip and document order', () => {
    const DOC = [
        '## Start', '',
        '![](a.png)', '',
        '#### Skipped', '',
        '[bad](#nope) and [empty]()', '',
        '| c | d |', '|---|---|', '| 1 | 2 |', '', 'Table: Captioned', '',
        '| a | b |', '|---|---|', '| 1 | 2 |', '',
    ].join('\n');

    it('reports every rule, in document order', async () => {
        const findings = await lint(DOC);
        assert.deepEqual(rulesOf(findings), [
            'missing-alt', 'heading-skip', 'broken-anchor', 'empty-link', 'uncaptioned-table',
        ]);
    });

    it('produces no findings for a rule in skip, and leaves the others', async () => {
        for (const rule of LINT_RULES) {
            const findings = await lint(DOC, new Set<LintRule>([rule]));
            assert.ok(!rulesOf(findings).includes(rule), `${rule} must be skipped`);
            // review-overdue reads the frontmatter, so this HTML never raises it.
            const left = rule === 'review-overdue' ? 5 : 4;
            assert.equal(findings.length, left, `skipping ${rule} must leave the other rules' findings`);
        }
    });
});

// ── parseLintSkip ────────────────────────────────────────────────────────────

describe('parseLintSkip', () => {
    it('accepts a comma-separated list with spaces', () => {
        assert.deepEqual(
            [...parseLintSkip(' heading-skip , missing-alt,broken-anchor ')].sort(),
            ['broken-anchor', 'heading-skip', 'missing-alt'],
        );
    });

    it('accepts an empty value and a trailing comma', () => {
        assert.equal(parseLintSkip('').size, 0);
        assert.deepEqual([...parseLintSkip('empty-link,')], ['empty-link']);
    });

    it('refuses an unknown name with exit code 2 and lists the valid ones', () => {
        assert.throws(
            () => parseLintSkip('heading-skip, nonsense'),
            (err: unknown) => {
                assert.ok(err instanceof ExitError);
                assert.equal(err.exitCode, 2);
                assert.match(err.message, /nonsense/);
                for (const rule of LINT_RULES) assert.ok(err.message.includes(rule), `message names ${rule}`);
                return true;
            },
        );
    });
});

// ── Built-in templates lint clean ────────────────────────────────────────────

describe('built-in templates', () => {
    const templates = listTemplateEntries([]);

    it('finds the shipped templates', () => {
        assert.ok(templates.length >= 4, `found ${templates.map(t => t.name).join(', ')}`);
        for (const t of templates) assert.ok(fs.existsSync(t.file), t.file);
    });

    for (const entry of templates) {
        it(`${entry.name} lints clean`, async () => {
            const source = renderTemplate(entry, '2026-01-01');
            const html = applyCaptions(await convertMarkdownToHtml(path.join(__dirname, 'lint-fixture.md'), source));
            assert.deepEqual(lintRenderedHtml(html), []);
        });
    }
});
