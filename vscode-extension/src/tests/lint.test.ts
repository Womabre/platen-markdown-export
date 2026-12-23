import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { LatestRuns, lintArgs, parseLintOutput, shouldLint } from '../core';

/** The editor-free half of lint in the Problems panel. */

const DOC = '---\nTitle: T\nMode: pdf\n---\n\n# T\n';
const file = { scheme: 'file', fsPath: '/w/doc.md', text: DOC };

describe('shouldLint', () => {
    it('lints a Markdown file that declares a Mode', () => {
        assert.equal(shouldLint(file, true), true);
        assert.equal(shouldLint({ ...file, fsPath: '/w/DOC.MARKDOWN', text: DOC.replace(/\n/g, '\r\n') }, true), true);
    });

    it('starts no run without a Mode, when switched off, or for anything but a Markdown file on disk', () => {
        assert.equal(shouldLint(file, true), true, 'the control: this one is linted');
        assert.equal(shouldLint({ ...file, text: '# Notes\n\nMode: pdf\n' }, true), false);
        assert.equal(shouldLint({ ...file, text: '---\nTitle: T\nDocument Info:\n    Mode: pdf\n---\n' }, true), false);
        assert.equal(shouldLint(file, false), false);
        assert.equal(shouldLint({ ...file, fsPath: '/w/page.html' }, true), false);
        assert.equal(shouldLint({ ...file, scheme: 'untitled' }, true), false);
        assert.equal(shouldLint({ ...file, scheme: 'git' }, true), false);
    });
});

describe('lintArgs', () => {
    it('asks for JSON about the one document', () => {
        assert.deepEqual(lintArgs(['/cli.js'], '/w/doc.md', []), ['/cli.js', '--lint', '--json', '/w/doc.md']);
    });

    it('passes the skipped rules as they are set, without knowing what rules exist', () => {
        assert.deepEqual(lintArgs([], '/w/doc.md', [' missing-alt', '', 'a-future-rule ']),
            ['--lint', '--json', '--lint-skip=missing-alt,a-future-rule', '/w/doc.md']);
        assert.deepEqual(lintArgs([], '/w/doc.md', ['  ']), ['--lint', '--json', '/w/doc.md']);
        assert.deepEqual(lintArgs([], '/w/doc.md', undefined), ['--lint', '--json', '/w/doc.md']);
        // A settings file can hold anything.
        assert.deepEqual(lintArgs([], '/w/doc.md', 'missing-alt' as unknown as string[]), ['--lint', '--json', '/w/doc.md']);
        assert.deepEqual(lintArgs([], '/w/doc.md', [1, 'x'] as unknown as string[]), ['--lint', '--json', '--lint-skip=x', '/w/doc.md']);
    });
});

describe('parseLintOutput', () => {
    const answer = (findings: unknown[]): string => `\n  ${JSON.stringify({ file: '/w/doc.md', findings }, null, 2)}\n\n`;

    it('turns findings into diagnostics on their lines, one with no line on line 1', () => {
        const out = parseLintOutput(0, answer([
            { rule: 'heading-skip', message: 'Skip', line: 9 },
            { rule: 'missing-alt', message: 'No alt', line: 11, include: 'chapter.md' },
            { rule: 'some-new-rule', message: 'New' },
        ]), '');
        assert.deepEqual(out, { ok: true, diagnostics: [
            { rule: 'heading-skip', message: 'Skip', line: 9 },
            { rule: 'missing-alt', message: 'No alt (in chapter.md)', line: 11 },
            { rule: 'some-new-rule', message: 'New', line: 1 },
        ] });
    });

    it('reads a clean answer as no diagnostics', () => {
        assert.deepEqual(parseLintOutput(0, answer([]), ''), { ok: true, diagnostics: [] });
    });

    it('fails, with the reason, on anything that is not that answer', () => {
        const reasonOf = (code: number | null, stdout: string, stderr = ''): string => {
            const out = parseLintOutput(code, stdout, stderr);
            assert.equal(out.ok, false, stdout);
            return out.ok ? '' : out.reason;
        };
        assert.equal(reasonOf(2, '', 'Error: Unknown lint rule "x" in --lint-skip.'), 'Unknown lint rule "x" in --lint-skip.');
        assert.equal(reasonOf(3, '', '   0.2s  ⚠  WARNING: lint(x): y\n   0.3s  ✖  Error: Markdown file not found: /w/doc.md'),
            'Markdown file not found: /w/doc.md');
        assert.equal(reasonOf(null, '', 'spawn nope ENOENT'), 'spawn nope ENOENT');
        // What the editor's Node prints first on Linux is not the reason.
        assert.equal(reasonOf(2, '', [
            '(node:4862) [SharpElectronLinux] Warning: Binaries provided by Electron for use on Linux may be incompatible with sharp',
            '(Use `code --trace-warnings ...` to show where the warning was created)',
            'Unknown lint rule "x" in --lint-skip.',
        ].join('\n')), 'Unknown lint rule "x" in --lint-skip.');
        assert.equal(reasonOf(1, '', ''), 'exit 1');
        // An exit that is not success is a failure even with findings on stdout.
        reasonOf(6, answer([]));
        // A CLI from before --lint --json prints its usual line and exits 0.
        assert.match(reasonOf(0, '\n  ✔ Lint: no findings in doc.md\n'), /did not answer with JSON/);
        for (const bad of ['{}', '[]', 'null', '{"findings":{}}', '{"findings":[null]}', '{"findings":[{"rule":"a"}]}',
                           '{"findings":[{"rule":"a","message":"m","line":"3"}]}',
                           '{"findings":[{"rule":"a","message":"m","line":0}]}']) {
            assert.match(reasonOf(0, bad), /does not read/, bad);
        }
    });

    it('reads what the CLI of this checkout actually prints', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-ext-lint-'));
        try {
            const doc = path.join(dir, 'doc.md');
            fs.writeFileSync(doc, '---\nTitle: T\nMode: html\n---\n\n## One\n\n#### Four\n\n![](a.png)\n');
            const cli = path.resolve(__dirname, '..', '..', '..', 'dist', 'index.js');
            const stdout = execFileSync(process.execPath, lintArgs([cli], doc, ['missing-alt']),
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            const out = parseLintOutput(0, stdout, '');
            assert.ok(out.ok, stdout);
            assert.deepEqual(out.diagnostics.map(d => [d.rule, d.line]), [['heading-skip', 8]]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('LatestRuns', () => {
    const tick = (ms = 25): Promise<void> => new Promise(r => setTimeout(r, ms));

    /** A scheduler whose runs finish only when the test says so. */
    function harness(delayMs = 5) {
        const started: string[] = [];
        const finish: Array<(value: string) => void> = [];
        const fail: Array<(err: Error) => void> = [];
        const done: Array<[string, string]> = [];
        const failed: Array<[string, string]> = [];
        const runs = new LatestRuns<string>({
            delayMs,
            run: key => new Promise((resolve, reject) => { started.push(key); finish.push(resolve); fail.push(reject); }),
            done: (key, value) => { done.push([key, value]); },
            failed: (key, err) => { failed.push([key, (err as Error).message]); },
        });
        return { runs, started, finish, fail, done, failed };
    }

    it('debounces a burst into one run', async () => {
        const h = harness();
        h.runs.request('a');
        h.runs.request('a');
        h.runs.request('a');
        await tick();
        assert.deepEqual(h.started, ['a']);
    });

    it('never overlaps two runs for one key, and delivers them in the order asked', async () => {
        const h = harness();
        h.runs.request('a');
        await tick();
        h.runs.request('a');
        h.runs.request('b');
        await tick();
        assert.deepEqual(h.started, ['a', 'b'], 'the second run of a waits, b does not');
        h.finish[0]('old');
        await tick();
        assert.deepEqual(h.started, ['a', 'b', 'a']);
        h.finish[2]('new');
        await tick();
        assert.deepEqual(h.done.filter(([k]) => k === 'a'), [['a', 'old'], ['a', 'new']]);
    });

    it('drops the result of a cancelled run, and a pending one never starts', async () => {
        const h = harness();
        h.runs.request('a');
        await tick();
        h.runs.cancel('a');
        h.finish[0]('closed');
        h.runs.request('b');
        h.runs.cancel('b');
        await tick();
        assert.deepEqual(h.started, ['a']);
        assert.deepEqual(h.done, []);
    });

    it('does not overlap a reopened key with the run it cancelled', async () => {
        const h = harness();
        h.runs.request('a');
        await tick();
        h.runs.cancel('a');
        h.runs.request('a');
        await tick();
        assert.deepEqual(h.started, ['a']);
        h.finish[0]('stale');
        await tick();
        assert.deepEqual(h.started, ['a', 'a']);
        h.finish[1]('fresh');
        await tick();
        assert.deepEqual(h.done, [['a', 'fresh']]);
    });

    it('reports a run that throws, and runs again afterwards', async () => {
        const h = harness();
        h.runs.request('a');
        await tick();
        h.fail[0](new Error('boom'));
        await tick();
        h.runs.request('a');
        await tick();
        assert.deepEqual(h.failed, [['a', 'boom']]);
        assert.deepEqual(h.started, ['a', 'a']);
    });

    it('cancels everything', async () => {
        const h = harness();
        h.runs.request('a');
        h.runs.request('b');
        h.runs.cancelAll();
        await tick();
        assert.deepEqual(h.started, []);
        h.runs.request('a');
        await tick();
        assert.deepEqual(h.started, ['a'], 'and can be asked again');
    });
});
