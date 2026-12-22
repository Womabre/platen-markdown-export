import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** What one CLI run left behind. */
export interface RunResult {
    code: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    /** The run was stopped because the caller cancelled it. */
    aborted: boolean;
    /** A stream passed MAX_STREAM_BYTES and was cut: its text must not be trusted as complete. */
    truncated: boolean;
}

export interface RunOptions {
    cwd: string;
    timeoutMs: number;
    /** Stops the run (and everything it started) when the MCP client cancels the call. */
    signal?: AbortSignal;
}

/** Runs the CLI with an argument array. Injected into the server so tests can fake it. */
export type CliRunner = (args: string[], opts: RunOptions) => Promise<RunResult>;

/** Ceiling on what is kept of each stream, so a runaway log cannot eat the server's memory. */
const MAX_STREAM_BYTES = 8 * 1024 * 1024;

/** Every CLI process still running, so a server that is told to stop can take them with it. */
const live = new Set<number>();

/**
 * Ends every CLI run still in flight, with everything each one started.
 *
 * The children run in their own process group (so a timeout can end the whole
 * tree), which also means a signal to the server never reaches them on its own:
 * without this, stopping the server mid-export left the CLI and WeasyPrint
 * running and still writing.
 */
export function killAllChildren(): void {
    for (const pid of live) killTree(pid);
    live.clear();
}

/**
 * Finds the CLI entry point.
 *
 * `PLATEN_CLI` wins when set. Otherwise the server runs the CLI built in the
 * same checkout (`<repo>/dist/index.js`), which is how this package ships: it
 * lives beside the CLI the way `vscode-extension/` does.
 */
export function resolveCli(env: NodeJS.ProcessEnv = process.env, here: string = __dirname): string {
    const fromEnv = env.PLATEN_CLI?.trim();
    if (fromEnv) {
        const p = path.resolve(fromEnv);
        if (!fs.existsSync(p)) throw new Error(`PLATEN_CLI points at ${p}, which does not exist.`);
        return p;
    }
    // out/ → mcp-server/ → repo root
    const inRepo = path.resolve(here, '..', '..', 'dist', 'index.js');
    if (fs.existsSync(inRepo)) return inRepo;
    throw new Error(
        `platen-markdown-export CLI not found at ${inRepo}. ` +
        'Run "npm run build" in the repository root, or set PLATEN_CLI to the CLI\'s dist/index.js.');
}

/** Ends a CLI run and everything it started: it runs WeasyPrint and Chromium as children. */
function killTree(pid: number | undefined): void {
    if (pid === undefined) return;
    try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-pid, 'SIGKILL');
    } catch { /* already gone */ }
}

/**
 * A runner bound to one CLI path. Never goes through a shell: every value is
 * its own argv entry. stdin is closed so nothing can wait on it, and stdout of
 * this process (the MCP transport) is never shared with the child.
 */
export function createCliRunner(cliPath: string): CliRunner {
    return (args, opts) => new Promise((resolve, reject) => {
        if (opts.signal?.aborted) {
            resolve({ code: 1, stdout: '', stderr: '', timedOut: false, aborted: true, truncated: false });
            return;
        }
        const child = spawn(process.execPath, [cliPath, ...args], {
            cwd: opts.cwd,
            env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
            // Its own process group, so a timeout can end the whole tree.
            detached: process.platform !== 'win32',
            windowsHide: true,
        });
        if (child.pid !== undefined) live.add(child.pid);

        // Raw bytes, decoded once at the end: decoding chunk by chunk splits a
        // multi-byte character that straddles two chunks.
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const size = { out: 0, err: 0 };
        let truncated = false;
        const collect = (into: Buffer[], key: 'out' | 'err') => (c: Buffer) => {
            if (size[key] + c.length > MAX_STREAM_BYTES) { truncated = true; return; }
            size[key] += c.length;
            into.push(c);
        };
        child.stdout.on('data', collect(out, 'out'));
        child.stderr.on('data', collect(err, 'err'));

        let timedOut = false;
        let aborted = false;
        const stop = () => killTree(child.pid);
        const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
        const onAbort = () => { aborted = true; stop(); };
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        const settle = () => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            if (child.pid !== undefined) live.delete(child.pid);
        };

        child.on('error', e => { settle(); reject(e); });
        child.on('close', (code, signal) => {
            settle();
            resolve({
                code: code ?? (signal ? 1 : 0),
                stdout: Buffer.concat(out).toString('utf8'),
                stderr: Buffer.concat(err).toString('utf8'),
                timedOut, aborted, truncated,
            });
        });
    });
}

// ── Output parsing ────────────────────────────────────────────────────────────

/** The CLI's documented exit codes (`--help`). */
export const EXIT_MEANINGS: Record<number, string> = {
    0: 'success',
    1: 'unexpected error',
    2: 'CLI usage error',
    3: 'input file or required asset not found',
    4: 'WeasyPrint or Chromium not found or failed',
    5: 'network or fetch error',
    6: 'warnings were raised and strict was set',
};

/** Paths a `--dry-run` says it would write, in the order it reports them. */
export function parseWouldWrite(stdout: string): { path: string; overwriting: boolean }[] {
    const out: { path: string; overwriting: boolean }[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const m = /Would write\s*:\s*(.+?)(\s+\(overwriting\))?\s*$/.exec(line);
        if (m) out.push({ path: m[1], overwriting: Boolean(m[2]) });
    }
    return out;
}

/** What a `--diff` run says it found, or null when it said nothing of the kind. */
export function parseRedline(stdout: string):
    { comparedWith: string; changes: { added: number; removed: number; changed: number } } | null {
    const m = /Redline\s*:\s*(\d+) added, (\d+) removed, (\d+) changed, against (.+?)\s*$/m.exec(stdout);
    return m ? { comparedWith: m[4], changes: { added: Number(m[1]), removed: Number(m[2]), changed: Number(m[3]) } } : null;
}

/** Every `WARNING:` line, without the timestamp and icon the logger puts in front. */
export function parseWarnings(text: string): string[] {
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        const i = line.indexOf('WARNING:');
        if (i >= 0) out.push(line.slice(i + 'WARNING:'.length).trim());
    }
    return out;
}

/** The error the CLI printed before exiting non-zero, or the stderr tail when it printed no `Error:` line. */
export function parseError(stderr: string): string {
    const lines = stderr.split(/\r?\n/).map(l => l.trimEnd());
    const i = lines.findIndex(l => /\bError:/.test(l));
    const picked = i >= 0 ? lines.slice(i) : lines.slice(-15);
    return picked.filter(l => l.trim()).join('\n').trim();
}

/** The first JSON value in a stream (the CLI prints JSON results after a blank line). */
export function parseJson(stdout: string): unknown {
    const start = stdout.search(/[[{]/);
    if (start < 0) throw new Error('The CLI printed no JSON.');
    return JSON.parse(stdout.slice(start));
}
