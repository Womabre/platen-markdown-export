import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { main } from '../index';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { resetWarnings, warningCount } from '../logger';

/** `--lint` through the CLI parser and through `main()`, in-process. */

let dir: string;
const write = (name: string, body: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `---\nTitle: Lint run\nMode: html\nStatus: Work In Progress\n---\n\n${body}`);
    return file;
};
const exits = (code: number, message?: RegExp) => (err: unknown): boolean =>
    err instanceof ExitError && err.exitCode === code && (!message || message.test(err.message));

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-lint-run-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('parseArgs --lint', () => {
    it('is off unless asked for, and still requires a document', () => {
        assert.equal(parseArgs(['doc.md']).lint, false);
        assert.deepEqual(parseArgs(['doc.md']).lintSkip, []);
        assert.equal(parseArgs(['--lint', 'doc.md']).lint, true);
        assert.throws(() => parseArgs(['--lint']), /no input file specified/);
    });

    it('takes no value', () => {
        assert.throws(() => parseArgs(['--lint=yes', 'doc.md']), exits(2, /takes no value/));
    });

    it('reads --lint-skip in both spellings', () => {
        assert.deepEqual(parseArgs(['--lint', '--lint-skip', 'missing-alt, heading-skip', 'doc.md']).lintSkip,
            ['missing-alt', 'heading-skip']);
        assert.deepEqual(parseArgs(['--lint', '--lint-skip=empty-link', 'doc.md']).lintSkip, ['empty-link']);
    });

    it('exits 2 on an unknown rule and names the valid ones', () => {
        assert.throws(() => parseArgs(['--lint', '--lint-skip', 'no-such-rule', 'doc.md']),
            exits(2, /Unknown lint rule "no-such-rule"[\s\S]*heading-skip/));
    });

    it('refuses --lint-skip without --lint', () => {
        assert.throws(() => parseArgs(['--lint-skip', 'missing-alt', 'doc.md']), exits(2, /only means something with --lint/));
    });

    it('refuses the flags that only mean something for an export', () => {
        for (const flags of [['--watch'], ['--release'], ['--open'], ['--output', 'x.pdf'], ['--dry-run'],
                             ['--inspect'], ['--diff', 'HEAD']]) {
            assert.throws(() => parseArgs(['--lint', ...flags, 'doc.md']),
                exits(2, new RegExp(`--lint cannot be combined with ${flags[0]}`)), flags[0]);
        }
    });
});

describe('main() --lint', () => {
    const BAD = '## One\n\n#### Skipped\n\n![](x.png) and [gone](#nowhere).\n';

    it('does not report a stale table of contents entry, which the export rebuilds', async () => {
        // The list still names the heading's old anchor. An export rebuilds the
        // list from the headings, so no output carries the broken link.
        const file = write('stale-toc.md',
            '## Contents\n\n- [Old name](#old-name)\n- [Two](#two)\n\n## New name\n\nText.\n\n## Two\n\nMore.\n');
        resetWarnings();
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 0);
    });

    it('still reports a broken link in the text of a document that has a table of contents', async () => {
        const file = write('toc-and-broken.md',
            '## Contents\n\n- [One](#one)\n\n## One\n\nSee [gone](#nowhere).\n');
        resetWarnings();
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 1);
    });

    it('reports each finding as a warning that names its rule', async () => {
        const file = write('bad.md', BAD);
        const result = await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 3);
        assert.deepEqual(result, { sourceWritten: null, dependencies: [] });
    });

    it('exits 6 under --strict when there is a finding, and 0 when there is none', async () => {
        const bad = write('strict-bad.md', BAD);
        await assert.rejects(() => main({ argv: ['--quiet', '--lint', '--strict', bad] }), exits(6));
        const good = write('strict-good.md', '## One\n\n### Two\n\n[One](#one)\n');
        await main({ argv: ['--quiet', '--lint', '--strict', good] });
        assert.equal(warningCount(), 0);
    });

    it('leaves out the rules in --lint-skip', async () => {
        const file = write('skip.md', BAD);
        await main({ argv: ['--quiet', '--lint', '--lint-skip', 'heading-skip,missing-alt', file] });
        assert.equal(warningCount(), 1);
    });

    it('writes nothing: no output beside the document, and the document byte for byte', async () => {
        const sub = fs.mkdtempSync(path.join(dir, 'clean-'));
        const file = path.join(sub, 'doc.md');
        // A status that earns a date stamp on an export, with no --no-bump.
        const text = '---\nTitle: T\nMode: html\nStatus: Work In Progress\nRevisions:\n'
            + '    - { Revision: 1, Date: 01-01-2020, Author: A, Remarks: R }\n---\n\n## One\n\n- [One](#one){.x}\n';
        fs.writeFileSync(file, text);
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(fs.readFileSync(file, 'utf8'), text);
        assert.deepEqual(fs.readdirSync(sub), ['doc.md']);
    });

    it('needs no theme: a document naming one that does not exist is still linted', async () => {
        const file = path.join(dir, 'no-theme.md');
        fs.writeFileSync(file, '---\nTitle: T\nTheme: no-such-theme\nMode: pdf\n---\n\n## One\n\n#### Four\n');
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 1);
    });

    it('reports an unresolved include on the way', async () => {
        const file = write('include.md', '## One\n\n[!include](missing.md)\n');
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 1);
    });

    it('lints an HTML input as it stands', async () => {
        const file = path.join(dir, 'page.html');
        fs.writeFileSync(file, '<html><body><h1>T</h1><h3>Skip</h3><img src="a.png"></body></html>');
        await main({ argv: ['--quiet', '--lint', file] });
        assert.equal(warningCount(), 2);
    });

    it('exits 3 for a document that does not exist', async () => {
        await assert.rejects(() => main({ argv: ['--quiet', '--lint', path.join(dir, 'nope.md')] }), exits(3, /not found/));
    });
});

describe('main() --lint --json', () => {
    /** Runs `main()` and returns what reached stdout and stderr, and what it threw. */
    async function run(argv: string[]): Promise<{ stdout: string; stderr: string; error: unknown }> {
        const out: string[] = [];
        const err: string[] = [];
        const { log, error } = console;
        console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
        console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
        let thrown: unknown;
        try {
            resetWarnings();
            await main({ argv });
        } catch (e) {
            thrown = e;
        } finally {
            console.log = log;
            console.error = error;
        }
        return { stdout: out.join('\n'), stderr: err.join('\n'), error: thrown };
    }

    it('prints one JSON document with the rule, message and line of every finding', async () => {
        const args = parseArgs(['--lint', '--json', 'doc.md']);
        assert.deepEqual([args.lint, args.json], [true, true]);
        assert.throws(() => parseArgs(['--lint', '--json', '--watch', 'doc.md']), exits(2, /--lint cannot be combined with --watch/));
        const file = write('json.md', '## One\n\n#### Skipped\n\n![](x.png)\n');
        const r = await run(['--lint', '--json', file]);
        assert.equal(r.error, undefined);
        assert.deepEqual(JSON.parse(r.stdout), {
            file,
            findings: [
                { rule: 'heading-skip', message: 'Heading level skip: <h4> "Skipped" follows <h2> "One"', line: 9 },
                { rule: 'missing-alt', message: 'Image without alt text: "x.png"', line: 11 },
            ],
        });
        assert.match(r.stderr, /WARNING: lint\(heading-skip\)/, 'the warnings stay on stderr');
    });

    it('keeps the include progress out of stdout, and names the included file', async () => {
        const sub = fs.mkdtempSync(path.join(dir, 'inc-'));
        fs.writeFileSync(path.join(sub, 'chapter.md'), '![](c.png)\n');
        const file = path.join(sub, 'doc.md');
        fs.writeFileSync(file, '---\nTitle: T\n---\n\n[!include](chapter.md)\n');
        const r = await run(['--lint', '--json', file]);
        const { findings } = JSON.parse(r.stdout);
        assert.equal(findings.length, 1);
        assert.equal(findings[0].line, 5);
        assert.equal(findings[0].include, 'chapter.md');
    });

    it('prints an empty list for a clean document', async () => {
        const file = write('json-clean.md', '## One\n');
        const r = await run(['--lint', '--json', file]);
        assert.deepEqual(JSON.parse(r.stdout), { file, findings: [] });
        assert.equal(r.stderr, '');
    });

    it('prints the document before --strict exits 6', async () => {
        const file = write('json-strict.md', '![](x.png)\n');
        const r = await run(['--lint', '--json', '--strict', file]);
        assert.ok(exits(6)(r.error), String(r.error));
        assert.equal(JSON.parse(r.stdout).findings.length, 1);
    });

    it('gives an HTML input the line in the HTML file', async () => {
        const file = path.join(dir, 'lines.html');
        fs.writeFileSync(file, '<html>\n<body>\n<h1>T</h1>\n<h3>Skip</h3>\n<p><a href="#no">x</a>\n<img\n  src="a.png"></p>\n</body>\n</html>\n');
        const r = await run(['--lint', '--json', file]);
        assert.deepEqual(JSON.parse(r.stdout).findings.map((f: { rule: string; line: number }) => [f.rule, f.line]),
            [['heading-skip', 4], ['broken-anchor', 5], ['missing-alt', 6]]);
    });
});
