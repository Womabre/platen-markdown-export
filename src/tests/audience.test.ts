import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { main, describeDocument } from '../index';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { extractFrontmatter } from '../frontmatter';
import { convertMarkdownToHtml } from '../markdown';
import { resetWarnings, setQuiet } from '../logger';

/**
 * `::: only` / `::: except`, `--audience` and the `Audience` key.
 *
 * Asserted on rendered HTML, not on the filtered Markdown: what matters is what
 * a reader of the exported file can find in it.
 */

setQuiet(true);

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-audience-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

const exits = (code: number, message?: RegExp) => (err: unknown): boolean =>
    err instanceof ExitError && err.exitCode === code && (!message || message.test(err.message));

const folder = (name: string): string => fs.mkdtempSync(path.join(dir, `${name}-`));

/** The warnings `run` raises, one string per warning. */
async function warningsOf(run: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => { lines.push(String(line)); };
    resetWarnings();
    try { await run(); } finally { console.error = original; }
    return lines;
}

interface Rendered { html: string; warnings: string[]; deps: Set<string> }

/** The body content `convertMarkdownToHtml` makes of `body` for `audience`. */
async function render(body: string, audience: string | null, at = path.join(dir, 'doc.md')): Promise<Rendered> {
    const source = `---\nTitle: T\n${audience ? `Audience: ${audience}\n` : ''}---\n\n${body}`;
    const deps = new Set<string>();
    let html = '';
    const warnings = await warningsOf(async () => { html = await convertMarkdownToHtml(at, source, undefined, deps); });
    return { html: /<div class="github-markdown-content">\n([\s\S]*?)\n {2}<\/div>/.exec(html)![1].trim(), warnings, deps };
}

const text = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** One `::: only internal` block holding `SECRET`, between two public paragraphs. */
const SIMPLE = 'Before.\n\n::: only internal\nSECRET\n:::\n\nAfter.\n';

describe('parseArgs --audience', () => {
    it('is off unless asked for, and takes its value in both spellings', () => {
        assert.equal(parseArgs(['doc.md']).audience, null);
        assert.equal(parseArgs(['--audience', 'customer', 'doc.md']).audience, 'customer');
        assert.equal(parseArgs(['--audience=internal', 'doc.md']).audience, 'internal');
    });

    it('refuses a missing value and a value that is not one name', () => {
        assert.throws(() => parseArgs(['doc.md', '--audience']), exits(2));
        for (const bad of ['a,b', 'a b', '../x', 'a/b', '-x', '.', '{x}'])
            assert.throws(() => parseArgs(['--audience', bad, 'doc.md']), exits(2, /--audience/), bad);
    });

    it('has nothing to say about a cover preview', () => {
        assert.throws(() => parseArgs(['--preview-cover', '--audience', 'x', 'doc.md']), exits(2, /--preview-cover/));
    });
});

describe('which blocks an audience sees', () => {
    const doc = '::: only a, b\nONLYAB\n:::\n\n::: except a\nEXCEPTA\n:::\n\n::: except a, b\nEXCEPTAB\n:::\n';

    for (const [audience, seen] of Object.entries({
        a: ['ONLYAB'], b: ['ONLYAB', 'EXCEPTA'], c: ['EXCEPTA', 'EXCEPTAB'], B: ['ONLYAB', 'EXCEPTA'],
        all: ['ONLYAB', 'EXCEPTA', 'EXCEPTAB'], ALL: ['ONLYAB', 'EXCEPTA', 'EXCEPTAB'],
    })) it(`${audience} sees ${seen.join(', ')}`, async () => {
        const { html, warnings } = await render(doc, audience);
        assert.deepEqual(text(html).split(' '), seen);
        assert.deepEqual(warnings, []);
    });

    it('reads the marker in any casing and with extra spaces or none', async () => {
        for (const marker of ['::: Only Internal', ':::only internal', ':::   ONLY   other ,  internal  ', '::::: only internal']) {
            const close = /^:+/.exec(marker)![0];
            const body = `${marker}\nSECRET\n${close}\n`;
            assert.equal(text((await render(body, 'customer')).html), '', marker);
            assert.equal(text((await render(body, 'internal')).html), 'SECRET', marker);
        }
    });

    it('reads a block in a block: both have to let the audience in', async () => {
        const nested = ':::: only a, b\nOUTER\n\n::: only b\nINNER\n:::\n\nTAIL\n::::\n';
        assert.equal(text((await render(nested, 'a')).html), 'OUTER TAIL');
        assert.equal(text((await render(nested, 'b')).html), 'OUTER INNER TAIL');
        assert.equal(text((await render(nested, 'c')).html), '');
    });

    it('adds nothing to a block it keeps: the content is as if the markers were not there', async () => {
        const kept = await render('Before.\n::: only a\n## Heading\n\nText.\n:::\nAfter.\n', 'a');
        const plain = await render('Before.\n\n## Heading\n\nText.\n\nAfter.\n', 'a');
        assert.equal(kept.html.replace(/\s+/g, ' '), plain.html.replace(/\s+/g, ' '));
    });
});

describe('no audience chosen', () => {
    it('leaves every only block out, keeps the except blocks and warns once', async () => {
        const { html, warnings } = await render(
            `${SIMPLE}\n::: only customer\nCUSTOMER\n:::\n\n::: except internal\nPUBLIC\n:::\n`, null);
        assert.equal(text(html), 'Before. After. PUBLIC');
        assert.equal(warnings.length, 1, warnings.join('\n'));
        assert.match(warnings[0], /WARNING: No audience chosen.*2 "only" blocks/);
        assert.match(warnings[0], /customer, internal/);
    });

    it('warns once for a document whose blocks are partly in an included file', async () => {
        const f = folder('once');
        fs.writeFileSync(path.join(f, 'part.md'), SIMPLE);
        const { warnings } = await render(`${SIMPLE}\n[!include](part.md)\n`, null, path.join(f, 'doc.md'));
        assert.equal(warnings.length, 1, warnings.join('\n'));
    });

    it('says nothing about a document that has no audience blocks', async () => {
        assert.deepEqual((await render('Text.\n\n::: note\nN\n:::\n', null)).warnings, []);
        assert.deepEqual((await render('Text.\n', 'customer')).warnings, []);
    });
});

describe('an excluded block leaves no trace', () => {
    it('reads no include in it, and does not list it in the register', async () => {
        const f = folder('include');
        fs.writeFileSync(path.join(f, 'secret.md'), '# Secret chapter\n');
        fs.writeFileSync(path.join(f, 'public.md'), '# Public chapter\n');
        const body = '::: only internal\n[!include](secret.md)\n[!include](missing.md)\n:::\n\n[!include](public.md)\n';
        const file = path.join(f, 'doc.md');
        const source = `---\nTitle: T\nAudience: customer\nDocument Register: true\n---\n\n${body}`;
        const deps = new Set<string>();
        let html = '';
        const warnings = await warningsOf(async () => { html = await convertMarkdownToHtml(file, source, undefined, deps); });
        assert.deepEqual([...deps], [path.join(f, 'public.md')]);
        assert.deepEqual(warnings, []);
        assert.ok(!/secret/i.test(html), 'neither the chapter nor its register row');
        assert.match(html, /Public chapter/);
    });

    it('filters an included file too, in its register row as well', async () => {
        const f = folder('nested');
        fs.writeFileSync(path.join(f, 'part.md'), '::: only internal\n# SECRET title\n:::\n\n# Public title\n');
        const file = path.join(f, 'doc.md');
        const html = await convertMarkdownToHtml(file,
            '---\nTitle: T\nAudience: customer\nDocument Register: true\n---\n\n[!include](part.md)\n');
        assert.ok(!html.includes('SECRET'));
        assert.match(html, /<td>Public title<\/td>/);
    });

    it('filters an excerpt whose lines start inside the block', async () => {
        const f = folder('excerpt');
        fs.writeFileSync(path.join(f, 'part.md'), 'one\n\n::: only internal\nSECRET\n\nSECRET2\n:::\n\nnine\n');
        const at = path.join(f, 'doc.md');
        assert.equal(text((await render('[!include](part.md#L4-L9)\n', 'customer', at)).html), 'nine');
        assert.equal(text((await render('[!include](part.md#L4-L9)\n', 'internal', at)).html), 'SECRET SECRET2 nine');
    });

    it('renders no diagram, formula, footnote, abbreviation or sign-off table from it', async () => {
        const secret = '```mermaid\ngraph TD; A-->B\n```\n\n$$x^2$$\n\nNote[^s].\n\n[^s]: SECRETNOTE\n\n*[ABC]: SECRETABBR\n\n[!approvals]\n\n{{Secret}}\n';
        const source = `---\nTitle: T\nAudience: customer\nVariables: {A: b}\n---\n\nPublic ABC.\n\n::: only internal\n${secret}:::\n`;
        let html = '';
        const warnings = await warningsOf(async () => { html = await convertMarkdownToHtml(path.join(dir, 'x.md'), source); });
        assert.deepEqual(warnings, []);
        const plain = await convertMarkdownToHtml(path.join(dir, 'x.md'), '---\nTitle: T\n---\n\nPublic ABC.\n');
        assert.equal(html.replace(/\s+/g, ' '), plain.replace(/\s+/g, ' '));
    });

    it('is not in the exported HTML, its table of contents, its numbering or its anchors', async () => {
        const file = path.join(folder('trace'), 'doc.md');
        fs.writeFileSync(file, [
            '---', 'Title: T', 'Mode: html', 'Numbered Headings: true', '---', '', '# T', '', '## Contents', '',
            '- [One](#one)', '- [Secret plan](#secret-plan)', '- [Two](#two)', '', '## One', '', 'a', '',
            '::: only internal', '## Secret plan', '', 'SECRET', ':::', '', '## Two', '', 'b', ''].join('\n'));
        await main({ argv: ['--quiet', '--no-bump', '--strict', '--audience', 'customer', file] });
        const html = fs.readFileSync(path.join(path.dirname(file), 'doc_customer.html'), 'utf8');
        assert.ok(!/secret/i.test(html));
        assert.ok(!html.includes('platen:audience') && !html.includes('::: only'));
        const toc = text(/<nav class="toc">[\s\S]*?<\/nav>/.exec(html)![0]);
        assert.match(toc, /^1\.? One 2\.? Two$/);
    });

    it('leaves a tight list tight, an ordered list numbered from its start, and no empty bullet', async () => {
        const render1 = async (b: string): Promise<string> => (await render(b, 'customer')).html.replace(/\s+/g, '');
        const same = async (withBlock: string, without: string): Promise<void> =>
            assert.equal(await render1(withBlock), await render1(without), withBlock);

        await same('- a\n  ::: only internal\n  SECRET\n  :::\n- c\n', '- a\n- c\n');
        await same('- a\n- ::: only internal\n  SECRET\n  :::\n- c\n', '- a\n- c\n');
        await same('1. ::: only internal\n   SECRET\n   :::\n2. b\n3. c\n', '1. b\n2. c\n');
        await same('1. a\n\n::: only internal\n2. SECRET\n:::\n\n3. c\n', '1. a\n\n2. c\n');
        await same('para\n- ::: only internal\n  SECRET\n  :::\nafter\n', 'para\n\nafter\n');
        await same('> ::: only internal\n> SECRET\n> :::\n\nafter\n', 'after\n');
        await same('> a\n> ::: only internal\n> SECRET\n> :::\n> b\n', '> a\n>\n> b\n');
        await same('a\n::: only internal\nSECRET\n:::\nb\n', 'a\n\nb\n');
        await same('- - ::: only internal\n    SECRET\n    :::\n  - b\n- c\n', '- - b\n- c\n');
        await same('- a\n- ::: only customer\n  ::: only internal\n  SECRET\n  :::\n  :::\n- c\n', '- a\n- c\n');
        await same('a\n::: only internal\nSECRET\n:::\n---\n', 'a\n\n---\n');
        await same('- ::: only internal\n  SECRET\n  :::\n\n  public\n- c\n', '- public\n- c\n'.replace('- public\n', '- public\n\n'));
    });

    it('works inside an admonition of either spelling', async () => {
        for (const body of [
            '!!! note\n    Public.\n\n    ::: only internal\n    SECRET\n    :::\n\n    Tail.\n\nAfter.\n',
            ':::: note\nPublic.\n\n::: only internal\nSECRET\n:::\n\nTail.\n::::\n\nAfter.\n']) {
            assert.equal(text((await render(body, 'customer')).html), 'Note Public. Tail. After.');
            assert.equal(text((await render(body, 'internal')).html), 'Note Public. SECRET Tail. After.');
        }
    });

    it('reads a document with Windows line endings the same way', async () => {
        const { html, warnings } = await render(SIMPLE.replace(/\n/g, '\r\n'), 'customer');
        assert.equal(text(html), 'Before. After.');
        assert.deepEqual(warnings, []);
    });
});

describe('where an audience block ends', () => {
    it('is not ended by the close of a container inside it, of the same length or longer', async () => {
        for (const inner of ['::: note\nN\n:::', ':::: columns\n::: column\nC\n:::\n::::', ':::: note\nN\n::::']) {
            const body = `::: only internal\n${inner}\n\nSECRET\n:::\n\nAfter.\n`;
            const { html, warnings } = await render(body, 'customer');
            assert.equal(text(html), 'After.', inner);
            assert.deepEqual(warnings, []);
            assert.match(text((await render(body, 'internal')).html), /SECRET After\.$/, inner);
        }
    });

    it('is not ended by a marker inside a code fence in it, wherever the fence is', async () => {
        for (const inner of ['```md\n:::\n```', '- ```md\n  :::\n  ```', '10. x\n\n    ~~~\n:::\n    ~~~'.replace('\n:::', '\n    :::'),
            '- item\n\n  ```md\n  ::: note\n  ```']) {
            const { html, warnings } = await render(`::: only internal\n${inner}\n\nSECRET\n:::\n\nAfter.\n`, 'customer');
            assert.equal(text(html), 'After.', inner);
            assert.deepEqual(warnings, []);
        }
    });

    it('is not ended by the close of a container that a list item inside it opened', async () => {
        for (const inner of ['- :::: note\n  N\n\n  ::::', '- ::: note\n  N\n  :::', '1. - ::: only other\n     N\n     :::']) {
            const { html, warnings } = await render(`::: only internal\n${inner}\n\nSECRET\n:::\n\nAfter.\n`, 'customer');
            assert.equal(text(html), 'After.', inner);
            assert.deepEqual(warnings, []);
        }
    });

    it('ends where its own marker is, also in a layout container of the same length', async () => {
        const body = '::: note\n::: only internal\n::: tip\nT\n:::\nSECRET\n:::\nPublic.\n:::\nAfter.\n';
        const { html, warnings } = await render(body, 'customer');
        assert.equal(text(html), 'Note Public. After.');
        assert.deepEqual(warnings, []);
    });

    it('stays hidden, with a warning, when its containers do not add up', async () => {
        for (const body of [
            ':::: only internal\n::: note\nN\n::::\nSECRET\n::::\n',              // the note is closed with the wrong marker
            '::: only internal\n:::: note\n::: tip\nT\n::::\nSECRET\n::::\nSECRET\n:::\n',
            ':::: note\n::: only internal\n::: tip\nT\n::::\nSECRET\n:::\n::::\n',
            '::: only internal\n:::: note\nN\n:::\nSECRET\n']) {
            const { html, warnings } = await render(body, 'customer');
            assert.ok(!html.includes('SECRET'), `${body}\n${html}`);
            if (warnings.length) assert.match(warnings[0], /never closed/);
        }
    });

    it('hides everything after a marker that is never closed, and warns', async () => {
        const { html, warnings } = await render('Before.\n\n::: only internal\nSECRET\n\nMore.\n', 'customer');
        assert.equal(text(html), 'Before.');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /"::: only internal".*never closed/);
    });

    it('does not let an unclosed block in an included file swallow the document around it', async () => {
        const f = folder('unclosed');
        fs.writeFileSync(path.join(f, 'part.md'), 'Part.\n\n::: only internal\nSECRET\n');
        for (const audience of ['customer', 'internal']) {
            const { html } = await render('[!include](part.md)\n\nAfter.\n', audience, path.join(f, 'doc.md'));
            assert.match(text(html), audience === 'customer' ? /^Part\. After\.$/ : /^Part\. SECRET After\.$/);
        }
    });
});

describe('markers that are not a block', () => {
    it('shows a marker in a code fence as code and acts on none of it', async () => {
        for (const body of [
            '```md\n::: only internal\nSHOWN\n:::\n```\n',
            '- step\n\n  ```md\n  ::: only internal\n  SHOWN\n  :::\n  ```\n',
            '10. ```md\n    ::: only internal\n    SHOWN\n    :::\n    ```\n',
            '!!! note\n    ```md\n    ::: only internal\n    SHOWN\n    :::\n    ```\n',
            '````md\n```\n::: only internal\nSHOWN\n:::\n```\n````\n',
            '    ::: only internal\n    SHOWN\n    :::\n']) {
            const { html, warnings } = await render(body, 'customer');
            const code = text(/<pre[\s\S]*<\/pre>/.exec(html)?.[0] ?? '');
            assert.match(code, /::: only internal\s*SHOWN\s*:::/, body);
            assert.deepEqual(warnings, [], body);
        }
    });

    it('hides a block whose marker names no audience, or no valid one, and warns', async () => {
        for (const marker of ['::: only', '::: except', '::: only a b', '::: only internal {.x}', '::: only all', '::: only: internal']) {
            const { html, warnings } = await render(`Before.\n\n${marker}\nSECRET\n:::\n\nAfter.\n`, 'internal');
            assert.equal(text(html), 'Before. After.', marker);
            assert.equal(warnings.length, 1, marker);
            assert.ok(warnings[0].includes(`"${marker}"`), warnings[0]);
        }
    });

    it('hides a block that stands in raw HTML, without disturbing the HTML', async () => {
        for (const [body, want] of [
            ['<div>\n::: only internal\nSECRET\n:::\n</div>\n\nAfter.\n', '<div>\n</div>\n<p>After.</p>'],
            ['<div>\na\n::: only internal\n\n## SECRET\n\n:::\nb\n</div>\n', '<div>\na\n'],
            ['::: only internal\n<div>SECRET</div>\n:::\nAfter.\n', '<p>After.</p>'],
            ['<!--\na\n::: only internal\nSECRET\n:::\nb\n-->\n', '<!--\na\nb\n-->'],
        ]) {
            const { html, warnings } = await render(body, 'customer');
            assert.ok(html.startsWith(want), html);
            assert.ok(!/SECRET|platen:audience|:::/.test(html), html);
            assert.deepEqual(warnings, []);
        }
    });

    it('shows a marker in a <pre> as it is written', async () => {
        const { html, warnings } = await render('<pre>\n::: only internal\nSHOWN\n:::\n</pre>\n', 'customer');
        assert.match(html, /::: only internal\nSHOWN\n:::/);
        assert.deepEqual(warnings, []);
    });

    it('warns about a marker that is not read as a block, because its content is shown', async () => {
        for (const body of ['$$\n::: only internal\nx\n:::\n$$\n', 'Text\n    ::: only internal\n    x\n    :::\n']) {
            const { warnings } = await render(body, 'customer');
            assert.equal(warnings.length, 1, body);
            assert.match(warnings[0], /"::: only internal".*not read as a block/);
        }
    });

    it('leaves words that merely start with the marker alone', async () => {
        const { html, warnings } = await render('::: onlyfoo\nx\n:::\n', 'customer');
        assert.match(html, /::: onlyfoo/);
        assert.deepEqual(warnings, []);
    });

    it('does not honour a marker that a variable brings in', async () => {
        const source = '---\nTitle: T\nAudience: customer\nVariables:\n  Block: "::: only internal"\n---\n\n{{Block}}\nSECRET\n:::\n';
        const html = await convertMarkdownToHtml(path.join(dir, 'v.md'), source);
        assert.ok(!html.includes('SECRET'));
    });
});

describe('the Audience key', () => {
    const fm = (yaml: string) => extractFrontmatter('x.md', `---\nTitle: T\n${yaml}\n---\n`);

    it('is read in any casing, as text', () => {
        assert.equal(fm('audience: Customer').audience, 'Customer');
        assert.equal(fm('Audience: 2026').audience, '2026');
        assert.equal(fm('Lang: nl').audience, null);
    });

    it('warns about a value that is not one name and chooses none', async () => {
        for (const bad of ['Audience: a, b', 'Audience: [a, b]', 'Audience: ../x']) {
            const warnings = await warningsOf(async () => { assert.equal(fm(bad).audience, null, bad); });
            assert.equal(warnings.length, 1, bad);
        }
    });

    it('is reported by --inspect', () => {
        assert.equal(describeDocument(fm('Audience: customer'), 'x.md').audience, 'customer');
    });
});

describe('main() with an audience', () => {
    const doc = (key = ''): string =>
        `---\nTitle: T\nMode: html\n${key}Revision: 1\n---\n\n# T\n\n::: only internal\nINTERNAL\n:::\n\n::: only customer\nCUSTOMER\n:::\n`;
    const write = (name: string, content: string): { file: string; files: () => string[]; read: (n: string) => string } => {
        const f = folder(name);
        const file = path.join(f, 'doc.md');
        fs.writeFileSync(file, content);
        return { file, files: () => fs.readdirSync(f).filter(n => n !== 'doc.md').sort(),
                 read: n => fs.readFileSync(path.join(f, n), 'utf8') };
    };

    it('lets --audience win over the key, and marks the output name', async () => {
        const d = write('wins', doc('Audience: customer\n'));
        await main({ argv: ['--quiet', d.file] });
        await main({ argv: ['--quiet', '--audience', 'internal', d.file] });
        assert.deepEqual(d.files(), ['doc_Rev1.html', 'doc_Rev1_internal.html']);
        assert.ok(d.read('doc_Rev1.html').includes('CUSTOMER') && !d.read('doc_Rev1.html').includes('INTERNAL'));
        assert.ok(d.read('doc_Rev1_internal.html').includes('INTERNAL') && !d.read('doc_Rev1_internal.html').includes('CUSTOMER'));
    });

    it('does not mark the name for the document\'s own audience, in any casing', async () => {
        const d = write('own', doc('Audience: customer\n'));
        await main({ argv: ['--quiet', '--audience', 'Customer', d.file] });
        assert.deepEqual(d.files(), ['doc_Rev1.html']);
    });

    it('marks the name when the document has no audience of its own, and for "all"', async () => {
        const d = write('none', doc());
        await main({ argv: ['--quiet', '--audience', 'customer', d.file] });
        await main({ argv: ['--quiet', '--audience', 'all', d.file] });
        assert.deepEqual(d.files(), ['doc_Rev1_all.html', 'doc_Rev1_customer.html']);
    });

    it('takes --output at its word', async () => {
        const d = write('output', doc());
        await main({ argv: ['--quiet', '--audience', 'customer', '-o', path.join(path.dirname(d.file), 'x.html'), d.file] });
        assert.deepEqual(d.files(), ['x.html']);
    });

    it('exits 6 under --strict when no audience is chosen, and 0 when one is', async () => {
        const d = write('strict', doc());
        await assert.rejects(main({ argv: ['--quiet', '--strict', d.file] }), exits(6, /1 warning /));
        await main({ argv: ['--quiet', '--strict', '--audience', 'customer', d.file] });
    });

    it('never writes the audience into the document', async () => {
        const d = write('source', doc());
        await main({ argv: ['--quiet', '--audience', 'customer', d.file] });
        assert.equal(fs.readFileSync(d.file, 'utf8'), doc());
    });

    it('filters both sides of a redline, and keeps both name marks', async () => {
        const f = folder('redline');
        const file = path.join(f, 'doc.md');
        const old = path.join(f, 'old.md');
        const block = (word: string): string => `a\n::: only internal\nSECRET ${word}\n\n- ${word}SECRET\n:::\nb\n`;
        fs.writeFileSync(old, `---\nMode: html\n---\n\nKept.\n\n${block('old')}\nGone.\n\n::: only internal\nSECRET gone\n:::\n`);
        fs.writeFileSync(file, `---\nMode: html\n---\n\nKept.\n\n${block('new')}\nAdded.\n`);
        const warnings = await warningsOf(() => main({ argv: ['--quiet', '--strict', '--audience', 'customer', '--diff', old, file] }));
        assert.deepEqual(warnings, []);
        const html = fs.readFileSync(path.join(f, 'doc_customer_redline.html'), 'utf8');
        assert.ok(!html.includes('SECRET') && !html.includes('platen:audience') && !html.includes('::: only'));
        assert.match(html, /Gone/);
        assert.match(html, /Added/);
    });

    it('warns once about a redline with no audience chosen', async () => {
        const f = folder('redline-none');
        const file = path.join(f, 'doc.md');
        fs.writeFileSync(path.join(f, 'old.md'), doc());
        fs.writeFileSync(path.join(f, 'part.md'), SIMPLE);
        fs.writeFileSync(file, `${doc()}\n[!include](part.md)\n`);
        for (const extra of [[], ['--dry-run']]) {
            const warnings = await warningsOf(() => main({ argv: ['--quiet', ...extra, '--diff', path.join(f, 'old.md'), file] }));
            assert.equal(warnings.length, 1, warnings.join('\n'));
            assert.match(warnings[0], /No audience chosen.*3 "only" blocks/, 'the included file counts too');
        }
    });

    it('lints what the audience will get', async () => {
        const d = write('lint', '---\nTitle: T\n---\n\n# T\n\n[x](#secret)\n\n::: only internal\n## Secret\n:::\n');
        const customer = await warningsOf(() => main({ argv: ['--quiet', '--lint', '--audience', 'customer', d.file] }));
        const internal = await warningsOf(() => main({ argv: ['--quiet', '--lint', '--audience', 'internal', d.file] }));
        assert.equal(customer.filter(w => w.includes('broken-anchor')).length, 1);
        assert.equal(internal.length, 0, internal.join('\n'));
    });

    it('warns that an HTML input cannot be filtered', async () => {
        const f = folder('html');
        const file = path.join(f, 'page.html');
        fs.writeFileSync(file, '<html><head></head><body><p>x</p></body></html>');
        const warnings = await warningsOf(() => main({ argv: ['--quiet', '--mode', 'html', '--audience', 'customer', file] }));
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /HTML input/);
    });
});
