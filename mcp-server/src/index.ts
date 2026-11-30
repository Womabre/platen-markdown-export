#!/usr/bin/env node
import * as path from 'path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCliRunner, resolveCli } from './cli-runner';
import { createServer } from './server';

/** A positive integer from the environment, or the fallback. */
function envMs(name: string, fallback: number): number {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

async function start(): Promise<void> {
    const cli = resolveCli();
    // The CLI's own atomic write, from the same build the server runs.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeFileAtomic } = require(path.join(path.dirname(cli), 'fsutil.js')) as
        { writeFileAtomic: (filePath: string, data: string) => void };
    const server = createServer({
        run: createCliRunner(cli),
        writeFile: writeFileAtomic,
        exportTimeoutMs: envMs('PLATEN_MCP_EXPORT_TIMEOUT_MS', 10 * 60_000),
        quickTimeoutMs: envMs('PLATEN_MCP_TIMEOUT_MS', 2 * 60_000),
    });
    await server.connect(new StdioServerTransport());
    // stdout is the MCP transport: diagnostics go to stderr only.
    console.error('platen-markdown-export MCP server running on stdio');
}

if (require.main === module) start().catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
