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
import { execFileSync as nodeExecFileSync } from 'child_process';
import * as fs   from 'fs';
import * as path from 'path';
import { ExitError } from './errors';

/** The slice of `execFileSync` this module uses, so a test can stand in for git. */
export type GitExec = (
    file: string,
    args: readonly string[],
    options: { cwd: string; encoding: 'utf8'; env?: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe']; timeout: number; maxBuffer: number; windowsHide: true },
) => string;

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

/** A git call that hangs (a credential prompt, a lock) must not hang the export. */
const GIT_TIMEOUT_MS = 30_000;
/** Far above any document; only a runaway blob hits it. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * `GIT_*` variables git may keep: they only limit how far it looks for a
 * repository, or say where its own programs live. Every other one can point
 * it at a different repository, object store, index or configuration
 * (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_OBJECT_DIRECTORY`, `GIT_CONFIG_PARAMETERS`
 * and the rest), and a redline must read the document's own repository.
 */
const KEPT_GIT_VARS = new Set(['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_EXEC_PATH']);

/** The environment git runs with: `base` without repository redirects, never prompting, never taking locks. */
function gitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(base)) {
        // Windows names are case-insensitive, so compare upper-cased.
        const upper = name.toUpperCase();
        if (upper.startsWith('GIT_') && !KEPT_GIT_VARS.has(upper)) continue;
        env[name] = value;
    }
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_OPTIONAL_LOCKS  = '0';
    return env;
}

/** A sentence for a git call that was killed rather than answered, or null when git did answer. */
function killedGit(err: unknown, spec: string): string | null {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') {
        return `--diff ${JSON.stringify(spec)}: git did not answer within ${GIT_TIMEOUT_MS / 1000} s and was stopped.`;
    }
    if (code === 'ENOBUFS') {
        return `--diff ${JSON.stringify(spec)}: git's answer was too large (more than ${GIT_MAX_BUFFER / (1024 * 1024)} MB) and was stopped.`;
    }
    return null;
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

/** The stderr text of a failed `execFileSync`, whatever shape it came back in. */
function stderrOf(err: unknown): string {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') return stderr.trim();
    if (Buffer.isBuffer(stderr)) return stderr.toString('utf8').trim();
    return '';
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
    const exec     = deps.execFileSync ?? (nodeExecFileSync as unknown as GitExec);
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
            const killed = killedGit(err, spec);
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
