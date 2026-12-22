/**
 * `--release --tag`: records a release in git, as one commit that holds the
 * document alone and an annotated tag `<name>-Rev<revision>` on that commit,
 * with any whitespace in the name written as a hyphen.
 *
 * Two halves, with the export between them. `prepareReleaseTag` decides, before
 * anything is rendered, whether the tag can be made, and refuses with exit 2
 * when it cannot. `commitAndTag` runs once every output has landed and before
 * the write-back moves the document on to its next revision, because that is
 * the one moment the file on disk is the released revision, word for word the
 * text the outputs were made from.
 *
 * The commit is made by `git commit --only -- <document>`, git's own form for
 * "this path and nothing else": what is staged for other files stays staged.
 * The user's hooks and signing apply to it as to any commit. A hook can put
 * more into a commit than was asked for, so the result is checked, and a commit
 * that is not the document alone is taken back.
 *
 * Nothing here pushes, and no git configuration is changed.
 */
import * as fs   from 'fs';
import * as path from 'path';
import { ExitError } from './errors';
import { execGit, gitEnv, killedGit, stderrOf, GIT_IDENTITY_VARS, GIT_MAX_BUFFER, GIT_TIMEOUT_MS, type GitExec } from './git';
import { log, logResult } from './logger';

/** Injectable seams. Both default to the real thing. */
export interface ReleaseTagDeps {
    execFileSync?: GitExec;
    env?: NodeJS.ProcessEnv;
}

/** A tag that can be made: everything `prepareReleaseTag` checked. */
export interface ReleaseTag {
    tag: string;
    /** The document's real path, spelled the way it is on disk. */
    file: string;
    /** The document's base name without `.md`. */
    name: string;
    revision: string;
}

/** A commit runs the user's own hooks, and those may run a test suite. */
const COMMIT_TIMEOUT_MS = 10 * 60_000;

// ── Calling git ───────────────────────────────────────────────────────────────

interface GitAnswer { status: number; out: string; err: string }

/** Runs git and returns what it answered, a non-zero exit included. */
type Git = (args: readonly string[], timeoutMs?: number) => GitAnswer;

/**
 * git, run from the document's folder. Every path it is given is `./<name>`
 * relative to that folder, and `--literal-pathspecs` keeps a name with `*` or
 * `[` in it from matching other files.
 */
function gitIn(cwd: string, deps: ReleaseTagDeps): Git {
    const exec = deps.execFileSync ?? execGit;
    const env  = gitEnv(deps.env ?? process.env, GIT_IDENTITY_VARS);
    return (args, timeoutMs = GIT_TIMEOUT_MS) => {
        try {
            const out = exec('git', ['--literal-pathspecs', ...args], {
                cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
                timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
            });
            return { status: 0, out, err: '' };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT')
                throw new ExitError('--tag needs git, and git was not found on PATH.', 3);
            const killed = killedGit(err, `--tag (git ${args[0]})`, timeoutMs);
            if (killed) throw new ExitError(killed, 1);
            const status = (err as { status?: unknown }).status;
            if (typeof status !== 'number') throw err;
            const out = (err as { stdout?: unknown }).stdout;
            // A hook may print its reason on either stream.
            return { status, out: typeof out === 'string' ? out : '', err: stderrOf(err) };
        }
    };
}

/**
 * A yes-or-no question: exit 0 is yes, exit 1 is no. Anything else is git
 * failing to answer, which must not pass for a no: a check that did not run
 * would read as a check that found nothing.
 */
function yes(git: Git, args: readonly string[]): boolean {
    const answer = git(args);
    if (answer.status > 1) throw new ExitError(`--tag: git ${args[0]} failed: ${said(answer)}`, 1);
    return answer.status === 0;
}

/** The output of a command that has to succeed. */
function output(git: Git, args: readonly string[]): string {
    const answer = git(args);
    if (answer.status !== 0) throw new ExitError(`--tag: git ${args[0]} failed: ${said(answer)}`, 1);
    return answer.out;
}

/** What git said, for a message: stderr, or stdout when that is where the reason went. */
const said = (a: GitAnswer): string => a.err || a.out.trim() || `exit ${a.status}`;

// ── Before the export ─────────────────────────────────────────────────────────

/** What git leaves in its folder while an operation is unfinished, and what to call it. */
const UNFINISHED: ReadonlyArray<[string, string]> = [
    ['MERGE_HEAD',       'a merge'],
    ['rebase-merge',     'a rebase'],
    ['rebase-apply',     'a rebase'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD',      'a revert'],
    ['sequencer',        'a cherry-pick or revert'],
    ['BISECT_LOG',       'a bisect'],
];

/**
 * Why `tag` cannot be handed to git at all, or null. git's own rules are git's
 * to apply (`check-ref-format`); these are the ones that come before it:
 *
 * - a leading `-` would be read as an option;
 * - a `/` is legal in a tag, but `x-Rev1/2` cannot exist beside `x-Rev1`, which
 *   git would only say after the commit;
 * - control characters never belong in a name anyone typed.
 */
function tagProblem(tag: string): string | null {
    if (tag.startsWith('-')) return 'starts with "-"';
    if (tag.includes('/')) return 'contains "/"';
    if (/[\x00-\x1f\x7f]/.test(tag)) return 'contains a control character';
    return null;
}

/**
 * Checks that the release can be committed and tagged, and names the tag.
 * Reads only.
 *
 * @param doc.revision  The revision the document states, which its outputs are named after.
 * @param doc.releasing The revision the release signs off, or null when there is nothing to release.
 * @throws ExitError(2) for everything that would stop the commit or the tag;
 *         ExitError(3) when git is not installed.
 */
export function prepareReleaseTag(
    doc: { file: string | null; revision: string | null; releasing: string | null },
    deps: ReleaseTagDeps = {},
): ReleaseTag {
    const refuse = (why: string): never => { throw new ExitError(`Error: --tag: ${why}\n`, 2); };

    if (!doc.file || !doc.releasing)
        return refuse('there is nothing to release, so nothing to tag. A release needs a Markdown document ' +
                      'with Status: Released and a Revisions row that names its revision.');
    if (doc.revision !== doc.releasing)
        return refuse(`the document says it is revision ${doc.revision}, but its last Revisions row is ` +
                      `${doc.releasing}. Make them agree, so the tag names the right one.`);
    if (fs.lstatSync(doc.file).isSymbolicLink())
        return refuse(`${doc.file} is a symbolic link. git records the link and not the document, ` +
                      `so run the release on the file itself: ${fs.realpathSync(doc.file)}`);

    // The spelling on disk, not the one typed: on a case-insensitive filesystem
    // `Spec.md` answers to `spec.md` too, and git would record a second file.
    const file = fs.realpathSync.native(doc.file);
    const base = path.basename(file);
    const name = base.replace(/\.md$/, '');
    // Documents have spaces in their names and git tags cannot, so whitespace is
    // written as a hyphen. Nothing else is rewritten: a name git still refuses is
    // refused, not guessed at.
    const tag  = `${name.replace(/\s+/g, '-')}-Rev${doc.releasing}`;

    const rename = 'Rename the document (or change the revision) so the two make a valid git tag.';
    const problem = tagProblem(tag);
    if (problem) return refuse(`"${tag}" cannot be a git tag: it ${problem}. ${rename}`);

    const git = gitIn(path.dirname(file), deps);
    const inside = git(['rev-parse', '--is-inside-work-tree']);
    if (inside.status !== 0 || inside.out.trim() !== 'true')
        return refuse(`${path.dirname(file)} is not in a git work tree${inside.err ? ` (${inside.err})` : ''}.`);

    if (!yes(git, ['check-ref-format', `refs/tags/${tag}`]))
        return refuse(`"${tag}" cannot be a git tag: git does not allow "..", a space, or any of ~ ^ : ? * [ \\ @{ ` +
                      `in one, nor a leading dot. ${rename}`);
    if (yes(git, ['show-ref', '--verify', '--quiet', `refs/tags/${tag}`]))
        return refuse(`the tag ${tag} already exists. Either revision ${doc.releasing} was released before, or another ` +
                      'document has a name that gives the same tag (whitespace becomes a hyphen).');

    const gitDir = output(git, ['rev-parse', '--absolute-git-dir']).trim();
    const unfinished = UNFINISHED.find(([entry]) => fs.existsSync(path.join(gitDir, entry)));
    if (unfinished) return refuse(`${unfinished[1]} is in progress in this repository. Finish or abort it first.`);
    if (output(git, ['diff', '--name-only', '--diff-filter=U']).trim() !== '')
        return refuse('the repository has unresolved conflicts. Resolve them first.');

    // Lists the document only when it is both ignored and unknown to git: a
    // tracked file that matches .gitignore commits like any other.
    // (`check-ignore` would be the obvious question, but it does not run under
    // `--literal-pathspecs`.)
    if (output(git, ['ls-files', '--others', '--ignored', '--exclude-standard', '--', `./${base}`]).trim() !== '')
        return refuse(`${base} is ignored by git (.gitignore), so it cannot be committed.`);

    for (const who of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
        const ident = git(['var', who]);
        if (ident.status !== 0)
            return refuse(`git does not know who is committing. Set user.name and user.email. (${said(ident)})`);
    }
    return { tag, file, name, revision: doc.releasing };
}

// ── After the export ──────────────────────────────────────────────────────────

/**
 * Commits the document as it is on disk, which must be `content`, and tags that
 * commit. When the current commit already holds exactly this document, the tag
 * goes on that one: there is nothing to commit.
 *
 * On any failure there is no tag, the caller must not cut the release, and the
 * document is as exported, so the same command can be run again.
 *
 * @throws ExitError(1) with what git said.
 */
export function commitAndTag(
    release: ReleaseTag,
    content: string,
    note: string | null,
    deps: ReleaseTagDeps = {},
): void {
    const { tag, file, name, revision } = release;
    const target = `./${path.basename(file)}`;
    const git    = gitIn(path.dirname(file), deps);
    const fail   = (why: string): never => {
        throw new ExitError(`--tag: ${why}\n  The outputs were written, but the release was NOT cut and nothing is tagged.`, 1);
    };
    const onDisk = (): boolean => fs.readFileSync(file, 'utf8') === content;
    const head   = (): string | null => git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).out.trim() || null;
    /** Whether the current commit holds the document as it is on disk, by git's own comparison (line ends included). */
    const committed = (): boolean =>
        yes(git, ['rev-parse', '--verify', '--quiet', `HEAD:${target}`]) &&
        yes(git, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', target]);

    if (!onDisk()) return fail('the document changed during the export.');

    const subject  = `Release ${name} revision ${revision}`;
    const messages = ['-m', subject, ...(note?.trim() ? ['-m', note.trim()] : [])];

    const before = head();
    if (before === null || !committed()) {
        // `--only` takes paths git knows, and a new document is not one yet.
        const isNew = !yes(git, ['ls-files', '--error-unmatch', '--', target]);
        if (isNew) {
            const added = git(['add', '--intent-to-add', '--', target]);
            if (added.status !== 0) return fail(`git could not add the document: ${said(added)}`);
        }
        const forget = (): void => { if (isNew) git(['rm', '--cached', '--quiet', '--force', '--', target]); };

        const commit = git(['commit', '--quiet', '--only', '--cleanup=whitespace', ...messages, '--', target], COMMIT_TIMEOUT_MS);
        const after  = head();
        if (commit.status !== 0 || after === null || after === before) {
            forget();
            return fail(`git did not make the commit: ${said(commit)}`);
        }

        const paths = output(git, ['diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '-z', after]).split('\0').filter(Boolean);
        const own   = `${output(git, ['rev-parse', '--show-prefix']).replace(/\r?\n$/, '')}${path.basename(file)}`;
        const alone = paths.length === 1 && paths[0].normalize('NFC') === own.normalize('NFC');
        if (!alone || !onDisk() || !committed()) {
            // Only while HEAD is still that commit: `update-ref` compares first.
            const undone = git(before === null ? ['update-ref', '-d', 'HEAD', after]
                                               : ['update-ref', '-m', 'platen: take back release commit', 'HEAD', before, after]);
            forget();
            return fail(`a git hook changed the release commit, which must hold the exported document alone ` +
                        `(it held: ${paths.join(', ')}). ` +
                        (undone.status === 0 ? 'The commit was taken back.' : `Commit ${after} is still there: ${said(undone)}`));
        }
        log(`Committed ${path.basename(file)} as ${after.slice(0, 10)}: ${subject}`);
    }

    const commitId = head();
    if (commitId === null) return fail('the repository has no commit to tag.');
    const tagged = git(['tag', '--annotate', '--cleanup=whitespace', ...messages, '--', tag, commitId]);
    if (tagged.status !== 0)
        return fail(`git could not make the tag ${tag}: ${said(tagged)}\n` +
                    `  Commit ${commitId.slice(0, 10)} holds the document as released, and stays. ` +
                    'Run the same command again to tag it.');

    logResult(`✔ Tagged ${tag} — commit ${commitId.slice(0, 10)}, not pushed`);
}
