import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { EXIT_MEANINGS, parseError, parseJson, parseWarnings, parseWouldWrite, type CliRunner, type RunResult } from './cli-runner';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version: SERVER_VERSION } = require('../package.json') as { version: string };

export interface ServerOptions {
    run: CliRunner;
    /** Writes a user's file atomically, through a symlink. The CLI's own `writeFileAtomic`. */
    writeFile: (filePath: string, data: string) => void;
    /** Ceiling for an export (PDF rendering can take minutes on a large document). */
    exportTimeoutMs?: number;
    /** Ceiling for everything else: listings, inspect, dry runs. */
    quickTimeoutMs?: number;
    /** Base for relative paths. Default: the server's working directory. */
    baseDir?: string;
}

// ── Shared schema pieces ──────────────────────────────────────────────────────

const MODES = ['pdf', 'html', 'debug'] as const;

const docPath = z.string().min(1)
    .describe('The .md (or .html) document. Absolute, or relative to the server\'s working directory.');
const mode = z.array(z.enum(MODES)).min(1).optional()
    .describe('Overrides the document\'s Mode frontmatter. Omit to use what the document says.');
const theme = z.string().min(1).optional()
    .describe('Theme (brand package) name or folder. Overrides the Theme frontmatter. See list_themes.');
const themePath = z.array(z.string().min(1)).optional()
    .describe('Extra folders to search for themes, each holding theme folders.');
const output = z.string().min(1).optional()
    .describe('Output PDF path. Default: beside the document, named <name>_Rev<revision>.pdf.');
const pdfVariant = z.string().min(1).optional()
    .describe('Conformance level such as pdf/a-3b or pdf/ua-1. Omit for an ordinary PDF.');
const directory = z.string().min(1).optional()
    .describe('Folder whose project config (platen config files above it) decides themes and templates. Default: the server\'s working directory.');

// ── Helpers ───────────────────────────────────────────────────────────────────

function text(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function failure(message: string): CallToolResult {
    return { content: [{ type: 'text', text: message }], isError: true };
}

/** A non-zero exit as a tool error, with the code's documented meaning. */
function cliFailure(what: string, r: RunResult): CallToolResult {
    if (r.timedOut) return failure(`${what} timed out and was stopped.`);
    const meaning = EXIT_MEANINGS[r.code] ?? 'unknown exit code';
    const detail = parseError(r.stderr) || parseError(r.stdout);
    return failure(`${what} failed (exit ${r.code}: ${meaning}).${detail ? `\n\n${detail}` : ''}`);
}

export function createServer(opts: ServerOptions): McpServer {
    const run = opts.run;
    const exportTimeoutMs = opts.exportTimeoutMs ?? 10 * 60_000;
    const quickTimeoutMs = opts.quickTimeoutMs ?? 2 * 60_000;
    const baseDir = opts.baseDir ?? process.cwd();

    const abs = (p: string) => path.resolve(baseDir, p);

    /** Resolves a document path and refuses one that is not an existing .md or .html file. */
    function existingDocument(p: string): string {
        const file = abs(p);
        if (!/\.(md|markdown|html?)$/i.test(file)) throw new Error(`Not a Markdown or HTML document: ${file}`);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`Document not found: ${file}`);
        return file;
    }

    function themeArgs(a: { theme?: string; themePath?: string[] }): string[] {
        const out: string[] = [];
        if (a.theme) out.push('--theme', a.theme);
        for (const p of a.themePath ?? []) out.push('--theme-path', abs(p));
        return out;
    }

    function renderArgs(a: { mode?: string[]; theme?: string; themePath?: string[]; output?: string; pdfVariant?: string }): string[] {
        const out = themeArgs(a);
        if (a.mode) out.push('--mode', a.mode.join(','));
        if (a.output) out.push('--output', abs(a.output));
        if (a.pdfVariant) out.push('--pdf-variant', a.pdfVariant);
        return out;
    }

    /** Wraps a handler so a thrown error becomes a tool error instead of a protocol error. */
    function guarded<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
        return async args => {
            try { return await fn(args); }
            catch (err) { return failure(err instanceof Error ? err.message : String(err)); }
        };
    }

    async function listing(args: string[], cwd: string | undefined, what: string): Promise<CallToolResult> {
        const r = await run([...args, '--json'], { cwd: cwd ? abs(cwd) : baseDir, timeoutMs: quickTimeoutMs });
        if (r.code !== 0 || r.timedOut) return cliFailure(what, r);
        return text(parseJson(r.stdout));
    }

    const server = new McpServer({ name: 'platen-markdown-export', version: SERVER_VERSION });

    // ── export_document ───────────────────────────────────────────────────────
    server.registerTool('export_document', {
        title: 'Export document',
        description:
            'Export a Markdown (or HTML) document to PDF and/or self-contained HTML through platen-markdown-export ' +
            '(WeasyPrint, themes, cover page, revision table, rebuilt TOC). Returns the files written and any warnings. ' +
            'By default the source document is left untouched; set updateSource to let the export stamp the revision ' +
            'date into it, and release to cut a release (only for a document whose Status is Released).',
        inputSchema: {
            path: docPath,
            mode, theme, themePath, output, pdfVariant,
            dpi: z.number().int().min(36).max(2400).optional().describe('WeasyPrint DPI. Default 300.'),
            strict: z.boolean().optional().describe('Fail when the export raised any warning. The files are still written.'),
            updateSource: z.boolean().optional()
                .describe('Let the export write to the source document (revision-date stamp, TOC cleanup). Default false.'),
            release: z.boolean().optional()
                .describe('Cut a release after the export: append a Revisions row and bump the revision. Needs updateSource.'),
            releaseNote: z.string().min(1).optional().describe('Remarks for the revision being released. Only with release.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, guarded(async a => {
        const file = existingDocument(a.path);
        if (a.release && !a.updateSource) return failure('release writes to the source document, so it needs updateSource: true.');
        if (a.releaseNote && !a.release) return failure('releaseNote only applies with release: true.');

        const args = renderArgs(a);
        if (a.dpi) args.push('--dpi', String(a.dpi));
        if (!a.updateSource) args.push('--no-bump');
        if (a.release) args.push('--release');
        if (a.releaseNote) args.push('--release-note', a.releaseNote);
        const cwd = path.dirname(file);

        // The dry run names the exact paths the export will write, from the
        // CLI's own plan, so the result never has to guess them.
        const plan = await run([...args, '--dry-run', file], { cwd, timeoutMs: quickTimeoutMs });
        if (plan.code !== 0 || plan.timedOut) return cliFailure('Validating the document', plan);
        const planned = parseWouldWrite(plan.stdout).map(o => o.path);
        if (planned.length === 0)
            return text({ exported: false, reason: 'The document sets no Mode, so there is nothing to export. Pass mode to choose one.' });

        const started = Date.now();
        if (a.strict) args.push('--strict');
        const r = await run([...args, '--quiet', file], { cwd, timeoutMs: exportTimeoutMs });
        const warnings = parseWarnings(r.stderr + '\n' + r.stdout);

        const outputs = planned.map(p => {
            const st = fs.existsSync(p) ? fs.statSync(p) : null;
            return { path: p, written: Boolean(st && st.mtimeMs >= started - 2000), bytes: st?.size ?? null };
        });
        if (r.code !== 0 || r.timedOut) {
            const err = cliFailure('Export', r);
            const extra = outputs.some(o => o.written) ? { outputs: outputs.filter(o => o.written), warnings } : { warnings };
            err.content.push({ type: 'text', text: JSON.stringify(extra, null, 2) });
            return err;
        }
        return text({ exported: true, outputs, warnings, sourceUpdated: Boolean(a.updateSource) });
    }));

    // ── validate_document ─────────────────────────────────────────────────────
    server.registerTool('validate_document', {
        title: 'Validate document',
        description:
            'Dry-run an export: checks the theme, style, colours, assets, includes, Mermaid/WeasyPrint availability and ' +
            'output paths, and reports what it would write. Renders nothing and writes nothing.',
        inputSchema: { path: docPath, mode, theme, themePath, output, pdfVariant },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(async a => {
        const file = existingDocument(a.path);
        const r = await run([...renderArgs(a), '--no-bump', '--dry-run', file], { cwd: path.dirname(file), timeoutMs: quickTimeoutMs });
        if (r.code !== 0 || r.timedOut) return cliFailure('Validation', r);
        return text({
            ok: true,
            wouldWrite: parseWouldWrite(r.stdout),
            warnings: parseWarnings(r.stderr + '\n' + r.stdout),
        });
    }));

    // ── inspect_document ──────────────────────────────────────────────────────
    server.registerTool('inspect_document', {
        title: 'Inspect document',
        description:
            'Return a document\'s resolved frontmatter as JSON: title, author, revision, status, mode, theme, style, ' +
            'revision history and whether the next release still needs a note. Reads only.',
        inputSchema: { path: docPath },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(async a => {
        const file = existingDocument(a.path);
        const r = await run(['--inspect', file], { cwd: path.dirname(file), timeoutMs: quickTimeoutMs });
        if (r.code !== 0 || r.timedOut) return cliFailure('Inspect', r);
        return text(parseJson(r.stdout));
    }));

    // ── listings ──────────────────────────────────────────────────────────────
    server.registerTool('list_themes', {
        title: 'List themes',
        description: 'List the themes (brand packages) available, built-in and external, with where each comes from.',
        inputSchema: { themePath, directory },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(a => listing(['--list-themes', ...themeArgs(a)], a.directory, 'Listing themes')));

    server.registerTool('list_styles', {
        title: 'List styles',
        description: 'List the cover styles of a theme (the values the Style frontmatter key accepts).',
        inputSchema: { theme, themePath, directory },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(a => listing(['--list-styles', ...themeArgs(a)], a.directory, 'Listing styles')));

    server.registerTool('list_templates', {
        title: 'List templates',
        description: 'List the document templates create_document can start from, with what each one sets.',
        inputSchema: {
            directory,
            templatePath: z.array(z.string().min(1)).optional().describe('Extra template folders to search first.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(a => listing(
        ['--list-templates', ...(a.templatePath ?? []).flatMap(p => ['--template-path', abs(p)])],
        a.directory, 'Listing templates')));

    server.registerTool('check_setup', {
        title: 'Check setup',
        description: 'Report whether WeasyPrint, Chromium (for Mermaid) and draw.io are installed. Installs nothing.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(() => listing(['--check-setup'], undefined, 'Checking setup')));

    // ── create_document ───────────────────────────────────────────────────────
    server.registerTool('create_document', {
        title: 'Create document',
        description:
            'Write a new Markdown document with a complete platen frontmatter block, optionally from a template ' +
            '(see list_templates) and filled in from answers. Refuses to overwrite an existing file unless overwrite is set.',
        inputSchema: {
            path: z.string().min(1).describe('Where to write the new .md file. Its folder must exist.'),
            template: z.string().min(1).optional().describe('Template name from list_templates, a template folder, or a .md file.'),
            templatePath: z.array(z.string().min(1)).optional().describe('Extra template folders to search first.'),
            answers: z.object({
                title: z.string(), author: z.string(), date: z.string(), revision: z.union([z.string(), z.number()]),
                status: z.string(), remarks: z.string(), theme: z.string(), style: z.string(), mode: z.string(),
                lang: z.string(), pageSize: z.string(), orientation: z.string(), margins: z.string(),
                classification: z.string(), watermark: z.string(), numberedHeadings: z.boolean(),
                runningHeader: z.boolean(), listOfTables: z.boolean(), listOfFigures: z.boolean(),
                codeLineNumbers: z.boolean(), tocDepth: z.number().int(), revisionsVisible: z.number().int(),
            }).partial().strict().optional().describe('Frontmatter values to fill in instead of placeholders.'),
            overwrite: z.boolean().optional().describe('Replace an existing file. Default false.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, guarded(async a => {
        const target = abs(a.path);
        if (!/\.(md|markdown)$/i.test(target)) return failure(`The new document needs a .md extension: ${target}`);
        const dir = path.dirname(target);
        if (!fs.existsSync(dir)) return failure(`Folder does not exist: ${dir}`);
        if (fs.existsSync(target) && !a.overwrite) return failure(`${target} already exists. Pass overwrite: true to replace it.`);

        const args = ['--init'];
        if (a.template) args.push('--template', a.template);
        for (const p of a.templatePath ?? []) args.push('--template-path', abs(p));

        // The answers go through a private temp folder, never the document's.
        const tmp = a.answers ? fs.mkdtempSync(path.join(os.tmpdir(), 'platen-mcp-')) : null;
        try {
            if (tmp) {
                const answersFile = path.join(tmp, 'answers.json');
                fs.writeFileSync(answersFile, JSON.stringify(a.answers), { mode: 0o600 });
                args.push('--answers', answersFile);
            }
            const r = await run(args, { cwd: dir, timeoutMs: quickTimeoutMs });
            if (r.code !== 0 || r.timedOut) return cliFailure('Creating the document', r);
            const body = r.stdout.replace(/^\s*\n/, '');

            // The CLI's atomic write: fsync'd, follows a symlink, temp file cleaned up on failure.
            opts.writeFile(target, body);
            return text({ created: target, bytes: Buffer.byteLength(body), template: a.template ?? null });
        } finally {
            if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
        }
    }));

    // ── resources ─────────────────────────────────────────────────────────────
    server.registerResource('frontmatter-schema', 'platen://frontmatter-schema', {
        title: 'Frontmatter JSON Schema',
        description: 'JSON Schema of every frontmatter key platen-markdown-export reads.',
        mimeType: 'application/schema+json',
    }, async uri => {
        const r = await run(['--frontmatter-schema'], { cwd: baseDir, timeoutMs: quickTimeoutMs });
        if (r.code !== 0) throw new Error(`--frontmatter-schema failed: ${parseError(r.stderr)}`);
        return { contents: [{ uri: uri.href, mimeType: 'application/schema+json', text: JSON.stringify(parseJson(r.stdout), null, 2) }] };
    });

    return server;
}
