import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** What one CLI run left behind. */
export interface RunResult {
    code: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}

export interface RunOptions {
    cwd: string;
    timeoutMs: number;
}

/** Runs the CLI with an argument array. Injected into the server so tests can fake it. */
export type CliRunner = (args: string[], opts: RunOptions) => Promise<RunResult>;

/** Ceiling on what is kept of each stream, so a runaway log cannot eat the server's memory. */
const MAX_STREAM_BYTES = 2 * 1024 * 1024;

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

/** Ends the CLI and everything it started: it runs WeasyPrint and Chromium as children. */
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
        const child = spawn(process.execPath, [cliPath, ...args], {
            cwd: opts.cwd,
            env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
            // Its own process group, so a timeout can end the whole tree.
            detached: process.platform !== 'win32',
            windowsHide: true,
        });

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const append = (cur: string, chunk: Buffer) =>
            cur.length >= MAX_STREAM_BYTES ? cur : cur + chunk.toString('utf8');
        child.stdout.on('data', (c: Buffer) => { stdout = append(stdout, c); });
        child.stderr.on('data', (c: Buffer) => { stderr = append(stderr, c); });

        const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, opts.timeoutMs);
        child.on('error', err => { clearTimeout(timer); reject(err); });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr, timedOut });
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
