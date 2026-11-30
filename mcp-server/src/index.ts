#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCliRunner, killAllChildren, resolveCli } from './cli-runner';
import { createServer } from './server';

/** A positive integer from the environment, or the fallback. */
function envMs(name: string, fallback: number): number {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

type WriteFile = (filePath: string, data: string) => void;

/** The CLI's own atomic write, from the same build the server runs. */
function loadWriteFile(cli: string): WriteFile {
    const fsutil = path.join(path.dirname(cli), 'fsutil.js');
    if (!fs.existsSync(fsutil)) {
        throw new Error(`${cli} is not a platen-markdown-export build (no fsutil.js beside it). ` +
            'Point PLATEN_CLI at the CLI\'s dist/index.js.');
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require(fsutil) as { writeFileAtomic: WriteFile }).writeFileAtomic;
}

/**
 * Stops the server and every CLI run it started.
 *
 * The runs live in their own process groups, so nothing else would end them:
 * a client that stops or reloads the server mid-export would leave the CLI and
 * WeasyPrint running, still writing files.
 */
function shutdown(code: number): void {
    killAllChildren();
    process.exit(code);
}

async function start(): Promise<void> {
    const cli = resolveCli();
    const server = createServer({
        run: createCliRunner(cli),
        writeFile: loadWriteFile(cli),
        exportTimeoutMs: envMs('PLATEN_MCP_EXPORT_TIMEOUT_MS', 10 * 60_000),
        quickTimeoutMs: envMs('PLATEN_MCP_TIMEOUT_MS', 2 * 60_000),
    });

    process.on('SIGTERM', () => shutdown(0));
    process.on('SIGINT', () => shutdown(0));
    process.on('SIGHUP', () => shutdown(0));
    // A client that goes away closes our stdin; the SDK's transport does not watch for that.
    process.stdin.on('end', () => shutdown(0));

    await server.connect(new StdioServerTransport());
    // stdout is the MCP transport: diagnostics go to stderr only.
    console.error('platen-markdown-export MCP server running on stdio');
}

if (require.main === module) start().catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
