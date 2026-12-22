import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { readOldRevision, type OldRevisionDeps, type GitExec } from '../redline-source';
import { ExitError } from '../errors';

interface Call { file: string; args: readonly string[]; cwd: string; shell: unknown }

/** A fake git that records every call and answers from `answer`. */
function fakeGit(answer: (args: readonly string[]) => string): { exec: GitExec; calls: Call[] } {
    const calls: Call[] = [];
    const exec: GitExec = (file, args, options) => {
        calls.push({ file, args, cwd: options.cwd, shell: (options as { shell?: unknown }).shell });
        return answer(args);
    };
    return { exec, calls };
}

/** An error shaped like the one execFileSync throws for a non-zero exit. */
function gitFailure(stderr: string): Error {
    return Object.assign(new Error('Command failed'), { status: 128, stderr });
}

function exitCodeOf(fn: () => unknown): number {
    try { fn(); } catch (err) {
        assert.ok(err instanceof ExitError, `expected ExitError, got ${String(err)}`);
        return err.exitCode;
    }
    assert.fail('expected a throw');
}

const SHA = '0123456789abcdef0123456789abcdef01234567';
const DOC = path.join(os.tmpdir(), 'nowhere', 'docs', 'spec.md');
const noFiles: OldRevisionDeps = { isFile: () => false, readFile: () => { throw new Error('no read expected'); } };

function happyGit(): { exec: GitExec; calls: Call[] } {
    return fakeGit(args => {
        if (args[0] === 'rev-parse' && args.includes('--is-inside-work-tree')) return 'true\n';
        if (args[0] === 'rev-parse') return `${SHA}\n`;
        if (args[0] === 'show') return 'old text\n';
        throw new Error(`unexpected git ${args.join(' ')}`);
    });
}

describe('readOldRevision: refused specs', () => {
    for (const spec of ['-x', '--output=/tmp/x', 'a:b', 'HEAD:spec.md', '', 'a\0b', 'a\nb', 'a\rb']) {
        it(`refuses ${JSON.stringify(spec)} with exit 2 before git is called`, () => {
            const git = happyGit();
            assert.equal(exitCodeOf(() => readOldRevision(spec, DOC, { ...noFiles, execFileSync: git.exec })), 2);
            assert.equal(git.calls.length, 0);
        });
    }
});

describe('readOldRevision: git ref', () => {
    it('calls git with argument arrays, the ref as one argument, from the document directory', () => {
        const git = happyGit();
        const result = readOldRevision('v1.2 beta', DOC, { ...noFiles, execFileSync: git.exec });
        assert.deepEqual(result, { text: 'old text\n', label: 'v1.2 beta' });
        assert.ok(git.calls.length >= 2);
        for (const call of git.calls) {
            assert.equal(call.file, 'git');
            assert.ok(Array.isArray(call.args));
            assert.ok(!call.shell, 'never through a shell');
            assert.equal(call.cwd, path.dirname(DOC));
        }
        const refCall = git.calls.find(c => c.args.some(a => a.startsWith('v1.2 beta')));
        assert.ok(refCall, 'the ref reached git');
        assert.equal(refCall.args.filter(a => a.includes('v1.2 beta')).length, 1, 'as exactly one argument');
        const show = git.calls.find(c => c.args[0] === 'show');
        assert.ok(show);
        assert.ok(show.args.includes(`${SHA}:./spec.md`), `path relative to the document directory: ${show.args.join(' ')}`);
        assert.ok(!show.args.some(a => a.includes('v1.2 beta')), 'the path reaches git next to the verified commit, never the raw ref');
    });

    it('an existing file wins over a ref of the same name', () => {
        const git = happyGit();
        const seen: string[] = [];
        const result = readOldRevision('HEAD', DOC, {
            cwd: '/work',
            isFile: p => { seen.push(p); return p === path.resolve('/work', 'HEAD'); },
            readFile: p => `file at ${p}`,
            execFileSync: git.exec,
        });
        assert.deepEqual(result, { text: `file at ${path.resolve('/work', 'HEAD')}`, label: 'HEAD' });
        assert.equal(git.calls.length, 0);
    });

    it('a file path is resolved against the working directory and labelled with its base name', () => {
        const result = readOldRevision('old/spec-rev2.md', DOC, {
            cwd: '/work', isFile: () => true, readFile: () => 'x',
        });
        assert.equal(result.label, 'spec-rev2.md');
    });
});

describe('readOldRevision: failures map to exit 3', () => {
    it('no git on PATH', () => {
        const exec: GitExec = () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); };
        let message = '';
        try { readOldRevision('HEAD', DOC, { ...noFiles, execFileSync: exec }); } catch (err) { message = (err as Error).message; assert.equal((err as ExitError).exitCode, 3); }
        assert.match(message, /git/i);
        assert.match(message, /not found|not installed/i);
    });

    const cases: Array<[string, (args: readonly string[]) => string, RegExp]> = [
        ['not a repository', () => { throw gitFailure('fatal: not a git repository (or any of the parent directories): .git'); }, /not .*git repository/i],
        ['unknown ref', args => {
            if (args.includes('--is-inside-work-tree')) return 'true\n';
            throw gitFailure('fatal: Needed a single revision');
        }, /unknown|no such|not found/i],
        ['document absent at that ref', args => {
            if (args.includes('--is-inside-work-tree')) return 'true\n';
            if (args[0] === 'rev-parse') return `${SHA}\n`;
            throw gitFailure("fatal: path 'docs/spec.md' exists on disk, but not in 'v0.1'");
        }, /spec\.md.*(not|absent|exist)/i],
    ];
    for (const [name, answer, message] of cases) {
        it(name, () => {
            const git = fakeGit(answer);
            try {
                readOldRevision('v0.1', DOC, { ...noFiles, execFileSync: git.exec });
                assert.fail('expected a throw');
            } catch (err) {
                assert.ok(err instanceof ExitError, String(err));
                assert.equal(err.exitCode, 3);
                assert.match(err.message, message);
            }
        });
    }

    it('the three messages differ, so the reader knows which one it was', () => {
        const messages = cases.map(([, answer]) => {
            try { readOldRevision('v0.1', DOC, { ...noFiles, execFileSync: fakeGit(answer).exec }); } catch (err) { return (err as Error).message; }
            return '';
        });
        assert.equal(new Set(messages).size, 3);
    });

    // What execFileSync throws when its timeout kills git, and when git prints more than maxBuffer.
    const killed: Array<[string, string, RegExp]> = [
        ['a git call that times out', 'ETIMEDOUT', /did not answer|timed out/i],
        ['git output larger than the buffer', 'ENOBUFS', /too large|more than/i],
    ];
    for (const [name, code, message] of killed) {
        for (const step of ['is-inside-work-tree', 'verify', 'show']) {
            it(`${name} during ${step} has its own message`, () => {
                const git = fakeGit(args => {
                    if (args.includes(`--${step}`) || args[0] === step) throw Object.assign(new Error(`spawnSync git ${code}`), { code });
                    if (args.includes('--is-inside-work-tree')) return 'true\n';
                    if (args[0] === 'rev-parse') return `${SHA}\n`;
                    return 'old\n';
                });
                try {
                    readOldRevision('v0.1', DOC, { ...noFiles, execFileSync: git.exec });
                    assert.fail('expected a throw');
                } catch (err) {
                    assert.ok(err instanceof ExitError, String(err));
                    assert.equal(err.exitCode, 3);
                    assert.match(err.message, message);
                    assert.doesNotMatch(err.message, /unknown git ref|not inside a git repository|does not exist at/);
                }
            });
        }
    }
});

describe('readOldRevision: the environment git runs with', () => {
    function envSeen(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv[] {
        const seen: NodeJS.ProcessEnv[] = [];
        const exec: GitExec = (_file, args, options) => {
            seen.push(options.env ?? {});
            if (args.includes('--is-inside-work-tree')) return 'true\n';
            if (args[0] === 'rev-parse') return `${SHA}\n`;
            return 'old\n';
        };
        readOldRevision('v1', DOC, { ...noFiles, execFileSync: exec, env });
        return seen;
    }

    it('drops every variable that points git at another repository, and never prompts', () => {
        const redirecting = {
            GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere', GIT_INDEX_FILE: '/elsewhere/index',
            GIT_OBJECT_DIRECTORY: '/elsewhere/objects', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/elsewhere/alt',
            GIT_NAMESPACE: 'ns', GIT_COMMON_DIR: '/elsewhere/.git', GIT_CONFIG_PARAMETERS: "'core.worktree'='/elsewhere'",
            GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/elsewhere',
        };
        const seen = envSeen({ PATH: '/usr/bin', HOME: '/home/x', GIT_CEILING_DIRECTORIES: '/tmp', ...redirecting });
        assert.ok(seen.length >= 3);
        for (const env of seen) {
            for (const name of Object.keys(redirecting)) assert.equal(env[name], undefined, name);
            assert.equal(env.GIT_TERMINAL_PROMPT, '0');
            assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
            assert.equal(env.PATH, '/usr/bin', 'the rest of the environment is kept');
            assert.equal(env.GIT_CEILING_DIRECTORIES, '/tmp', 'a variable that only limits discovery is kept');
        }
    });
});

describe('readOldRevision: real git', () => {
    let repo: string;
    let hasGit = true;

    before(() => {
        try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; return; }
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-git-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
        git('init', '-q');
        fs.mkdirSync(path.join(repo, 'docs'));
        fs.writeFileSync(path.join(repo, 'docs', 'spec.md'), 'Revision one.\n');
        git('add', '.');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
        git('tag', 'rev-1');
        fs.writeFileSync(path.join(repo, 'docs', 'spec.md'), 'Revision two.\n');
    });

    after(() => { if (repo) fs.rmSync(repo, { recursive: true, force: true }); });

    it('reads the document as it was at a tag, from a subdirectory of the repository', (t) => {
        if (!hasGit) { t.skip('git not installed'); return; }
        const doc = path.join(repo, 'docs', 'spec.md');
        assert.deepEqual(readOldRevision('rev-1', doc, { cwd: repo }), { text: 'Revision one.\n', label: 'rev-1' });
    });

    it('an unknown ref and a missing document exit 3', (t) => {
        if (!hasGit) { t.skip('git not installed'); return; }
        assert.equal(exitCodeOf(() => readOldRevision('no-such-tag', path.join(repo, 'docs', 'spec.md'), { cwd: repo })), 3);
        fs.writeFileSync(path.join(repo, 'docs', 'later.md'), 'New.\n');
        assert.equal(exitCodeOf(() => readOldRevision('rev-1', path.join(repo, 'docs', 'later.md'), { cwd: repo })), 3);
    });

    it('reads the document\'s own repository even when GIT_DIR points at another one', (t) => {
        if (!hasGit) { t.skip('git not installed'); return; }
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-other-'));
        try {
            const git = (...args: string[]) => execFileSync('git', args, { cwd: other, stdio: 'ignore' });
            git('init', '-q');
            fs.mkdirSync(path.join(other, 'docs'));
            fs.writeFileSync(path.join(other, 'docs', 'spec.md'), 'The OTHER repository.\n');
            git('add', '.');
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'other');
            git('tag', 'rev-1');
            const doc = path.join(repo, 'docs', 'spec.md');
            const result = readOldRevision('rev-1', doc, {
                cwd: repo,
                env: { ...process.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other },
            });
            assert.equal(result.text, 'Revision one.\n');
        } finally {
            fs.rmSync(other, { recursive: true, force: true });
        }
    });

    it('a directory that is not a repository exits 3', (t) => {
        if (!hasGit) { t.skip('git not installed'); return; }
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-redline-nogit-'));
        try {
            assert.equal(exitCodeOf(() => readOldRevision('HEAD', path.join(outside, 'doc.md'), {
                cwd: outside,
                // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp dir.
                env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(outside) },
            })), 3);
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});
