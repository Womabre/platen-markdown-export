import { describe, it, before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { main } from '../index';
import { parseArgs } from '../cli';
import { prepareReleaseTag, commitAndTag } from '../release-tag';
import type { GitExec } from '../git';
import { ExitError } from '../errors';

/**
 * `--release --tag` against real, throwaway git repositories: what is promised
 * is what git holds afterwards, so git is what the assertions ask.
 *
 * HOME points at an empty folder, so the developer's own git configuration
 * (signing, hooks, a default identity) plays no part.
 */

let home: string;
let dir: string;
const saved: Record<string, string | undefined> = {};
const HOME_VARS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME'];

before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-rel-home-'));
    for (const v of HOME_VARS) { saved[v] = process.env[v]; process.env[v] = home; }
});
after(() => {
    for (const v of HOME_VARS) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; }
    fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pme-rel-'))); });
afterEach(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
const gitStatus = (...args: string[]): number | null => spawnSync('git', args, { cwd: dir }).status;
const at = (rel: string): string => path.join(dir, rel);
const read = (rel: string): string => fs.readFileSync(at(rel), 'utf8');
function put(rel: string, content: string): string {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), content);
    return at(rel);
}

function initRepo(identity = true): void {
    git('init', '-q', '-b', 'main');
    if (identity) { git('config', 'user.name', 'Tester'); git('config', 'user.email', 't@example.com'); }
}
/** Commits everything in the folder. */
function commitAll(message = 'base'): void { git('add', '-A'); git('commit', '-q', '-m', message); }

const TODAY = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();

interface DocOptions { revision?: string; status?: string; mode?: string; date?: string; body?: string; row?: string }
function doc(o: DocOptions = {}): string {
    const { revision = '3', status = 'Released', mode = 'html', date = '2020-01-01', body = 'Body text.', row = revision } = o;
    return `---\nTitle: Spec\n${mode ? `Mode: ${mode}\n` : ''}Document Info:\n  Revision: ${revision}\n  Status: ${status}\n` +
           `Revisions:\n  - Revision: ${row}\n    Date: "${date}"\n    Author: A\n    Remarks: first\n---\n\n# Spec\n\n${body}\n`;
}

/** Runs the CLI in-process and returns the exit code it would have had, with its message. */
async function run(...argv: string[]): Promise<{ code: number; message: string }> {
    const { log, error } = console;
    console.log = console.error = () => { /* the outcome is asserted, not the log */ };
    try { await main({ argv: ['--quiet', ...argv] }); return { code: 0, message: '' }; }
    catch (err) {
        if (err instanceof ExitError) return { code: err.exitCode, message: err.message };
        throw err;
    } finally { console.log = log; console.error = error; }
}
const release = (file: string, ...more: string[]) => run('--release', '--tag', ...more, file);

const headCount = (): string => git('rev-list', '--count', 'HEAD').trim();
const pathsIn = (rev: string): string[] =>
    git('-c', 'core.quotePath=false', 'diff-tree', '-r', '--root', '--no-commit-id', '--name-only', rev).trim().split('\n').filter(Boolean);

describe('--release --tag: what git holds afterwards', () => {
    it('commits the document alone, as the released revision, under an annotated tag', async () => {
        initRepo();
        const file = put('docs/spec.md', doc()); put('other.txt', 'x\n'); commitAll();
        const r = await release(file);
        assert.equal(r.code, 0, r.message);

        assert.equal(git('cat-file', '-t', 'refs/tags/spec-Rev3').trim(), 'tag', 'annotated, not lightweight');
        assert.equal(headCount(), '2');
        assert.equal(git('rev-parse', 'spec-Rev3^{commit}'), git('rev-parse', 'HEAD'));
        assert.deepEqual(pathsIn('spec-Rev3^{commit}'), ['docs/spec.md']);

        const tagged = git('show', 'spec-Rev3:docs/spec.md');
        assert.match(tagged, /^  Revision: 3$/m);
        assert.match(tagged, /Status: Released/);
        assert.ok(tagged.includes(`Date: "${TODAY}"`), 'the date the export printed');
        assert.doesNotMatch(tagged, /Revision: 4/);

        assert.ok(fs.existsSync(at('docs/spec_Rev3.html')));
        assert.match(read('docs/spec.md'), /^  Revision: 4$/m, 'the source then moves on');
        assert.match(read('docs/spec.md'), /Status: Work In Progress/);
        assert.equal(git('diff', '--name-only').trim(), 'docs/spec.md', 'and that change is left uncommitted');
        assert.equal(git('diff', '--cached', '--name-only').trim(), '');
    });

    it('leaves a tag --diff can name', async () => {
        initRepo();
        const file = put('spec.md', doc()); commitAll();
        assert.equal((await release(file)).code, 0);
        fs.writeFileSync(file, read('spec.md').replace('Body text.', 'Body wording.'));
        const r = await run('--diff', 'spec-Rev3', file);
        assert.equal(r.code, 0, r.message);
        const redline = read('spec_Rev4_redline.html');
        assert.match(redline, /spec-Rev3/);
        assert.match(redline, /wording/);
    });

    it('commits a document git did not know yet, also as the first commit of a repository', async () => {
        initRepo();
        const file = put('spec.md', doc()); put('loose.txt', 'untracked\n');
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.equal(headCount(), '1');
        assert.deepEqual(pathsIn('spec-Rev3^{commit}'), ['spec.md']);
        assert.match(git('status', '--porcelain'), /\?\? loose\.txt/);
    });

    it('tags the current commit when it already holds the released revision', async () => {
        initRepo();
        const file = put('spec.md', doc({ date: TODAY })); commitAll();
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.equal(headCount(), '1', 'no empty commit');
        assert.match(git('show', 'spec-Rev3:spec.md'), /^  Revision: 3$/m);
        assert.match(read('spec.md'), /^  Revision: 4$/m);
    });

    it('puts the release note in the commit and the tag, whatever it starts with', async () => {
        initRepo();
        const file = put('spec.md', doc()); commitAll();
        const r = await release(file, '--release-note', '#12: --amend the wording');
        assert.equal(r.code, 0, r.message);
        assert.match(git('log', '-1', '--format=%B'), /#12: --amend the wording/);
        assert.match(git('tag', '-l', '-n9', 'spec-Rev3'), /#12: --amend the wording/);
        assert.match(read('spec.md'), /Remarks: .*#12: --amend the wording/);
    });

    it('works on a detached HEAD', async () => {
        initRepo();
        const file = put('spec.md', doc()); commitAll(); git('checkout', '-q', '--detach');
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.equal(git('rev-parse', 'spec-Rev3^{commit}'), git('rev-parse', 'HEAD'));
        assert.equal(git('rev-list', '--count', 'main').trim(), '1');
    });

    it('commits a file with CRLF line ends under core.autocrlf', async () => {
        initRepo();
        const file = put('spec.md', doc().replace(/\n/g, '\r\n')); commitAll();   // CRLF in the repository
        git('config', 'core.autocrlf', 'true');
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.deepEqual(pathsIn('spec-Rev3^{commit}'), ['spec.md']);
    });
});

describe('--release --tag: a document name with spaces', () => {
    const tagFor = (name: string): string =>
        prepareReleaseTag({ file: put(`${name}.md`, doc()), revision: '3', releasing: '3' }).tag;

    it('writes each run of whitespace as one hyphen, in the tag only', async () => {
        initRepo();
        const file = put('docs/Functional design.md', doc({ revision: '2' })); put('other.txt', 'x\n'); commitAll();
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.equal(git('tag', '-l').trim(), 'Functional-design-Rev2');
        assert.deepEqual(pathsIn('Functional-design-Rev2^{commit}'), ['docs/Functional design.md']);
        assert.match(git('show', 'Functional-design-Rev2:docs/Functional design.md'), /^  Revision: 2$/m);
        const diff = await run('--diff', 'Functional-design-Rev2', file);
        assert.equal(diff.code, 0, diff.message);
        assert.ok(fs.existsSync(at('docs/Functional design_Rev3_redline.html')));
    });

    it('collapses runs, and takes a no-break space for a space', () => {
        initRepo();
        assert.equal(tagFor('a   b  c'), 'a-b-c-Rev3');
        assert.equal(tagFor('a\u00a0b'), 'a-b-Rev3');
        assert.equal(tagFor('a - b'), 'a---b-Rev3');
    });

    it('refuses the second of two names that differ only in whitespace, naming the tag', async () => {
        initRepo();
        const first = put('Functional design.md', doc()); const second = put('Functional  design.md', doc()); commitAll();
        assert.equal((await release(first)).code, 0);
        const source = fs.readFileSync(second, 'utf8');
        const r = await release(second);
        assert.equal(r.code, 2);
        assert.match(r.message, /Functional-design-Rev3 already exists/);
        assert.match(r.message, /another document/);
        assert.equal(fs.readFileSync(second, 'utf8'), source);
        assert.ok(!fs.existsSync(at('Functional  design_Rev3.html')));
    });

    it('--dry-run names the tag as it will be', async () => {
        initRepo(); const file = put('Functional design.md', doc()); commitAll();
        const lines: string[] = [];
        const { log } = console;
        console.log = (line: string) => { lines.push(line); };
        try { await main({ argv: ['--release', '--tag', '--dry-run', file] }); } finally { console.log = log; }
        assert.match(lines.join('\n'), /Would tag.*Functional-design-Rev3/);
        assert.equal(git('tag', '-l'), '');
    });
});

describe('--release --tag: nothing else is touched', () => {
    it('keeps other staged changes staged and uncommitted, and unstaged ones as they were', async () => {
        initRepo();
        const file = put('spec.md', doc());
        put('staged.txt', '1\n'); put('dirty.txt', '1\n'); commitAll();
        put('staged.txt', '2\n'); put('new.txt', 'n\n'); git('add', 'staged.txt', 'new.txt');
        put('dirty.txt', '2\n');
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.deepEqual(pathsIn('HEAD'), ['spec.md']);
        assert.deepEqual(git('diff', '--cached', '--name-only').trim().split('\n'), ['new.txt', 'staged.txt']);
        assert.deepEqual(git('diff', '--name-only').trim().split('\n'), ['dirty.txt', 'spec.md']);
    });

    it('commits the exported text when an older version of the document was staged', async () => {
        initRepo();
        const file = put('spec.md', doc()); commitAll();
        put('spec.md', doc({ body: 'Half done.' })); git('add', 'spec.md');
        put('spec.md', doc({ body: 'Finished.' }));
        const r = await release(file);
        assert.equal(r.code, 0, r.message);
        assert.match(git('show', 'spec-Rev3:spec.md'), /Finished\./);
        assert.equal(git('diff', '--cached', '--name-only').trim(), '');
    });

    it('pushes nothing and leaves the git configuration alone', async () => {
        initRepo();
        const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-rel-remote-'));
        try {
            execFileSync('git', ['init', '-q', '--bare', remote]);
            const file = put('spec.md', doc()); commitAll();
            git('remote', 'add', 'origin', remote);
            git('config', 'push.followTags', 'true');
            const config = read('.git/config');
            assert.equal((await release(file)).code, 0);
            assert.equal(execFileSync('git', ['for-each-ref'], { cwd: remote, encoding: 'utf8' }), '');
            assert.equal(read('.git/config'), config);
            assert.equal(git('tag', '-l').trim(), 'spec-Rev3');
        } finally { fs.rmSync(remote, { recursive: true, force: true }); }
    });
});

describe('--release --tag: refused before anything is exported', () => {
    /** Runs a release that must be refused with exit 2, having exported, written and committed nothing. */
    async function refused(rel: string, message: RegExp, ...more: string[]): Promise<void> {
        const source = read(rel);
        const refs = gitStatus('rev-parse', '--git-dir') === 0 ? git('for-each-ref') : '';
        const r = await release(at(rel), ...more);
        assert.equal(r.code, 2, r.message || 'exit 0');
        assert.match(r.message, message);
        assert.equal(read(rel), source, 'the source is untouched');
        const written = fs.readdirSync(path.dirname(at(rel))).filter(f => f.endsWith('.html'));
        assert.deepEqual(written, [], 'nothing was exported');
        if (refs) assert.equal(git('for-each-ref'), refs, 'no commit and no tag');
    }

    it('a folder that is no git work tree', async () => {
        put('spec.md', doc());
        await refused('spec.md', /not.*git work tree/i);
    });

    it('a folder inside .git', async () => {
        initRepo();
        put('.git/x/spec.md', doc());
        await refused('.git/x/spec.md', /not.*git work tree/i);
    });

    it('a tag that exists', async () => {
        initRepo(); put('spec.md', doc()); commitAll(); git('tag', 'spec-Rev3');
        await refused('spec.md', /spec-Rev3.*exists/);
    });

    it('a merge in progress', async () => {
        initRepo(); put('spec.md', doc()); put('f.txt', 'base\n'); commitAll();
        git('checkout', '-q', '-b', 'side'); put('f.txt', 'side\n'); commitAll('side');
        git('checkout', '-q', 'main');       put('f.txt', 'main\n'); commitAll('main');
        assert.notEqual(gitStatus('merge', 'side'), 0);
        await refused('spec.md', /merge is in progress/);
    });

    it('a rebase in progress', async () => {
        initRepo(); put('spec.md', doc()); put('f.txt', 'base\n'); commitAll();
        git('checkout', '-q', '-b', 'side'); put('f.txt', 'side\n'); commitAll('side');
        git('checkout', '-q', 'main');       put('f.txt', 'main\n'); commitAll('main');
        assert.notEqual(gitStatus('rebase', 'side'), 0);
        await refused('spec.md', /rebase is in progress/);
    });

    it('a cherry-pick in progress', async () => {
        initRepo(); put('spec.md', doc()); put('f.txt', 'base\n'); commitAll();
        git('checkout', '-q', '-b', 'side'); put('f.txt', 'side\n'); commitAll('side');
        git('checkout', '-q', 'main');       put('f.txt', 'main\n'); commitAll('main');
        assert.notEqual(gitStatus('cherry-pick', 'side'), 0);
        await refused('spec.md', /cherry-pick is in progress/);
    });

    it('a document git ignores', async () => {
        initRepo(); put('.gitignore', 'spec.md\n'); commitAll(); put('spec.md', doc());
        await refused('spec.md', /ignore/);
    });

    it('no name and address to commit with', async () => {
        initRepo(); put('spec.md', doc()); commitAll();
        git('config', '--unset', 'user.name'); git('config', '--unset', 'user.email'); git('config', 'user.useConfigOnly', 'true');
        await refused('spec.md', /user\.name/);
    });

    it('a document that is not released, or has no Revisions row, or no Mode', async () => {
        initRepo();
        put('wip.md', doc({ status: 'Work In Progress' }));
        put('norows.md', '---\nMode: html\nStatus: Released\nRevision: 3\n---\n\n# T\n');
        put('nomode.md', doc({ mode: '' }));
        commitAll();
        await refused('wip.md', /nothing to release/i);
        await refused('norows.md', /nothing to release/i);
        await refused('nomode.md', /Mode/);
    });

    it('a document that states two different revisions about itself', async () => {
        initRepo(); put('spec.md', doc({ revision: '5', row: '4' })); commitAll();
        await refused('spec.md', /5.*4/);
    });

    it('a document that is a symbolic link', { skip: process.platform === 'win32' }, async () => {
        initRepo(); put('real.txt', doc()); fs.symlinkSync('real.txt', at('spec.md')); commitAll();
        await refused('spec.md', /symbolic link/);
    });

    for (const name of ['-x', '--output=y', ' x', 'two words?', 'a..b', 'a~1', 'a^b', 'a[1]', 'a*', 'a@{b', '.hidden', 'a\\b'])
        it(`a name that makes no valid tag: ${name}.md`, { skip: process.platform === 'win32' }, async () => {
            initRepo(); fs.writeFileSync(at(`${name}.md`), doc()); commitAll();
            await refused(`${name}.md`, /git tag/);
        });

    for (const revision of ['"1 b"', '"1/2"', '"1:2"', '"1..2"'])
        it(`a revision that makes no valid tag: ${revision}`, async () => {
            initRepo(); put('spec.md', doc({ revision })); commitAll();
            await refused('spec.md', /git tag|output directory/);
        });

    it('--tag on its own, with --no-bump, or where nothing is released', () => {
        const usage = (...argv: string[]): string => {
            try { parseArgs([...argv, 'doc.md']); } catch (err) {
                assert.ok(err instanceof ExitError); assert.equal(err.exitCode, 2); return err.message;
            }
            assert.fail(`accepted ${argv.join(' ')}`);
        };
        assert.match(usage('--tag'), /--release/);
        assert.match(usage('--release', '--tag', '--no-bump'), /--no-bump/);
        assert.match(usage('--release', '--tag', '--watch'), /--watch/);
        assert.match(usage('--release', '--tag', '--inspect'), /--inspect/);
        assert.match(usage('--release', '--tag', 'other.md'), /--tag/);
        assert.match(usage('--tag=v1', '--release'), /takes no value/);
        assert.equal(parseArgs(['--release', '--tag', 'doc.md']).tag, true);
        assert.equal(parseArgs(['doc.md']).tag, false);
    });

    it('--dry-run makes the same checks and changes nothing', async () => {
        initRepo(); put('spec.md', doc()); commitAll();
        assert.equal((await release(at('spec.md'), '--dry-run')).code, 0);
        assert.equal(headCount(), '1');
        assert.equal(git('tag', '-l'), '');
        git('tag', 'spec-Rev3');
        await refused('spec.md', /exists/, '--dry-run');
    });
});

describe('--release --tag: when something goes wrong after the export', () => {
    function hook(name: string, script: string): void {
        fs.writeFileSync(at(`.git/hooks/${name}`), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }

    it('respects a pre-commit hook that refuses: no commit, no tag, no release', async () => {
        initRepo(); const file = put('spec.md', doc()); commitAll();
        hook('pre-commit', 'echo "policy says no" >&2; exit 1');
        const r = await release(file);
        assert.equal(r.code, 1);
        assert.match(r.message, /policy says no/);
        assert.equal(headCount(), '1'); assert.equal(git('tag', '-l'), '');
        assert.match(read('spec.md'), /^  Revision: 3$/m);
        assert.match(read('spec.md'), /Status: Released/);
    });

    it('takes back a commit a hook added another file to', async () => {
        initRepo(); const file = put('spec.md', doc()); put('other.txt', '1\n'); commitAll();
        put('other.txt', '2\n');
        hook('pre-commit', 'git add other.txt');
        const before = git('rev-parse', 'HEAD');
        const r = await release(file);
        assert.equal(r.code, 1);
        assert.match(r.message, /other\.txt/);
        assert.equal(git('rev-parse', 'HEAD'), before);
        assert.equal(git('tag', '-l'), '');
        assert.equal(read('other.txt'), '2\n');
    });

    it('forgets a new document again when its commit is refused', async () => {
        initRepo(); put('a.txt', 'a\n'); commitAll();
        const file = put('spec.md', doc());
        hook('pre-commit', 'exit 1');
        assert.equal((await release(file)).code, 1);
        assert.match(git('status', '--porcelain'), /\?\? spec\.md/);
    });

    it('keeps the commit when only the tag fails, and tags it on the next run', async () => {
        initRepo(); const file = put('spec.md', doc()); commitAll();
        git('config', 'tag.gpgSign', 'true'); git('config', 'gpg.program', at('no-such-gpg'));
        const r = await release(file);
        assert.equal(r.code, 1);
        assert.match(r.message, /again to tag it/);
        assert.equal(headCount(), '2'); assert.equal(git('tag', '-l'), '');
        assert.match(read('spec.md'), /^  Revision: 3$/m);
        git('config', 'tag.gpgSign', 'false');
        assert.equal((await release(file)).code, 0);
        assert.equal(headCount(), '2', 'no second commit');
        assert.equal(git('rev-parse', 'spec-Rev3^{commit}'), git('rev-parse', 'HEAD'));
    });

    it('does not tag or cut a release --strict refuses', async () => {
        initRepo(); const file = put('spec.md', doc({ body: '![x](gone.png)' })); commitAll();
        const r = await release(file, '--strict');
        assert.equal(r.code, 6, r.message);
        assert.equal(git('tag', '-l'), ''); assert.equal(headCount(), '1');
        assert.match(read('spec.md'), /^  Revision: 3$/m);
    });

    it('does not commit a document that changed since it was exported', () => {
        initRepo(); const file = put('spec.md', doc()); commitAll();
        const p = prepareReleaseTag({ file, revision: '3', releasing: '3' });
        assert.throws(() => commitAndTag(p, `${doc()}more\n`, null),
                      (e: unknown) => e instanceof ExitError && e.exitCode === 1 && /changed/.test(e.message));
        assert.equal(git('tag', '-l'), '');
    });
});

describe('--release --tag: how git is called', () => {
    interface Call { file: string; args: readonly string[]; env: NodeJS.ProcessEnv; shell: unknown }

    function recorded(env: NodeJS.ProcessEnv, file: string): Call[] {
        const calls: Call[] = [];
        const exec: GitExec = (cmd, args, options) => {
            calls.push({ file: cmd, args, env: options.env ?? {}, shell: (options as { shell?: unknown }).shell });
            return execFileSync(cmd, [...args], options);
        };
        const deps = { execFileSync: exec, env };
        const p = prepareReleaseTag({ file, revision: '3', releasing: '3' }, deps);
        commitAndTag(p, fs.readFileSync(file, 'utf8'), 'a note', deps);
        return calls;
    }

    it('with argument arrays, literal paths and an environment without repository redirects', () => {
        initRepo(); put('seed.txt', 's\n'); commitAll();
        const file = put('spec.md', doc());
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-rel-else-'));
        try {
            execFileSync('git', ['init', '-q', elsewhere]);
            const calls = recorded({ ...process.env,
                GIT_DIR: path.join(elsewhere, '.git'), GIT_WORK_TREE: elsewhere,
                GIT_INDEX_FILE: path.join(elsewhere, 'idx'), GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/nowhere' }, file);
            assert.ok(calls.length > 5);
            for (const c of calls) {
                assert.equal(c.file, 'git');
                assert.ok(Array.isArray(c.args) && !c.shell);
                assert.deepEqual(Object.keys(c.env).filter(k => /^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG)/.test(k)), []);
                assert.equal(c.env.GIT_TERMINAL_PROMPT, '0');
                assert.ok(!c.args.some(a => /^(push|config|remote|fetch)$/.test(a)), c.args.join(' '));
            }
            const commit = calls.find(c => c.args.includes('commit'));
            assert.ok(commit);
            assert.equal(commit.args[0], '--literal-pathspecs');
            assert.deepEqual(commit.args.slice(-2), ['--', './spec.md']);
            assert.equal(git('cat-file', '-t', 'spec-Rev3').trim(), 'tag', 'the document\'s own repository got the tag');
        } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
    });

    it('keeps the author and committer a CI run names in its environment', () => {
        initRepo(); const file = put('spec.md', doc());
        recorded({ ...process.env, GIT_AUTHOR_NAME: 'Release Bot', GIT_AUTHOR_EMAIL: 'bot@example.com' }, file);
        assert.equal(git('log', '-1', '--format=%an <%ae>').trim(), 'Release Bot <bot@example.com>');
    });

    it('never with a name that reads as an option', () => {
        initRepo();
        const file = put('-x.md', doc());
        const calls: string[] = [];
        const exec: GitExec = (_c, args) => { calls.push(args.join(' ')); return ''; };
        assert.throws(() => prepareReleaseTag({ file, revision: '3', releasing: '3' }, { execFileSync: exec }),
                      (e: unknown) => e instanceof ExitError && e.exitCode === 2);
        assert.deepEqual(calls, []);
    });

    it('does not take a git that failed to answer for one that said no', () => {
        initRepo(); const file = put('spec.md', doc()); commitAll();
        const exec: GitExec = (cmd, args, options) => {
            if (args.includes('show-ref')) throw Object.assign(new Error('Command failed'), { status: 128, stderr: 'fatal: broken' });
            return execFileSync(cmd, [...args], options);
        };
        assert.throws(() => prepareReleaseTag({ file, revision: '3', releasing: '3' }, { execFileSync: exec }),
                      (e: unknown) => e instanceof ExitError && /fatal: broken/.test(e.message));
    });

    it('says so when git is not installed', () => {
        const file = put('spec.md', doc());
        const exec: GitExec = () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); };
        assert.throws(() => prepareReleaseTag({ file, revision: '3', releasing: '3' }, { execFileSync: exec }),
                      (e: unknown) => e instanceof ExitError && e.exitCode === 3 && /git was not found/.test(e.message));
    });
});
