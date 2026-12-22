import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { isReviewOverdue, reviewDateWarnings, reviewLintFindings } from '../review-date';
import { extractFrontmatter } from '../frontmatter';
import { parseLintSkip, type LintRule } from '../lint';
import { main, describeDocument } from '../index';
import { ExitError } from '../errors';
import { resetWarnings, warningCount, setQuiet } from '../logger';

// Every test that depends on today hands the code a clock, so none of them
// changes its answer with the day it runs on.
const NOW = new Date(2030, 5, 15, 0, 30);   // 15 June 2030, just after local midnight

let dir: string;
before(() => { setQuiet(true); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-review-date-')); });
after(()  => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });

const write = (name: string, frontmatter: string, mode = 'html'): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `---\nTitle: T\nMode: ${mode}\n${frontmatter}\n---\n\n## One\n\nText.\n`);
    return file;
};

const read = (frontmatter: string): { date: string | null; warnings: number } => {
    resetWarnings();
    const fm = extractFrontmatter(path.join(dir, 'x.md'), `---\n${frontmatter}\n---\n`);
    return { date: fm.reviewDate, warnings: warningCount() };
};

const exits6 = (e: unknown): boolean => e instanceof ExitError && e.exitCode === 6;

/** Runs `fn` and returns what it printed to stdout and stderr. */
async function captured(fn: () => Promise<unknown>): Promise<string> {
    const { log, error } = console;
    const lines: string[] = [];
    console.log = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try { await fn(); } finally { console.log = log; console.error = error; }
    return lines.join('\n');
}

describe('Review Date in the frontmatter', () => {
    it('reads an unquoted and a quoted ISO date, whatever the key casing', () => {
        assert.deepEqual(read('Review Date: 2031-01-31'), { date: '2031-01-31', warnings: 0 });
        assert.deepEqual(read('review date: "2031-01-31"'), { date: '2031-01-31', warnings: 0 });
    });

    it('keeps the day as written when the value carries a time and an offset', () => {
        assert.deepEqual(read('Review Date: 2031-01-31T00:30:00+02:00'), { date: '2031-01-31', warnings: 0 });
    });

    it('raises nothing when the key is absent or empty', () => {
        assert.deepEqual(read('Title: T'), { date: null, warnings: 0 });
        assert.deepEqual(read('Review Date:'), { date: null, warnings: 0 });
        assert.deepEqual(read('Review Date: ""'), { date: null, warnings: 0 });
    });

    for (const value of ['next spring', '31-01-2031', '2031-1-5 or so', '"2031-02-30"', '2031-02-30', '2031-13-01', '2031', 'true', '[2031-01-01]']) {
        it(`warns for a value that is not a date: ${value}`, () => {
            assert.deepEqual(read(`Review Date: ${value}`), { date: null, warnings: 1 });
        });
    }
});

describe('an overdue review', () => {
    it('is a day before today, by the local calendar', () => {
        assert.equal(isReviewOverdue('2030-06-14', NOW), true);
        assert.equal(isReviewOverdue('2030-06-15', NOW), false);
        assert.equal(isReviewOverdue('2030-06-16', NOW), false);
        assert.equal(isReviewOverdue(null, NOW), false);
    });

    it('gives one warning naming the date, and none otherwise', () => {
        const warnings = reviewDateWarnings('2030-01-01', NOW);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /^WARNING: Review Date 2030-01-01 /);
        assert.deepEqual(reviewDateWarnings('2031-01-01', NOW), []);
        assert.deepEqual(reviewDateWarnings(null, NOW), []);
    });

    it('gives a review-overdue finding that --lint-skip can leave out', () => {
        const [finding] = reviewLintFindings('2030-01-01', NOW, new Set<LintRule>());
        assert.equal(finding.rule, 'review-overdue');
        assert.match(finding.message, /2030-01-01/);
        assert.deepEqual(reviewLintFindings('2030-01-01', NOW, parseLintSkip('review-overdue')), []);
        assert.deepEqual(reviewLintFindings('2031-01-01', NOW, new Set<LintRule>()), []);
    });
});

describe('export', () => {
    it('warns for an overdue document and exits 6 under --strict, with the output written', async () => {
        const file = write('overdue.md', 'Review Date: 2030-06-14');
        await assert.rejects(() => main({ argv: ['--quiet', '--no-bump', '--strict', file], now: NOW }), exits6);
        assert.equal(warningCount(), 1);
        assert.ok(fs.existsSync(path.join(dir, 'overdue.html')));
    });

    for (const [name, frontmatter] of [['future', 'Review Date: 2031-01-01'], ['today', 'Review Date: 2030-06-15'], ['absent', 'Status: Released']]) {
        it(`raises nothing under --strict when the review date is ${name}`, async () => {
            const file = write(`${name}.md`, frontmatter);
            await main({ argv: ['--quiet', '--no-bump', '--strict', file], now: NOW });
            assert.equal(warningCount(), 0);
        });
    }

    it('exits 6 under --strict for a value that is not a date', async () => {
        const file = write('invalid.md', 'Review Date: soon');
        await assert.rejects(() => main({ argv: ['--quiet', '--no-bump', '--strict', file], now: NOW }), exits6);
    });

    it('reports it on a dry run too', async () => {
        const file = write('dry.md', 'Review Date: 2030-06-14');
        await assert.rejects(() => main({ argv: ['--quiet', '--dry-run', '--strict', file], now: NOW }), exits6);
    });
});

describe('--lint', () => {
    it('reports review-overdue once, and --strict exits 6', async () => {
        const file = write('lint.md', 'Review Date: 2030-06-14');
        const output = await captured(() =>
            assert.rejects(() => main({ argv: ['--quiet', '--lint', '--strict', file], now: NOW }), exits6));
        assert.match(output, /WARNING: lint\(review-overdue\): Review Date 2030-06-14 /);
        assert.equal(warningCount(), 1);
    });

    it('accepts review-overdue in --lint-skip', async () => {
        const file = write('lint-skip.md', 'Review Date: 2030-06-14');
        await main({ argv: ['--quiet', '--lint', '--lint-skip', 'review-overdue', '--strict', file], now: NOW });
        assert.equal(warningCount(), 0);
    });

    it('raises nothing for a future date', async () => {
        const file = write('lint-future.md', 'Review Date: 2031-01-01');
        await main({ argv: ['--quiet', '--lint', '--strict', file], now: NOW });
        assert.equal(warningCount(), 0);
    });
});

describe('--inspect', () => {
    const describeAt = (frontmatter: string): Record<string, unknown> => describeDocument(
        extractFrontmatter(path.join(dir, 'x.md'), `---\n${frontmatter}\n---\n`), null, NOW);

    it('reports reviewDate and reviewOverdue', () => {
        const overdue = describeAt('Review Date: 2030-06-14');
        assert.equal(overdue.reviewDate, '2030-06-14');
        assert.equal(overdue.reviewOverdue, true);
        const future = describeAt('Review Date: 2031-01-01');
        assert.equal(future.reviewDate, '2031-01-01');
        assert.equal(future.reviewOverdue, false);
        const absent = describeAt('Title: T');
        assert.equal(absent.reviewDate, null);
        assert.equal(absent.reviewOverdue, false);
    });

    it('judges it by the clock main() was given', async () => {
        const file = write('inspect.md', 'Review Date: 2030-06-14');
        const output = await captured(() => main({ argv: ['--inspect', file], now: NOW }));
        const json = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
        assert.equal(json.reviewOverdue, true);
    });
});
