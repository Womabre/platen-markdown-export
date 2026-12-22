/**
 * How this tool calls git: `execFileSync` with an argument array, never a
 * shell, in an environment that cannot send it to another repository.
 *
 * Shared by the redline, which reads an earlier revision (redline-source.ts),
 * and the release tag, which writes a commit and a tag (release-tag.ts).
 */
import { execFileSync } from 'child_process';

/** The slice of `execFileSync` used here, so a test can stand in for git. */
export type GitExec = (
    file: string,
    args: readonly string[],
    options: { cwd: string; encoding: 'utf8'; env?: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe']; timeout: number; maxBuffer: number; windowsHide: true },
) => string;

export const execGit = execFileSync as unknown as GitExec;

/** A git call that hangs (a credential prompt, a lock) must not hang the export. */
export const GIT_TIMEOUT_MS = 30_000;
/** Far above any document; only a runaway blob hits it. */
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * `GIT_*` variables git may keep: they only limit how far it looks for a
 * repository, or say where its own programs live. Every other one can point
 * it at a different repository, object store, index or configuration
 * (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_OBJECT_DIRECTORY`, `GIT_CONFIG_PARAMETERS`
 * and the rest), and git must work on the document's own repository.
 */
const KEPT_GIT_VARS = new Set(['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_EXEC_PATH']);

/** Who a commit is by. Kept for a commit only: they say nothing about where git looks. */
export const GIT_IDENTITY_VARS: ReadonlySet<string> = new Set([
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
    'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
]);

/**
 * The environment git runs with: `base` without repository redirects, never
 * prompting, never taking optional locks. `alsoKept` names further `GIT_*`
 * variables to leave in.
 */
export function gitEnv(base: NodeJS.ProcessEnv, alsoKept: ReadonlySet<string> = new Set()): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(base)) {
        // Windows names are case-insensitive, so compare upper-cased.
        const upper = name.toUpperCase();
        if (upper.startsWith('GIT_') && !KEPT_GIT_VARS.has(upper) && !alsoKept.has(upper)) continue;
        env[name] = value;
    }
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_OPTIONAL_LOCKS  = '0';
    return env;
}

/** A sentence for a git call that was killed rather than answered, or null when git did answer. */
export function killedGit(err: unknown, what: string, timeoutMs: number = GIT_TIMEOUT_MS): string | null {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') return `${what}: git did not answer within ${timeoutMs / 1000} s and was stopped.`;
    if (code === 'ENOBUFS')
        return `${what}: git's answer was too large (more than ${GIT_MAX_BUFFER / (1024 * 1024)} MB) and was stopped.`;
    return null;
}

/** The stderr text of a failed `execFileSync`, whatever shape it came back in. */
export function stderrOf(err: unknown): string {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') return stderr.trim();
    if (Buffer.isBuffer(stderr)) return stderr.toString('utf8').trim();
    return '';
}
