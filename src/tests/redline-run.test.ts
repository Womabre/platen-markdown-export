import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { main } from '../index';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { buildRedline, hasRedline, redlineOutputPath } from '../redline-run';

/** `--diff` through the CLI parser, the join in redline-run.ts, and `main()`. */

let dir: string;
const OLD = '---\nTitle: Spec\nMode: html\nRevision: 1\nStatus: Work In Progress\n---\n\n## Scope\n\nThe station has two pumps.\n\n## Old part\n\nGone soon.\n';
// A revision row dated in the past: an ordinary export of this document stamps
// it with today's date, so it is a document an export does write to.
const NEW = '---\nTitle: Spec\nMode: html\nStatus: Work In Progress\nRevisions:\n  - Revision: 2\n    Date: "2020-01-01"\n    Author: A\n    Remarks: second\n---\n\n## Scope\n\nThe station has three pumps.\n\n## New part\n\nJust added.\n';

const exits = (code: number, message?: RegExp) => (err: unknown): boolean =>
    err instanceof ExitError && err.exitCode === code && (!message || message.test(err.message));

/** A fresh folder holding the current document and an old copy of it. */
function pair(name: string): { doc: string; old: string; folder: string } {
    const folder = fs.mkdtempSync(path.join(dir, `${name}-`));
    const doc = path.join(folder, 'spec.md');
    const old = path.join(folder, 'spec-old.md');
    fs.writeFileSync(doc, NEW);
    fs.writeFileSync(old, OLD);
    return { doc, old, folder };
}

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-run-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('parseArgs --diff', () => {
    it('is off unless asked for, and takes its value in both spellings', () => {
        assert.equal(parseArgs(['doc.md']).diff, null);
        assert.equal(parseArgs(['--diff', 'HEAD~1', 'doc.md']).diff, 'HEAD~1');
        assert.equal(parseArgs(['--diff=v1.2', 'doc.md']).diff, 'v1.2');
    });

    it('requires a value', () => {
        assert.throws(() => parseArgs(['doc.md', '--diff']), exits(2));
    });

    it('refuses the flags a picture of a change cannot be combined with', () => {
        for (const flag of ['--release', '--watch', '--inspect']) {
            assert.throws(() => parseArgs(['--diff', 'HEAD', flag, 'doc.md']),
                exits(2, new RegExp(`--diff cannot be combined with ${flag}`)), flag);
        }
        assert.throws(() => parseArgs(['--lint', '--diff', 'HEAD', 'doc.md']),
            exits(2, /--lint cannot be combined with --diff/));
    });
});

describe('redlineOutputPath', () => {
    it('marks the file name and keeps the folder and the extension', () => {
        assert.equal(redlineOutputPath(path.join('out', 'report_Rev3.pdf')), path.join('out', 'report_Rev3_redline.pdf'));
        assert.equal(redlineOutputPath('report.html'), 'report_redline.html');
        assert.equal(redlineOutputPath('my.report_Rev2.pdf'), 'my.report_Rev2_redline.pdf');
    });

    it('never returns the path it was given', () => {
        for (const p of ['a.pdf', 'a', 'dir.d/a.html', '.hidden'])
            assert.notEqual(redlineOutputPath(p), p);
    });
});

describe('buildRedline', () => {
    const deps = { isFile: () => true, readFile: () => OLD, cwd: '/nowhere' };

    it('keeps the frontmatter byte for byte and marks only the body', () => {
        const r = buildRedline(NEW, 'spec-old.md', '/nowhere/spec.md', 'en', deps);
        const head = NEW.slice(0, NEW.indexOf('## Scope'));
        assert.ok(r.source.startsWith(head), 'frontmatter block is unchanged and first');
        assert.equal(r.source.split('Revision: 2').length, 2, 'the current revision, once');
        assert.ok(!r.source.includes('Revision: 1\n'), 'nothing of the old frontmatter');
        assert.match(r.source, /<del>two<\/del>/);
        assert.match(r.source, /<ins>three<\/ins>/);
    });

    it('puts the legend first, with the counts and what it was compared with', () => {
        const r = buildRedline(NEW, 'spec-old.md', '/nowhere/spec.md', 'en', deps);
        const body = r.source.slice(r.source.indexOf('---', 3) + 3);
        assert.match(body, /^\n+<div class="redline-legend">/);
        assert.equal(r.comparedWith, 'spec-old.md');
        assert.match(r.source, /Compared with: <code>spec-old\.md<\/code>/);
        assert.ok(r.stats.added + r.stats.removed + r.stats.changed > 0);
        assert.ok(hasRedline(r.source));
    });

    it('writes the legend in the document language', () => {
        const r = buildRedline(NEW, 'spec-old.md', '/nowhere/spec.md', 'nl', deps);
        assert.match(r.source, /Vergeleken met/);
        assert.doesNotMatch(r.source, /Compared with/);
    });

    it('ignores a change that is only in the frontmatter', () => {
        const sameBody = OLD.replace('Revision: 1', 'Revision: 7');
        const r = buildRedline(sameBody, 'x.md', '/nowhere/spec.md', 'en', deps);
        assert.deepEqual(r.stats, { added: 0, removed: 0, changed: 0 });
        assert.ok(r.source.endsWith(OLD.slice(OLD.indexOf('## Scope'))), 'the body is as written');
    });

    it('works on a document with no frontmatter at all', () => {
        const r = buildRedline('# T\n\nNew text.\n', 'x.md', '/nowhere/t.md', 'en',
            { ...deps, readFile: () => '# T\n\nOld text.\n' });
        assert.match(r.source, /^\n<div class="redline-legend">/);
        assert.match(r.source, /<ins>New<\/ins>/);
    });

    it('escapes what it was compared with', () => {
        const r = buildRedline(NEW, 'a<b>&.md', '/nowhere/spec.md', 'en', deps);
        assert.match(r.source, /<code>a&lt;b&gt;&amp;\.md<\/code>/);
    });

    it('passes on the refusal of a value git could read as an option', () => {
        assert.throws(() => buildRedline(NEW, '--output=/tmp/x', '/nowhere/spec.md', 'en', { ...deps, isFile: () => false }),
            exits(2, /starts with "-"/));
    });
});

describe('main() --diff', () => {
    it('writes the redline beside the ordinary output, under its own name', async () => {
        const { doc, old, folder } = pair('name');
        await main({ argv: ['--quiet', '--diff', old, doc] });
        assert.deepEqual(fs.readdirSync(folder).sort(), ['spec-old.md', 'spec.md', 'spec_Rev2_redline.html']);
    });

    it('is tested on a document an ordinary export does write to', async () => {
        const { doc } = pair('control');
        const result = await main({ argv: ['--quiet', doc] });
        assert.notEqual(fs.readFileSync(doc, 'utf8'), NEW, 'the control export stamped the date');
        assert.notEqual(result.sourceWritten, null);
    });

    it('never writes the source document, even without --no-bump', async () => {
        const { doc, old } = pair('source');
        const past = new Date('2020-01-01T00:00:00Z');
        fs.utimesSync(doc, past, past);
        const result = await main({ argv: ['--quiet', '--diff', old, doc] });
        assert.equal(fs.readFileSync(doc, 'utf8'), NEW);
        assert.equal(fs.statSync(doc).mtimeMs, past.getTime());
        assert.equal(result.sourceWritten, null);
    });

    it('never writes the file it was compared with', async () => {
        const { doc, old } = pair('old');
        await main({ argv: ['--quiet', '--diff', old, doc] });
        assert.equal(fs.readFileSync(old, 'utf8'), OLD);
    });

    it('renders the marks, the legend and the redline styles', async () => {
        const { doc, old, folder } = pair('marks');
        await main({ argv: ['--quiet', '--diff', old, doc] });
        const html = fs.readFileSync(path.join(folder, 'spec_Rev2_redline.html'), 'utf8');
        assert.match(html, /<del>two<\/del>/);
        assert.match(html, /<ins>three<\/ins>/);
        assert.match(html, /class="rev-removed"/);
        assert.match(html, /class="rev-added"/);
        assert.match(html, /<div class="redline-legend">/);
        assert.match(html, /\.rev-removed \{ border-left-color/);
        assert.match(html, /Compared with: <code>spec-old\.md<\/code>/);
    });

    it('keeps a deleted heading out of the headings', async () => {
        const { doc, old, folder } = pair('heading');
        await main({ argv: ['--quiet', '--diff', old, doc] });
        const html = fs.readFileSync(path.join(folder, 'spec_Rev2_redline.html'), 'utf8');
        assert.match(html, /Old part/);
        assert.doesNotMatch(html, /<h2[^>]*id="old-part"/);
        assert.match(html, /<h2[^>]*id="new-part"/);
    });

    it('leaves an ordinary export of the same document free of redline styles', async () => {
        const { doc, folder } = pair('plain');
        await main({ argv: ['--quiet', '--no-bump', doc] });
        const html = fs.readFileSync(path.join(folder, 'spec_Rev2.html'), 'utf8');
        assert.doesNotMatch(html, /redline-legend|rev-removed|rev-added/);
    });

    it('takes --output at its word', async () => {
        const { doc, old, folder } = pair('output');
        const out = path.join(folder, 'changes.html');
        await main({ argv: ['--quiet', '--diff', old, '--output', out, doc] });
        assert.ok(fs.existsSync(out));
        assert.ok(!fs.existsSync(path.join(folder, 'spec_Rev2_redline.html')));
    });

    it('writes nothing on a dry run', async () => {
        const { doc, old, folder } = pair('dry');
        await main({ argv: ['--quiet', '--dry-run', '--diff', old, doc] });
        assert.deepEqual(fs.readdirSync(folder).sort(), ['spec-old.md', 'spec.md']);
    });

    it('exits 3 and writes nothing when the earlier version cannot be read', async () => {
        const { doc, folder } = pair('unreadable');
        // Outside any repository, so a name that is not a file cannot be a ref either.
        const env = process.env.GIT_CEILING_DIRECTORIES;
        process.env.GIT_CEILING_DIRECTORIES = path.dirname(folder);
        try {
            await assert.rejects(main({ argv: ['--quiet', '--diff', 'no-such-ref', doc] }), exits(3));
        } finally {
            if (env === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
            else process.env.GIT_CEILING_DIRECTORIES = env;
        }
        assert.deepEqual(fs.readdirSync(folder).sort(), ['spec-old.md', 'spec.md']);
    });

    it('refuses an HTML input', async () => {
        const { old, folder } = pair('html');
        const page = path.join(folder, 'page.html');
        fs.writeFileSync(page, '<!DOCTYPE html><html><head><title>P</title></head><body><p>x</p></body></html>');
        await assert.rejects(main({ argv: ['--quiet', '--mode', 'html', '--diff', old, '-o', path.join(folder, 'o.html'), page] }),
            exits(2, /--diff needs a Markdown document/));
    });
});
