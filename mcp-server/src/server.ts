import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerRequest, ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import {
    EXIT_MEANINGS, parseError, parseJson, parseRedline, parseWarnings, parseWouldWrite,
    type CliRunner, type RunResult,
} from './cli-runner';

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
    .describe('Overrides the document\'s Mode frontmatter. Omit to use what the document says. ' +
              'debug also keeps the intermediate HTML beside the document.');
const theme = z.string().min(1).optional()
    .describe('Theme (brand package) name or folder. Overrides the Theme frontmatter. See list_themes. A folder is relative to the server\'s working directory.');
const themePath = z.array(z.string().min(1)).optional()
    .describe('Extra folders to search for themes, each holding theme folders.');
const output = z.string().min(1).optional()
    .describe('Output file for a single-mode export: .pdf for pdf or debug, .html for html. Needs mode with one value. ' +
              'Default: beside the document, named <name>_Rev<revision>.pdf / .html.');
const pdfVariant = z.string().min(1).optional()
    .describe('Conformance level such as pdf/a-3b or pdf/ua-1. Omit for an ordinary PDF.');
const audience = z.string().min(1).optional()
    .describe('Who the export is for: decides which ::: only / ::: except blocks are in the output, and marks the file name. ' +
              'One word. Overrides the Audience frontmatter.');
const profile = z.string().min(1).optional()
    .describe('A named profile from the project config ("profiles" in platen-markdown-export.json): theme, style, mode, ' +
              'audience and output pattern in one name. The other arguments here win over it.');
const outputPattern = z.string().min(1).optional()
    .describe('Pattern for the output file name, without folder or extension, such as "{title} - Rev {revision}". ' +
              'Tokens: name, title, revision, status, date, audience, profile, lang. Not together with output.');
const directory = z.string().min(1).optional()
    .describe('Folder whose project config (platen config files above it) decides themes and templates. Default: the server\'s working directory.');

// ── Helpers ───────────────────────────────────────────────────────────────────

function text(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function failure(message: string): CallToolResult {
    return { content: [{ type: 'text', text: message }], isError: true };
}

/** A result for a tool that declares an outputSchema: the typed object, and the same as text. */
function typed(value: Record<string, unknown>): CallToolResult {
    return { ...text(value), structuredContent: value };
}

/**
 * The refusal for an argument that could be read as a CLI option, or null. Every
 * string (and string list) of `args` is judged as the caller wrote it, before
 * any of it is resolved.
 */
function optionLike(args: object): CallToolResult | null {
    for (const [name, value] of Object.entries(args)) {
        for (const v of Array.isArray(value) ? value : [value]) {
            if (typeof v === 'string' && v.startsWith('-'))
                return failure(`Refusing ${name}: "${v}" starts with "-", so it could be read as an option.`);
        }
    }
    return null;
}

/** Every file under `dir`, relative to it with `/` separators, sorted. */
function filesUnder(dir: string): string[] {
    return (fs.readdirSync(dir, { recursive: true }) as string[])
        .filter(rel => fs.statSync(path.join(dir, rel)).isFile())
        .map(rel => rel.split(path.sep).join('/'))
        .sort();
}

/** True when a run must not be read as a success: non-zero, stopped, or its output cut. */
function failed(r: RunResult): boolean {
    return r.code !== 0 || r.timedOut || r.aborted || r.truncated;
}

/** A failed run as a tool error, with the exit code's documented meaning. */
function cliFailure(what: string, r: RunResult): CallToolResult {
    if (r.timedOut) return failure(`${what} timed out and was stopped.`);
    if (r.aborted) return failure(`${what} was cancelled and stopped.`);
    if (r.truncated) return failure(`${what} produced more output than the server keeps, so its result was not used.`);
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
    /** A theme or template value: a name passes through, a path resolves like every other path. */
    const nameOrPath = (v: string) => (/[\\/]/.test(v) || v.startsWith('.') ? abs(v) : v);

    /**
     * Why a path an export would write to is unsafe, or null when it is fine.
     *
     * A path that already exists is judged by what it really is: a symlink
     * named `out.html` that points at someone's `notes.md` would otherwise be
     * written through, replacing a document the agent never named. So the real
     * target must be the same kind of file as the name says, must not be a
     * Markdown document, and must not be the document being exported.
     */
    function unsafeTarget(target: string, source: string): string | null {
        if (!fs.existsSync(target)) return null;
        if (sameFile(target, source)) return `it is the document itself (${target})`;
        const real = fs.realpathSync(target);
        if (/\.(md|markdown)$/i.test(real)) return `${target} leads to the Markdown document ${real}`;
        if (path.extname(real).toLowerCase() !== path.extname(target).toLowerCase())
            return `${target} leads to ${real}, a different kind of file`;
        return null;
    }

    /** The checks an explicit output gets, shared by export and validate so both answer the same. */
    function explicitOutputProblem(a: { output?: string; outputPattern?: string; mode?: string[]; overwrite?: boolean }, source: string): string | null {
        if (!a.output) return null;
        if (a.outputPattern) return 'output names the file and outputPattern names it too: pass one of them.';
        const target = abs(a.output);
        if (a.mode?.length !== 1) return 'output names one file, so it needs mode with exactly one value.';
        const ext = a.mode[0] === 'html' ? '.html' : '.pdf';
        if (path.extname(target).toLowerCase() !== ext) return `A ${a.mode[0]} export writes ${ext}: ${target}`;
        const unsafe = unsafeTarget(target, source);
        if (unsafe) return `Refusing output: ${unsafe}.`;
        if (fs.existsSync(target) && !a.overwrite) return `${target} already exists. Pass overwrite: true to replace it.`;
        return null;
    }

    /**
     * A file the caller named through a pattern or a profile is not replaced
     * without `overwrite`, as one named with `output` is not: either can spell
     * the name of a file that has nothing to do with the document. The default
     * name is the document's own earlier export and is replaced as before.
     */
    function namedOutputProblem(a: { outputPattern?: string; profile?: string; overwrite?: boolean }, planned: string[]): string | null {
        if (a.overwrite || !(a.outputPattern || a.profile)) return null;
        const existing = planned.find(p => fs.existsSync(p));
        return existing ? `${existing} already exists. Pass overwrite: true to replace it.` : null;
    }

    /** The same file on disk (through symlinks and case-insensitive names), not just the same string. */
    function sameFile(a: string, b: string): boolean {
        try {
            const x = fs.statSync(a), y = fs.statSync(b);
            return x.dev === y.dev && x.ino === y.ino;
        } catch { return false; }
    }

    /** Resolves a document path and refuses one that is not an existing .md or .html file. */
    function existingDocument(p: string): string {
        const file = abs(p);
        if (!/\.(md|markdown|html?)$/i.test(file)) throw new Error(`Not a Markdown or HTML document: ${file}`);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`Document not found: ${file}`);
        return file;
    }

    function themeArgs(a: { theme?: string; themePath?: string[] }): string[] {
        const out: string[] = [];
        if (a.theme) out.push('--theme', nameOrPath(a.theme));
        for (const p of a.themePath ?? []) out.push('--theme-path', abs(p));
        return out;
    }

    function renderArgs(a: {
        mode?: string[]; theme?: string; themePath?: string[]; output?: string; pdfVariant?: string;
        audience?: string; profile?: string; outputPattern?: string;
    }): string[] {
        const out = themeArgs(a);
        // Each follows a flag that takes a value, so the CLI reads it as that value whatever it starts with.
        if (a.profile) out.push('--profile', a.profile);
        if (a.audience) out.push('--audience', a.audience);
        if (a.outputPattern) out.push('--output-pattern', a.outputPattern);
        if (a.mode) out.push('--mode', a.mode.join(','));
        if (a.output) out.push('--output', abs(a.output));
        if (a.pdfVariant) out.push('--pdf-variant', a.pdfVariant);
        return out;
    }

    /**
     * Runs an export: a dry run for the exact files it would write, which are
     * checked, then the run itself. A `result` is a call already answered;
     * `nothing` says why there was nothing to write.
     */
    async function writeOutputs(what: string, args: string[], file: string, strict: boolean | undefined, signal: AbortSignal,
        named: { outputPattern?: string; profile?: string; overwrite?: boolean } = {}):
        Promise<{ result: CallToolResult } | { nothing: string } | {
            outputs: { path: string; written: boolean; bytes: number | null }[];
            warnings: string[];
            /** The dry run's log. */
            plan: string;
        }> {
        const cwd = path.dirname(file);

        // The dry run names the exact paths the export will write, from the
        // CLI's own plan, so the result never has to guess them.
        const plan = await run([...args, '--dry-run', file], { cwd, timeoutMs: quickTimeoutMs, signal });
        if (failed(plan)) return { result: cliFailure('Validating the document', plan) };
        const planned = parseWouldWrite(plan.stdout).map(o => path.resolve(cwd, o.path));
        if (planned.length === 0)
            return { nothing: 'The document sets no Mode, so there is nothing to export. Pass mode to choose one.' };
        // Whatever the CLI derived, an export never lands on the source document
        // or, through a symlink, on any other document.
        for (const p of planned) {
            const unsafe = unsafeTarget(p, file);
            if (unsafe) return { result: failure(`Refusing to export: ${unsafe}.`) };
        }
        const taken = namedOutputProblem(named, planned);
        if (taken) return { result: failure(taken) };

        const started = Date.now();
        const r = await run([...args, ...(strict ? ['--strict'] : []), '--quiet', file],
            { cwd, timeoutMs: exportTimeoutMs, signal });
        const warnings = parseWarnings(r.stderr + '\n' + r.stdout);

        const outputs = planned.map(p => {
            const st = fs.existsSync(p) ? fs.statSync(p) : null;
            return { path: p, written: Boolean(st && st.mtimeMs >= started - 2000), bytes: st?.size ?? null };
        });
        if (failed(r)) {
            const err = cliFailure(what, r);
            const extra = outputs.some(o => o.written) ? { outputs: outputs.filter(o => o.written), warnings } : { warnings };
            err.content.push({ type: 'text', text: JSON.stringify(extra, null, 2) });
            return { result: err };
        }
        return { outputs, warnings, plan: plan.stdout };
    }

    type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

    /**
     * Wraps a handler so a thrown error becomes a tool error instead of a
     * protocol error, and hands it the call's cancellation signal.
     */
    function guarded<A>(fn: (args: A, signal: AbortSignal) => Promise<CallToolResult>): (args: A, extra: Extra) => Promise<CallToolResult> {
        return async (args, extra) => {
            try { return await fn(args, extra.signal); }
            catch (err) { return failure(err instanceof Error ? err.message : String(err)); }
        };
    }

    async function listing(args: string[], cwd: string | undefined, what: string, signal: AbortSignal): Promise<CallToolResult> {
        const dir = cwd ? abs(cwd) : baseDir;
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return failure(`Folder does not exist: ${dir}`);
        const r = await run([...args, '--json'], { cwd: dir, timeoutMs: quickTimeoutMs, signal });
        if (failed(r)) return cliFailure(what, r);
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
            'date into it, and release to cut a release (only for a document whose Status is Released). ' +
            'Re-exporting replaces the previous output of the same revision; a file that already exists at an explicit ' +
            'output path, or at the name an outputPattern or a profile gives, is only replaced with overwrite.',
        inputSchema: {
            path: docPath,
            mode, theme, themePath, output, pdfVariant, audience, profile, outputPattern,
            dpi: z.number().int().min(36).max(2400).optional().describe('WeasyPrint DPI. Default 300.'),
            strict: z.boolean().optional().describe('Fail when the export raised any warning. The files are still written.'),
            updateSource: z.boolean().optional()
                .describe('Let the export write to the source document (revision-date stamp, TOC cleanup). Default false.'),
            release: z.boolean().optional()
                .describe('Cut a release after the export: append a Revisions row and bump the revision. Needs updateSource.'),
            releaseNote: z.string().min(1).optional().describe('Remarks for the revision being released. Only with release.'),
            overwrite: z.boolean().optional().describe('Replace an existing file at output. Default false.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, guarded(async (a, signal) => {
        const file = existingDocument(a.path);
        if (a.release && !a.updateSource) return failure('release writes to the source document, so it needs updateSource: true.');
        if (a.releaseNote && !a.release) return failure('releaseNote only applies with release: true.');

        // An explicit output is a path an agent chose, so it gets the checks
        // the default name never needs: one mode, the matching extension, a
        // safe real target, and no silent overwrite.
        const outputProblem = explicitOutputProblem(a, file);
        if (outputProblem) return failure(outputProblem);

        const args = renderArgs(a);
        if (a.dpi) args.push('--dpi', String(a.dpi));
        if (!a.updateSource) args.push('--no-bump');
        if (a.release) args.push('--release');
        if (a.releaseNote) args.push('--release-note', a.releaseNote);

        const written = await writeOutputs('Export', args, file, a.strict, signal, a);
        if ('result' in written) return written.result;
        if ('nothing' in written) return text({ exported: false, reason: written.nothing });
        return text({ exported: true, outputs: written.outputs, warnings: written.warnings, sourceUpdated: Boolean(a.updateSource) });
    }));

    // ── validate_document ─────────────────────────────────────────────────────
    server.registerTool('validate_document', {
        title: 'Validate document',
        description:
            'Dry-run an export: checks the theme, style, colours, assets, includes, Mermaid/WeasyPrint availability and ' +
            'output paths, and reports what it would write. Renders nothing and writes nothing.',
        inputSchema: {
            path: docPath, mode, theme, themePath, output, pdfVariant, audience, profile, outputPattern,
            overwrite: z.boolean().optional().describe('Judge output, and the name an outputPattern or a profile gives, as export_document would with overwrite set.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(async (a, signal) => {
        const file = existingDocument(a.path);
        const outputProblem = explicitOutputProblem(a, file);
        if (outputProblem) return failure(outputProblem);
        const r = await run([...renderArgs(a), '--no-bump', '--dry-run', file], { cwd: path.dirname(file), timeoutMs: quickTimeoutMs, signal });
        if (failed(r)) return cliFailure('Validation', r);
        const planned = parseWouldWrite(r.stdout).map(o => path.resolve(path.dirname(file), o.path));
        for (const p of planned) {
            const unsafe = unsafeTarget(p, file);
            if (unsafe) return failure(`The export would be refused: ${unsafe}.`);
        }
        const taken = namedOutputProblem(a, planned);
        if (taken) return failure(`The export would be refused: ${taken}`);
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
    }, guarded(async (a, signal) => {
        const file = existingDocument(a.path);
        const r = await run(['--inspect', file], { cwd: path.dirname(file), timeoutMs: quickTimeoutMs, signal });
        if (failed(r)) return cliFailure('Inspect', r);
        return text(parseJson(r.stdout));
    }));

    // ── listings ──────────────────────────────────────────────────────────────
    server.registerTool('list_themes', {
        title: 'List themes',
        description: 'List the themes (brand packages) available, built-in and external, with where each comes from.',
        inputSchema: { themePath, directory },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded((a, signal) => listing(['--list-themes', ...themeArgs(a)], a.directory, 'Listing themes', signal)));

    server.registerTool('list_styles', {
        title: 'List styles',
        description: 'List the cover styles of a theme (the values the Style frontmatter key accepts).',
        inputSchema: { theme, themePath, directory },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded((a, signal) => listing(['--list-styles', ...themeArgs(a)], a.directory, 'Listing styles', signal)));

    server.registerTool('list_templates', {
        title: 'List templates',
        description: 'List the document templates create_document can start from, with what each one sets.',
        inputSchema: {
            directory,
            templatePath: z.array(z.string().min(1)).optional().describe('Extra template folders to search first.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded((a, signal) => listing(
        ['--list-templates', ...(a.templatePath ?? []).flatMap(p => ['--template-path', abs(p)])],
        a.directory, 'Listing templates', signal)));

    server.registerTool('check_setup', {
        title: 'Check setup',
        description: 'Report whether WeasyPrint, Chromium (for Mermaid) and draw.io are installed. Installs nothing.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded((_a, signal) => listing(['--check-setup'], undefined, 'Checking setup', signal)));

    // ── create_document ───────────────────────────────────────────────────────
    server.registerTool('create_document', {
        title: 'Create document',
        description:
            'Write a new Markdown document with a complete platen frontmatter block, optionally from a template ' +
            '(see list_templates) and filled in from answers. Refuses to overwrite an existing file unless overwrite is set.',
        inputSchema: {
            path: z.string().min(1).describe('Where to write the new .md file. Its folder must exist.'),
            template: z.string().min(1).optional().describe('Template name from list_templates, a template folder, or a .md file (relative to the server\'s working directory).'),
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
    }, guarded(async (a, signal) => {
        const target = abs(a.path);
        if (!/\.(md|markdown)$/i.test(target)) return failure(`The new document needs a .md extension: ${target}`);
        const dir = path.dirname(target);
        if (!fs.existsSync(dir)) return failure(`Folder does not exist: ${dir}`);
        if (fs.existsSync(target) && !a.overwrite) return failure(`${target} already exists. Pass overwrite: true to replace it.`);

        const args = ['--init'];
        if (a.template) args.push('--template', nameOrPath(a.template));
        for (const p of a.templatePath ?? []) args.push('--template-path', abs(p));

        // The answers go through a private temp folder, never the document's.
        const tmp = a.answers ? fs.mkdtempSync(path.join(os.tmpdir(), 'platen-mcp-')) : null;
        try {
            if (tmp) {
                const answersFile = path.join(tmp, 'answers.json');
                fs.writeFileSync(answersFile, JSON.stringify(a.answers), { mode: 0o600 });
                args.push('--answers', answersFile);
            }
            const r = await run(args, { cwd: dir, timeoutMs: quickTimeoutMs, signal });
            if (failed(r)) return cliFailure('Creating the document', r);
            const body = r.stdout.replace(/^\s*\n/, '');

            // The CLI's atomic write: fsync'd, follows a symlink, temp file cleaned up on failure.
            opts.writeFile(target, body);
            return text({ created: target, bytes: Buffer.byteLength(body), template: a.template ?? null });
        } finally {
            if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
        }
    }));

    // ── lint_document ─────────────────────────────────────────────────────────
    server.registerTool('lint_document', {
        title: 'Lint document',
        description:
            'Check a document\'s structure without rendering or writing anything (the CLI\'s --lint): skipped heading ' +
            'levels, images without alt text, tables without a caption, links to missing anchors, links with no ' +
            'target or text. Returns one entry per finding with its rule, a message quoting the text, and the line ' +
            'to edit where it is known (counted from the first line of the file; for a finding in an included file, ' +
            'the line of the [!include], with include naming it). An empty list means the document is clean. ' +
            'Use it before an export, and after editing to confirm a finding is gone.',
        inputSchema: {
            path: docPath,
            skip: z.array(z.string().min(1)).optional()
                .describe('Rules to leave out, by the rule name a finding carries (--lint-skip).'),
        },
        outputSchema: {
            file: z.string(),
            findings: z.array(z.object({
                rule: z.string(), message: z.string(),
                line: z.number().int().optional(), include: z.string().optional(),
            })),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, guarded(async (a, signal) => {
        const refused = optionLike(a);
        if (refused) return refused;
        const file = existingDocument(a.path);
        const skip = a.skip?.length ? [`--lint-skip=${a.skip.join(',')}`] : [];
        const r = await run(['--lint', '--json', ...skip, file], { cwd: path.dirname(file), timeoutMs: quickTimeoutMs, signal });
        if (failed(r)) return cliFailure('Lint', r);
        return typed(parseJson(r.stdout) as Record<string, unknown>);
    }));

    // ── redline_document ──────────────────────────────────────────────────────
    server.registerTool('redline_document', {
        title: 'Redline document',
        description:
            'Export a Markdown document with what changed since an earlier version drawn on it (the CLI\'s --diff): ' +
            'insertions green and underlined, deletions struck through, change bars and a legend. ref is that earlier ' +
            'version: a git ref of the document\'s repository (HEAD~1, a tag, a commit) or a path to an older copy of ' +
            'the file. Writes <name>_Rev<revision>_redline.pdf / .html (without _Rev for a document with no revision) ' +
            'beside the document, or output, and never the ' +
            'source. Returns the files written, what it compared with, and how many blocks were added, removed and ' +
            'changed; all zero means nothing differs.',
        inputSchema: {
            path: docPath,
            ref: z.string().min(1)
                .describe('A git ref, or an older copy of the document (absolute, or relative to the server\'s working directory).'),
            mode, theme, themePath, output, pdfVariant,
            strict: z.boolean().optional().describe('Fail when the export raised any warning. The files are still written.'),
            overwrite: z.boolean().optional().describe('Replace an existing file at output. Default false.'),
        },
        outputSchema: {
            exported: z.boolean(),
            reason: z.string().optional(),
            outputs: z.array(z.object({ path: z.string(), written: z.boolean(), bytes: z.number().nullable() })).optional(),
            comparedWith: z.string().optional(),
            changes: z.object({ added: z.number(), removed: z.number(), changed: z.number() }).optional(),
            warnings: z.array(z.string()).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    }, guarded(async (a, signal) => {
        const refused = optionLike(a);
        if (refused) return refused;
        const file = existingDocument(a.path);
        const outputProblem = explicitOutputProblem(a, file);
        if (outputProblem) return failure(outputProblem);

        // The CLI runs in the document's folder, so an older copy named relative
        // to the server's folder goes as an absolute path. Anything else is a ref.
        const copy = abs(a.ref);
        const against = fs.existsSync(copy) && fs.statSync(copy).isFile() ? copy : a.ref;
        const written = await writeOutputs('Redline', [...renderArgs(a), `--diff=${against}`], file, a.strict, signal);
        if ('result' in written) return written.result;
        if ('nothing' in written) return typed({ exported: false, reason: written.nothing });
        return typed({
            exported: true, outputs: written.outputs, ...parseRedline(written.plan), warnings: written.warnings,
        });
    }));

    // ── scaffold_theme ────────────────────────────────────────────────────────
    server.registerTool('scaffold_theme', {
        title: 'Scaffold theme',
        description:
            'Create a new theme (brand package) folder to edit, copied from the built-in default theme (the CLI\'s ' +
            '--init-theme): manifest, CSS, cover template, logos, a sample document and a README that says what to ' +
            'change first. The folder name becomes the theme name (letters, digits, ".", "_", "-"). Its parent must ' +
            'exist and the folder must be new or empty; nothing is overwritten. Returns the files written. Use the ' +
            'folder as theme in export_document, or its parent as themePath.',
        inputSchema: {
            folder: z.string().min(1)
                .describe('The theme folder to create. Absolute, or relative to the server\'s working directory.'),
        },
        outputSchema: { theme: z.string(), directory: z.string(), files: z.array(z.string()) },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, guarded(async (a, signal) => {
        const refused = optionLike(a);
        if (refused) return refused;
        // As written, not resolved: the CLI takes the theme's name from the last
        // segment typed, and refuses one such as "..".
        const r = await run([`--init-theme=${a.folder}`], { cwd: baseDir, timeoutMs: quickTimeoutMs, signal });
        if (failed(r)) return cliFailure('Creating the theme', r);
        const directory = abs(a.folder);
        return typed({ theme: path.basename(directory), directory, files: filesUnder(directory) });
    }));

    // ── resources ─────────────────────────────────────────────────────────────
    server.registerResource('frontmatter-schema', 'platen://frontmatter-schema', {
        title: 'Frontmatter JSON Schema',
        description: 'JSON Schema of every frontmatter key platen-markdown-export reads.',
        mimeType: 'application/schema+json',
    }, async uri => {
        const r = await run(['--frontmatter-schema'], { cwd: baseDir, timeoutMs: quickTimeoutMs });
        if (failed(r)) throw new Error(`--frontmatter-schema failed: ${parseError(r.stderr)}`);
        return { contents: [{ uri: uri.href, mimeType: 'application/schema+json', text: JSON.stringify(parseJson(r.stdout), null, 2) }] };
    });

    return server;
}
