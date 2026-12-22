import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { parseArgs } from '../cli';
import { runBatch, findDocuments, worstExitCode, type DocumentRun } from '../batch';
import { ExitError } from '../errors';
import { setQuiet, resetWarnings } from '../logger';

/**
 * Batch input: several documents, or a folder of them, in one run.
 *
 * The end-to-end half spawns the real CLI, because what a batch promises is
 * about processes: exit codes, what is on stdout, which files are on disk
 * afterwards. Everything exports in `--mode html` or with `Mode: html`, so it
 * needs no WeasyPrint, no Chromium and no network.
 */

const CLI = path.join(__dirname, '..', 'index.js');

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-batch-')); });
afterEach(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

function doc({ mode = 'html' as string | null, revision = 1, body = 'Body text.' } = {}): string {
    return `---\nTitle: T\n${mode === null ? '' : `Mode: ${mode}\n`}Revision: ${revision}\n---\n\n# T\n\n${body}\n`;
}

/** Writes a file below the temp folder, creating its folders. */
function put(rel: string, content: string): string {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

const there = (rel: string): boolean => fs.existsSync(path.join(dir, rel));

function cli(...argv: string[]): { code: number | null; out: string; err: string } {
    const r = spawnSync(process.execPath, [CLI, ...argv], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The per-document result lines of a run: those that open with a mark. */
const resultLines = (out: string): string[] =>
    out.split('\n').map(l => l.trim()).filter(l => /^[✔✖–] .*\.(md|html)\b/.test(l));

function usageError(argv: string[]): string {
    try { parseArgs(argv); }
    catch (err) {
        assert.ok(err instanceof ExitError, String(err));
        assert.equal(err.exitCode, 2);
        return err.message;
    }
    assert.fail(`expected a usage error for ${argv.join(' ')}`);
}

describe('batch input: which documents', () => {
    it('exports every file named on the command line, with one result line each and a summary', () => {
        put('a.md', doc()); put('b.md', doc({ revision: 2 }));
        const r = cli('a.md', 'b.md');
        assert.equal(r.code, 0, r.err);
        assert.ok(there('a_Rev1.html') && there('b_Rev2.html'));
        const lines = resultLines(r.out);
        assert.equal(lines.length, 2, r.out);
        assert.ok(lines.some(l => l.startsWith('✔ a.md') && l.includes('a_Rev1.html')), r.out);
        assert.ok(lines.some(l => l.startsWith('✔ b.md') && l.includes('b_Rev2.html')), r.out);
        assert.match(r.out, /2 documents: 2 exported/);
    });

    it('searches a folder recursively for .md files that declare a Mode', () => {
        put('docs/a.md', doc());
        put('docs/deep/er/b.md', doc());
        put('docs/README.md', '# Readme\n');
        put('docs/no-mode.md', doc({ mode: null }));
        put('docs/empty-mode.md', doc({ mode: '' }));
        put('docs/notes.txt', doc());
        const r = cli('docs');
        assert.equal(r.code, 0, r.err);
        assert.ok(there('docs/a_Rev1.html') && there('docs/deep/er/b_Rev1.html'));
        assert.equal(resultLines(r.out).length, 2, r.out);
        for (const f of ['docs/README.html', 'docs/no-mode_Rev1.html', 'docs/empty-mode_Rev1.html'])
            assert.ok(!there(f), `${f} must not be written`);
    });

    it('leaves a document without a Mode alone even when --mode is given', () => {
        put('docs/a.md', doc());
        put('docs/README.md', '# Readme\n');
        const r = cli('--mode', 'html', 'docs');
        assert.equal(r.code, 0, r.err);
        assert.ok(there('docs/a_Rev1.html'));
        assert.ok(!there('docs/README.html'));
    });

    it('skips hidden folders and node_modules, but searches a hidden folder that is named', () => {
        put('docs/a.md', doc());
        put('docs/.git/b.md', doc());
        put('docs/sub/node_modules/pkg/c.md', doc());
        put('.drafts/d.md', doc());
        assert.deepEqual(findDocuments(path.join(dir, 'docs')), [path.join(dir, 'docs', 'a.md')]);
        assert.deepEqual(findDocuments(path.join(dir, '.drafts')), [path.join(dir, '.drafts', 'd.md')]);
    });

    it('reads Mode in any casing, and hands on a document whose frontmatter does not parse', () => {
        put('docs/upper.md', doc().replace('Mode:', 'MODE:'));
        put('docs/broken.md', '---\nMode: html\nTitle: "unclosed\n---\n\n# T\n');
        put('docs/broken-no-mode.md', '---\nTitle: "unclosed\n---\n\nMode: html\n');
        assert.deepEqual(findDocuments(path.join(dir, 'docs')).map(f => path.basename(f)), ['broken.md', 'upper.md']);
    });

    it('does not follow a folder symlink, so a loop cannot trap it', { skip: process.platform === 'win32' }, () => {
        put('docs/a.md', doc());
        fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, 'docs', 'loop'));
        assert.deepEqual(findDocuments(path.join(dir, 'docs')).map(f => path.basename(f)), ['a.md']);
    });

    it('exports a document named twice once', () => {
        put('docs/a.md', doc());
        const r = cli('docs', 'docs/a.md', './docs/a.md');
        assert.equal(r.code, 0, r.err);
        assert.equal(resultLines(r.out).length, 1, r.out);
    });

    it('exits 3 when a folder holds no document with a Mode', () => {
        put('docs/README.md', '# Readme\n');
        const r = cli('docs');
        assert.equal(r.code, 3);
        assert.match(r.err, /docs/);
        assert.match(r.err, /Mode/);
    });

    it('says so for a named file that sets no Mode, and does not fail on it', () => {
        put('a.md', doc()); put('README.md', '# Readme\n');
        const r = cli('a.md', 'README.md');
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /– README\.md.*no Mode/);
        assert.match(r.out, /2 documents: 1 exported, 1 with nothing to do/);
    });
});

describe('batch input: failures', () => {
    it('exports the documents around one that fails, and exits with its code', () => {
        put('a.md', doc()); put('c.md', doc());
        const r = cli('a.md', 'missing.md', 'c.md');
        assert.equal(r.code, 3, r.err);
        assert.ok(there('a_Rev1.html') && there('c_Rev1.html'), 'the documents after the failure are exported');
        assert.match(r.out, /✖ missing\.md.*exit 3/);
        assert.match(r.out, /3 documents: 2 exported, 1 failed/);
        assert.match(r.err, /Markdown file not found/, 'the reason is on stderr');
    });

    it('survives a document whose frontmatter does not parse', () => {
        put('docs/bad.md', '---\nMode: html\nTitle: "unclosed\n---\n\n# T\n');
        put('docs/good.md', doc());
        const r = cli('docs');
        assert.equal(r.code, 1);
        assert.ok(there('docs/good_Rev1.html'));
        assert.match(r.out, /1 exported, 1 failed/);
    });

    it('passes the flags on to every document, and shows each document\'s warnings under its name', () => {
        put('a.md', doc()); put('b.md', doc({ body: '![x](nope.png)' }));
        const r = cli('--strict', '--no-bump', 'a.md', 'b.md');
        assert.equal(r.code, 6, r.err);
        assert.ok(there('b_Rev1.html'), 'a document --strict refuses is still written');
        assert.match(r.err, /b\.md:\n[\s\S]*nope\.png/);
        assert.match(r.out, /1 exported, 1 refused by --strict/);
    });

    it('ranks a document that was not written above one --strict refused', () => {
        assert.equal(worstExitCode([0, 0]), 0);
        assert.equal(worstExitCode([0, 6, 0]), 6);
        assert.equal(worstExitCode([6, 3, 0]), 3);
        assert.equal(worstExitCode([1, 4, 6]), 4);
        assert.equal(worstExitCode([]), 0);
    });

    it('fails when two documents write the same output, naming both', () => {
        // `_v1` and `_v2` are stripped from a derived name, so these collide.
        put('spec_v1.md', doc()); put('spec_v2.md', doc());
        const r = cli('spec_v1.md', 'spec_v2.md');
        assert.equal(r.code, 2);
        assert.match(r.err, /spec_v1\.md/);
        assert.match(r.err, /spec_v2\.md/);
        assert.match(r.err, /spec_Rev1\.html/);
    });
});

describe('batch input: usage', () => {
    for (const flags of [['--output', 'x.pdf'], ['--watch'], ['--open'], ['--diff', 'HEAD'],
                         ['--inspect'], ['--preview-cover'], ['--json']]) {
        it(`refuses ${flags[0]} with several inputs`, () => {
            assert.match(usageError([...flags, 'a.md', 'b.md']), new RegExp(flags[0]));
        });
        it(`refuses ${flags[0]} with a folder`, () => {
            assert.match(usageError([...flags, dir]), new RegExp(flags[0]));
        });
    }

    it('refuses an input that is neither a document nor a folder, before exporting any', () => {
        assert.match(usageError(['a.md', 'photo.png']), /photo\.png/);
        assert.match(usageError(['a.md', 'no-such-folder']), /no-such-folder/);
    });

    it('takes a repeated --input as several inputs', () => {
        assert.deepEqual(parseArgs(['-i', 'a.md', '--input=b.md']).batch?.inputs, ['a.md', 'b.md']);
    });

    it('keeps a leading stylesheet a stylesheet, for one document and for several', () => {
        const one = parseArgs(['theme.css', 'doc.md']);
        assert.equal(one.stylesheetPath, 'theme.css');
        assert.equal(one.inputFile, 'doc.md');
        assert.equal(one.batch, null);

        const two = parseArgs(['theme.css', 'a.md', 'b.md']);
        assert.deepEqual(two.batch?.inputs, ['a.md', 'b.md']);
        assert.deepEqual(two.batch?.argv.slice(0, 2), ['-s', 'theme.css']);
        assert.equal(parseArgs(['none', 'doc.md']).stylesheetPath, 'none');
    });

    it('is not a batch for one document, however it is named', () => {
        for (const argv of [['doc.md'], ['doc.html'], ['-i', 'doc.md'], ['-s', 'x.css', 'doc.md'], ['-i', 'doc.md', 'x.css', 'y.md']])
            assert.equal(parseArgs(argv).batch, null, argv.join(' '));
    });

    it('hands each document the run\'s own flags and none of its inputs', () => {
        const { batch } = parseArgs(['--theme=default', 'a.md', '--strict', 'b.md', '--dpi', '150']);
        assert.deepEqual(batch?.argv, ['--theme', 'default', '--strict', '--dpi', '150']);
    });
});

describe('batch input: the pool', () => {
    const ok: DocumentRun = { code: 0, out: '✔ x.html — 1 KB in 0.1 s', err: '' };

    /** Runs a batch over `n` documents with a fake export, recording what overlapped. */
    async function pooled(n: number, limit: number): Promise<{ peak: number; envs: Array<string | undefined>; argvs: string[][] }> {
        const inputs = Array.from({ length: n }, (_, i) => put(`d${i}/doc.md`, doc()));
        let active = 0, peak = 0;
        const envs: Array<string | undefined> = [];
        const argvs: string[][] = [];
        const log = console.log;
        console.log = () => { /* the result lines are not what is tested here */ };
        setQuiet(true);
        try {
            await runBatch({ inputs, argv: ['--strict'] }, { strict: false, verb: 'exported' }, {
                limit,
                run: async (argv, env) => {
                    peak = Math.max(peak, ++active);
                    envs.push(env.EXPORT_PDF_CONCURRENCY);
                    argvs.push([...argv]);
                    await new Promise(resolve => setTimeout(resolve, 5));
                    active--;
                    return ok;
                },
            });
        } finally { console.log = log; setQuiet(false); resetWarnings(); }
        return { peak, envs, argvs };
    }

    it('never runs more documents at once than the limit', async () => {
        assert.equal((await pooled(9, 3)).peak, 3);
    });

    it('shares one render budget between the documents, so the documented ceiling holds for the whole run', async () => {
        assert.deepEqual(new Set((await pooled(9, 3)).envs), new Set(['1']));
        assert.deepEqual(new Set((await pooled(2, 8)).envs), new Set(['4']));
    });

    it('names each document with -i, so a file name can never be read as an option', async () => {
        const { argvs } = await pooled(2, 2);
        assert.equal(argvs.length, 2);
        for (const argv of argvs) {
            assert.deepEqual(argv.slice(0, -1), ['--strict', '--quiet', '-i']);
            assert.match(argv.at(-1) ?? '', /doc\.md$/);
        }
    });
});
