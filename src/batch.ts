/**
 * Batch input: several documents, or folders of them, exported in one run.
 *
 * Every document is exported by a CLI process of its own, started with the
 * run's own flags and that one document. An export keeps what it is doing in
 * module state (the active theme and its style overrides, the warning count
 * `--strict` judges, the CSS import map), so two exports overlapping in one
 * process would take each other's theme and answer for each other's warnings.
 * A process per document also means one that dies takes nothing with it.
 *
 * What a document gets is therefore exactly what it gets on its own: this
 * module decides which documents, how many at a time, and how the results read.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs   from 'fs';
import * as path from 'path';
import frontMatter from 'front-matter';
import { mapPool } from './concurrency';
import { CONFIG } from './config';
import { ExitError } from './errors';
import { reader } from './frontmatter';
import { log, logLine, relayStderr, warningCount } from './logger';

/** What `parseArgs` found when more than one document is asked for. */
export interface Batch {
    /** The files and folders named on the command line, as written. */
    inputs: string[];
    /** The run's flags without its inputs: what every document's own run is started with. */
    argv: string[];
}

// ── Reading the command line ──────────────────────────────────────────────────

function isDirectory(p: string): boolean {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

const isDocumentName = (p: string): boolean => /\.(md|html)$/i.test(p);

/**
 * Splits the positional arguments into a stylesheet and the inputs.
 *
 * `[stylesheet] <input>` is the older form, and it keeps its meaning: a first
 * positional that is neither a document nor a folder is the stylesheet (`none`
 * always is). `--input` overrides the positional inputs, as it always has.
 */
export function splitInputs(
    positional: readonly string[],
    named: readonly string[],
): { inputs: string[]; stylesheet: string | null } {
    const first = positional.length >= 2 ? positional[0] : null;
    if (named.length) return { inputs: [...named], stylesheet: first };
    if (first === null || (first !== 'none' && (isDocumentName(first) || isDirectory(first))))
        return { inputs: [...positional], stylesheet: null };
    return { inputs: positional.slice(1), stylesheet: first };
}

/** Whether these inputs make a batch. A folder does, however many documents it turns out to hold. */
export function isBatch(inputs: readonly string[]): boolean {
    return inputs.length > 1 || (inputs.length === 1 && isDirectory(inputs[0]));
}

/**
 * Refuses, with exit 2, what cannot mean anything for more than one document:
 * the flags in `clash`, and an input that is neither a document nor a folder
 * (`docs/*` also names the images), which would otherwise be read as HTML.
 */
export function assertBatchable(inputs: readonly string[], clash: readonly string[]): void {
    if (clash.length)
        throw new ExitError(
            `Error: ${clash.join(', ')} cannot be combined with more than one input ` +
            '(a folder counts as more than one); name a single document\n', 2);
    const stray = inputs.find(i => !isDocumentName(i) && !isDirectory(i));
    if (stray !== undefined)
        throw new ExitError(`Error: "${stray}" is not a .md or .html file, and not an existing folder\n`, 2);
}

// ── Finding the documents ─────────────────────────────────────────────────────

/**
 * Whether a document's own frontmatter sets a `Mode`, read the way the export
 * reads it: any key casing, an empty value counts as none. That is what tells a
 * document from a README lying beside it.
 *
 * Frontmatter that does not parse but has a `Mode:` line counts as well. The
 * export then fails on it by name, where skipping it would lose the document
 * from the run without a word.
 */
function declaresMode(text: string): boolean {
    try {
        const raw = reader(frontMatter(text).attributes)('Mode');
        return raw != null && String(raw).trim() !== '';
    } catch {
        const head = /^\uFEFF?---[^\n]*\n([\s\S]*?)\n(?:---|\.\.\.)/.exec(text)?.[1] ?? '';
        return /^mode[ \t]*:[ \t]*\S/im.test(head);
    }
}

/**
 * Every `.md` file below `folder` that declares a `Mode`, sorted by path.
 *
 * Hidden folders and `node_modules` are skipped, and a symlink to a folder is
 * not followed: a link back up the tree would never end.
 */
export function findDocuments(folder: string): string[] {
    const found: string[] = [];
    const pending = [folder];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (err) {
            log(`WARNING: Cannot read folder ${dir}, so its documents are not exported: ${(err as Error).message}`);
            continue;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.') && entry.name !== 'node_modules') pending.push(full);
                continue;
            }
            if (!entry.name.endsWith('.md') || isDirectory(full)) continue;
            let text: string;
            try { text = fs.readFileSync(full, 'utf8'); }
            catch (err) {
                log(`WARNING: Cannot read ${full}, so it is not exported: ${(err as Error).message}`);
                continue;
            }
            if (declaresMode(text)) found.push(full);
        }
    }
    return found.sort();
}

/** The documents the inputs name, each file once however often and however spelled it is named. */
function expandInputs(inputs: readonly string[]): string[] {
    const seen = new Set<string>();
    const documents: string[] = [];
    for (const input of inputs) {
        const folder = isDirectory(input);
        const files  = folder ? findDocuments(input) : [input];
        if (folder && files.length === 0) log(`WARNING: No .md file that declares a Mode in ${input}`);
        for (const file of files) {
            let id: string;
            try { id = fs.realpathSync(file); } catch { id = path.resolve(file); }   // missing: its own run reports it
            if (seen.has(id)) continue;
            seen.add(id);
            documents.push(file);
        }
    }
    return documents;
}

// ── Running them ──────────────────────────────────────────────────────────────

/** What one document's run came back with. */
export interface DocumentRun {
    code: number;
    out: string;
    err: string;
}

export interface BatchDeps {
    /** Runs the CLI with `argv`. Never rejects: a run that could not start is a failed run. */
    run?: (argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<DocumentRun>;
    /** Overrides `CONFIG.concurrency`. */
    limit?: number;
}

/** The compiled CLI, which sits beside this module in `dist/`. */
const CLI_ENTRY = path.join(__dirname, 'index.js');

/** Runs in flight, so an interrupted batch can take them down with it. */
const running = new Set<ChildProcess>();

/**
 * One document's run. There is no timeout here on purpose: the run bounds its
 * own network calls and renderers exactly as it does when started by hand, and
 * how long a document may take is not something this module can know.
 *
 * `process.execPath` with the inherited environment, `ELECTRON_RUN_AS_NODE`
 * included: under the VS Code extension that is what makes it Node.js.
 */
function runCli(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<DocumentRun> {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [CLI_ENTRY, ...argv],
                            { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        running.add(child);
        let out = '', err = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
        const settle = (code: number, extra = ''): void => {
            running.delete(child);
            resolve({ code, out, err: err + extra });
        };
        child.on('error', e => settle(1, `Could not start the export: ${e.message}\n`));
        child.on('close', (code, signal) =>
            settle(code ?? 1, code === null ? `The export was stopped by ${signal}\n` : ''));
    });
}

/** Stops the runs in flight when the batch itself is told to stop. */
function onInterrupt(signal: NodeJS.Signals): void {
    for (const child of running) child.kill(signal);
    process.exit(signal === 'SIGINT' ? 130 : 143);
}

/**
 * The exit code of a batch: the worst of its runs.
 *
 * Exit 6 is the mildest failure, whatever its number: that document was written
 * and `--strict` refuses it, where every other code means there is no document.
 * Between those, the highest number.
 */
export function worstExitCode(codes: readonly number[]): number {
    const failed = codes.filter(c => c !== 0 && c !== 6);
    if (failed.length) return Math.max(...failed);
    return codes.includes(6) ? 6 : 0;
}

/** A run's result lines (`✔ a_Rev1.pdf — 3 pages, 0.1 MB in 1.4 s`), without their mark. */
const resultsOf = (out: string): string[] =>
    out.split('\n').map(line => line.trim().replace(/^[✔✖]\s*/, '')).filter(Boolean);

/** The files a run wrote: its result lines name them, and they sit beside the document. */
function outputsOf(document: string, out: string): string[] {
    return resultsOf(out)
        .map(line => /^(.+?\.(?:pdf|html)) — /.exec(line)?.[1])
        .filter((name): name is string => name !== undefined)
        .map(name => path.join(path.dirname(path.resolve(document)), name));
}

export interface BatchOptions {
    strict: boolean;
    /** What the summary says was done to a document that went well: `exported` or `checked`. */
    verb: 'exported' | 'checked';
}

/**
 * Exports every document of `batch` through a bounded pool, prints one result
 * line per document as it finishes, then a summary.
 *
 * A document's warnings and errors go to stderr under its name. Its progress
 * lines are not shown: four documents' worth interleaved says nothing.
 *
 * @throws ExitError(3) when there is no document to export, or with the worst
 *         exit code of the runs when one of them failed.
 */
export async function runBatch(batch: Batch, opts: BatchOptions, deps: BatchDeps = {}): Promise<void> {
    const run       = deps.run ?? runCli;
    const budget    = deps.limit ?? CONFIG.concurrency;
    const documents = expandInputs(batch.inputs);
    if (documents.length === 0)
        throw new ExitError(
            `Error: nothing to export: no .md file that declares a Mode in ${batch.inputs.join(', ')}`, 3);

    // One render budget for the whole run: EXPORT_PDF_CONCURRENCY is documented
    // as the most diagrams and images rendered at once, and a pool of four
    // documents that each took all of it would be four times that.
    const width = Math.max(1, Math.min(budget, documents.length));
    const env   = { ...process.env, EXPORT_PDF_CONCURRENCY: String(Math.max(1, Math.floor(budget / width))) };
    const plural = `${documents.length} document${documents.length === 1 ? '' : 's'}`;
    log(`Batch: ${plural}, ${width} at a time`);

    process.on('SIGINT', onInterrupt).on('SIGTERM', onInterrupt);
    let runs: DocumentRun[];
    try {
        runs = await mapPool(documents, width, async document => {
            const result = await run([...batch.argv, '--quiet', '-i', document], env);
            report(document, result);
            return result;
        });
    } finally {
        process.off('SIGINT', onInterrupt).off('SIGTERM', onInterrupt);
    }

    const codes = runs.map(r => r.code);
    if (opts.verb === 'exported' && reportCollisions(documents, runs)) codes.push(2);

    const count = (matches: (r: DocumentRun) => boolean): number => runs.filter(matches).length;
    const failed = documents.filter((_, i) => runs[i].code !== 0 && runs[i].code !== 6);
    logLine(`${plural}: ` + ([
        [count(r => r.code === 0 && resultsOf(r.out).length > 0), opts.verb],
        [count(r => r.code === 6), 'refused by --strict'],
        [failed.length, 'failed'],
        [count(r => r.code === 0 && resultsOf(r.out).length === 0), 'with nothing to do'],
    ] as Array<[number, string]>).filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`).join(', '));

    // A folder that could not be read, or held nothing, is this run's own warning.
    if (opts.strict && warningCount() > 0) codes.push(6);
    const code = worstExitCode(codes);
    if (code !== 0)
        throw new ExitError(
            failed.length ? `Error: ${failed.length} of ${plural} failed: ${failed.join(', ')}`
            : code === 6  ? '--strict: warnings were raised, see above.'
            :               'Error: documents of this run wrote over each other, see above.', code);
}

/** One document's result line, after whatever its run had to say on stderr. */
function report(document: string, { code, out, err }: DocumentRun): void {
    if (err.trim()) relayStderr(`${document}:\n${err.trimEnd()}\n`);
    const results = resultsOf(out).join('; ');
    if (code === 0) logLine(results ? `✔ ${document}: ${results}` : `– ${document}: no Mode set, nothing exported`);
    else            logLine(`✖ ${document}: exit ${code}${results ? ` (${results})` : ''}`);
}

/**
 * Reports documents that wrote the same file (`spec_v1.md` and `spec_v2.md`
 * both export to `spec_Rev1.pdf`). On their own, the second replacing the first
 * is what a re-export does; in one run it means a document that reported
 * success is not there, so the run fails.
 */
function reportCollisions(documents: readonly string[], runs: readonly DocumentRun[]): boolean {
    const writers = new Map<string, string[]>();
    documents.forEach((document, i) => {
        for (const file of outputsOf(document, runs[i].out))
            writers.set(file, [...(writers.get(file) ?? []), document]);
    });
    const collisions = [...writers].filter(([, by]) => by.length > 1);
    for (const [file, by] of collisions)
        log(`WARNING: ${by.join(' and ')} wrote the same file, and only the last one written is left: ${file}`);
    return collisions.length > 0;
}
