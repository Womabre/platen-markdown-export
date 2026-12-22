/**
 * Reads the earlier revision a redline (`--diff`) compares the document with:
 * either a file on disk or the document's own content at a git ref.
 *
 * Git is reached only through `execFileSync` with an argument array, never a
 * shell, and a spec that git could read as an option (`-x`) or as a
 * `<rev>:<path>` expression of its own (`HEAD:other.md`) is refused before git
 * runs. The ref goes to git once, as one argument, to `rev-parse --verify`; the
 * path is then joined to the commit id that call printed, never to the raw ref.
 * Git runs without the caller's `GIT_DIR`-style variables, so it always reads
 * the repository the document is in, and with prompts and optional locks off.
 */
import * as fs   from 'fs';
import * as path from 'path';
import { ExitError } from './errors';
import { execGit, gitEnv, killedGit, stderrOf, GIT_MAX_BUFFER, GIT_TIMEOUT_MS, type GitExec } from './git';

export type { GitExec } from './git';

/** Injectable seams. Every member defaults to the real thing. */
export interface OldRevisionDeps {
    execFileSync?: GitExec;
    /** Whether `p` is an existing regular file. */
    isFile?: (p: string) => boolean;
    readFile?: (p: string) => string;
    /** What a relative file spec is resolved against. */
    cwd?: string;
    /** The environment git starts from (default `process.env`); repository redirects are removed from it. */
    env?: NodeJS.ProcessEnv;
}

export interface OldRevision {
    /** The whole old file, frontmatter included; the caller strips it. */
    text: string;
    /** What the redline says it was compared with: a file's base name, or the ref as given. */
    label: string;
}

function defaultIsFile(p: string): boolean {
    try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * Why `spec` cannot be a ref, or null when it can be handed to git.
 *
 * - a leading `-` would be read as an option (`--output=…`, `--exec=…`);
 * - a `:` turns it into git's own `<rev>:<path>` syntax, which would read some
 *   other file than the document;
 * - NUL and line breaks are never part of a ref and only serve to smuggle.
 */
function refProblem(spec: string): string | null {
    if (spec.trim() === '') return 'is empty';
    if (spec.startsWith('-')) return 'starts with "-"';
    if (spec.includes(':')) return 'contains ":"';
    if (/[\0\r\n]/.test(spec)) return 'contains a control character';
    return null;
}

/**
 * Reads the revision to compare against. `spec` is a path to an existing file,
 * otherwise a git ref.
 *
 * A file is checked first, so an old copy kept next to the document always
 * works, even one whose name happens to look like a ref.
 *
 * @throws ExitError(2) for a spec that is neither an existing file nor a valid ref.
 * @throws ExitError(3) when git is missing, the document is not in a repository,
 *         the ref is unknown, or the document did not exist at that ref.
 */
export function readOldRevision(spec: string, documentPath: string, deps: OldRevisionDeps = {}): OldRevision {
    const isFile   = deps.isFile ?? defaultIsFile;
    const readFile = deps.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
    const exec     = deps.execFileSync ?? execGit;
    const cwd      = deps.cwd ?? process.cwd();

    // NUL and line breaks are refused before the filesystem sees them too:
    // `fs.statSync` throws on a NUL, and neither belongs in a path anyone types.
    if (spec !== '' && !/[\0\r\n]/.test(spec)) {
        const asFile = path.resolve(cwd, spec);
        if (isFile(asFile)) return { text: readFile(asFile), label: path.basename(asFile) };
    }

    const problem = refProblem(spec);
    if (problem) {
        throw new ExitError(
            `--diff ${JSON.stringify(spec)} is not an existing file, and it cannot be a git ref: it ${problem}.`, 2);
    }

    const docAbs  = path.resolve(cwd, documentPath);
    const docDir  = path.dirname(docAbs);
    const docName = path.basename(docAbs);
    const env = gitEnv(deps.env ?? process.env);
    // A timeout or an overflow says so in its own words, whichever call it hit.
    const git = (args: readonly string[]): string => {
        try {
            return exec('git', args, {
                cwd:         docDir,
                encoding:    'utf8',
                env,
                stdio:       ['ignore', 'pipe', 'pipe'],
                timeout:     GIT_TIMEOUT_MS,
                maxBuffer:   GIT_MAX_BUFFER,
                windowsHide: true,
            });
        } catch (err) {
            const killed = killedGit(err, `--diff ${JSON.stringify(spec)}`);
            if (killed) throw new ExitError(killed, 3);
            throw err;
        }
    };

    try {
        git(['rev-parse', '--is-inside-work-tree']);
    } catch (err) {
        if (err instanceof ExitError) throw err;
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new ExitError('--diff needs git to read an earlier revision, and git was not found on PATH.', 3);
        }
        throw new ExitError(
            `--diff ${JSON.stringify(spec)} is not a file, and ${docDir} is not inside a git repository`
            + ` to read it from as a ref${stderrOf(err) ? ` (${stderrOf(err)})` : ''}.`, 3);
    }

    let commit: string;
    try {
        commit = git(['rev-parse', '--verify', '--quiet', `${spec}^{commit}`]).trim();
    } catch (err) {
        if (err instanceof ExitError) throw err;
        throw new ExitError(`--diff ${JSON.stringify(spec)} is not a file, and it is an unknown git ref: no commit by that name.`, 3);
    }
    if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
        throw new ExitError(`--diff: git answered ${JSON.stringify(commit)} for ref ${JSON.stringify(spec)}, which is not a commit id.`, 3);
    }

    try {
        // `./` makes the path relative to the document's directory (git's cwd)
        // rather than to the repository root.
        return { text: git(['show', `${commit}:./${docName}`]), label: spec };
    } catch (err) {
        if (err instanceof ExitError) throw err;
        throw new ExitError(
            `--diff: ${docName} does not exist at ${JSON.stringify(spec)}`
            + `${stderrOf(err) ? ` (${stderrOf(err)})` : ''}.`, 3);
    }
}
