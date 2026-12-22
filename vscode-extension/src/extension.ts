import * as vscode from 'vscode';
import { spawn, spawnSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    hasFrontmatter, frontmatterTemplate, MARKDOWN_ONLY_EXT,
    usableCandidate, quoteArg, EXIT_MESSAGES,
    buildCliArgs, type ExportSettings,
    themePathArgs, parseThemeList, themeLabel, type ThemeEntry,
    shouldExportOnSave, exportOnSaveReason,
    parseDocumentInfo, shouldPromptForReleaseNote,
    DEFAULT_INFOGRAPHIC_ICONS, WEAVEFOX_WARNING,
    parseSetupStatus, dependenciesWithoutNode, joinNames, dependencyPromptMessage,
    shouldAskAboutDependencies, nodeInstallFailure, installResultMessage, missingKey, type Dependency,
    mcpServerScript, mcpServerEnv,
    nodeRuntime, type NodeRuntime, needsHomebrewFirst, BREW_CANDIDATES,
    HOMEBREW_INSTALL_COMMAND, HOMEBREW_MISSING_MESSAGE,
    wantsCoverBuild, coverKey, frontmatterBlock, previewCoverArgs, parseCoverOutput, type CoverInputs,
} from './core';
import { loadPreviewKit, previewMarkdownItPlugin, type PreviewCover, type PreviewHost, type PreviewKit } from './preview';
import { newDocument, frontmatterWizard, type WizardHost } from './wizard';
import { registerFrontmatterCompletion, clearCompletionCache } from './completion';
import { registerLint } from './lint';

let output: vscode.OutputChannel;

const SUPPORTED_EXT = new Set(['.md', '.markdown', '.html', '.htm']);

/** Files currently being exported, keyed by fsPath — guards against overlapping
 * runs if the same document is saved again before the previous export finishes
 * (e.g. auto-save, or a quick edit-save-edit-save sequence). */
const exportsInFlight = new Set<string>();

/**
 * Pending debounced save-exports, keyed by fsPath.
 *
 * VS Code's auto-save fires on a delay while you type, so a burst of saves used
 * to mean a burst of exports — each one a WeasyPrint run and possibly a Chromium
 * launch. Coalescing them means the export tracks the pause in typing rather
 * than every keystroke flush.
 */
const pendingSaveExports = new Map<string, NodeJS.Timeout>();
const SAVE_DEBOUNCE_MS = 400;

/** Shared status-bar item — how a save-triggered export reports itself. */
let status: vscode.StatusBarItem;

/**
 * Every export process currently running.
 *
 * Tracked so `deactivate` can end them: the children are spawned detached (see
 * `killTree`), which is what lets us signal the whole tree — and also what would
 * otherwise let a WeasyPrint run outlive the window that started it.
 */
const running = new Set<ReturnType<typeof spawn>>();

/** What `activate` hands back to VS Code — the built-in preview reads `extendMarkdownIt`. */
export interface ExtensionApi {
    extendMarkdownIt(md: MarkdownIt): MarkdownIt;
}

type MarkdownIt = Parameters<ReturnType<typeof previewMarkdownItPlugin>>[0];

export function activate(context: vscode.ExtensionContext): ExtensionApi {
    output = vscode.window.createOutputChannel('Platen Markdown Export');
    context.subscriptions.push(output);

    status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    status.command = 'platenMarkdownExport.showOutput';
    status.text = STATUS_IDLE;
    context.subscriptions.push(
        status,
        vscode.commands.registerCommand('platenMarkdownExport.showOutput', () => output.show()),
    );

    const register = (id: string, mode: string | null) =>
        context.subscriptions.push(
            vscode.commands.registerCommand(id, (uri?: vscode.Uri) => runExport(context, uri, mode)),
        );

    register('platenMarkdownExport.export', null);
    register('platenMarkdownExport.exportPdf', 'pdf');
    register('platenMarkdownExport.exportHtml', 'html');
    register('platenMarkdownExport.exportBoth', 'pdf,html');

    // Cutting a release is its own command, because it is its own act: it
    // rewrites the document's revision history. No other path does it.
    context.subscriptions.push(
        vscode.commands.registerCommand('platenMarkdownExport.release',
            (uri?: vscode.Uri) => releaseDocument(context, uri)),
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('platenMarkdownExport.setup', () => offerDependencies(context, { ask: false })),
        vscode.commands.registerCommand('platenMarkdownExport.insertFrontmatter', (uri?: vscode.Uri) => insertFrontmatter(uri)),
        vscode.commands.registerCommand('platenMarkdownExport.newDocument', () => newDocument(wizardHost(context))),
        vscode.commands.registerCommand('platenMarkdownExport.frontmatterWizard',
            (uri?: vscode.Uri) => frontmatterWizard(wizardHost(context), uri)),
        vscode.commands.registerCommand('platenMarkdownExport.addThemeFolder', () => addThemeFolder(context)),
        vscode.commands.registerCommand('platenMarkdownExport.selectTheme', () => selectTheme(context)),
        vscode.commands.registerCommand('platenMarkdownExport.refreshPreviewThemes',
            () => refreshPreviewKit(context, { announce: true })),
        vscode.commands.registerCommand('platenMarkdownExport.setupMpePreview', () => setupMpePreview(context)),
    );

    // Key and value suggestions inside a document's frontmatter, from the CLI's
    // own --frontmatter-schema (completion.ts).
    context.subscriptions.push(registerFrontmatterCompletion({
        enabled: () => vscode.workspace.getConfiguration('platenMarkdownExport').get<boolean>('frontmatterCompletion') !== false,
        readSettings,
        resolveCli: (target) => resolveCli(context, target),
        queryCli,
        listThemes: (anchor) => listThemes(context, anchor),
    }));

    // The MCP server, offered to VS Code's MCP clients (Copilot agent mode and
    // others) with nothing to configure. Only where the editor has the API.
    // Guarded: a failure here (a policy that turns MCP off, an API change)
    // must not cost the user export-on-save and everything wired below it.
    try {
        registerMcpServer(context);
    } catch (err: unknown) {
        output.appendLine(`[mcp] not offered to VS Code: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Zero-config auto-export: saving a Markdown document that asked to be
    // exported runs the same export the "Export" command would, with no
    // task/keybinding setup required.
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument((doc) => {
            const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
            if (!cfg.get<boolean>('exportOnSave')) return;
            if (doc.uri.scheme !== 'file') return;
            if (!MARKDOWN_ONLY_EXT.has(path.extname(doc.uri.fsPath).toLowerCase())) return;

            // Only documents that declare a Mode. Without this, saving ANY .md
            // in the workspace — a README, a scratch note, a changelog — spawned
            // a Node process that read the file, resolved the theme and exited
            // with "Mode not set — nothing to do". The check is a regex over
            // text VS Code already has in memory, so it costs nothing.
            //
            // A mode configured in settings (or forced through extraArgs)
            // overrides the document, so those documents still export.
            // One predicate, shared with the status bar, so the indicator and
            // the behaviour cannot disagree.
            if (!shouldExportOnSave(doc.getText(), readSettings(),
                                    cfg.get<boolean>('exportOnSave') !== false)) return;

            scheduleSaveExport(context, doc.uri);
        }),
    );

    // The status item is the answer to "is this even on?" — see
    // `refreshStatusForActiveEditor`. Kept current as the editor, the document
    // and the settings change.
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(() => refreshStatusForActiveEditor()),
        vscode.workspace.onDidChangeTextDocument(e => {
            if (e.document === vscode.window.activeTextEditor?.document) refreshStatusForActiveEditor();
        }),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('platenMarkdownExport')) refreshStatusForActiveEditor();
            if (e.affectsConfiguration('platenMarkdownExport.infographicIcons')) void warnIfWeavefox();
            // Anything that changes which themes exist rebuilds the kit; the theme
            // and the switch itself only change what the next render picks.
            // The same settings decide which CLI answers --frontmatter-schema and
            // which themes --list-styles sees.
            if (['themePaths', 'cliPath', 'nodePath', 'env']
                .some(k => e.affectsConfiguration(`platenMarkdownExport.${k}`))) clearCompletionCache();
            if (['themePaths', 'cliPath', 'nodePath', 'env', 'preview.enabled']
                .some(k => e.affectsConfiguration(`platenMarkdownExport.${k}`))) {
                void refreshPreviewKit(context);
            } else if (e.affectsConfiguration('platenMarkdownExport.theme')) {
                void refreshMarkdownPreviews();
            }
            // Every input a cover is built from; rebuilt for the open documents.
            if (['themePaths', 'cliPath', 'nodePath', 'env', 'theme', 'preview.enabled', 'preview.cover',
                 'preview.coverRemoteImages'].some(k => e.affectsConfiguration(`platenMarkdownExport.${k}`))) {
                rebuildAllCovers(context);
            }
        }),
    );
    refreshStatusForActiveEditor();

    // The CLI's lint findings in the Problems panel.
    registerLint(context, {
        cli: (target) => {
            const cli = resolveCli(context, target);
            if (!cli) return { problem: 'the CLI that platenMarkdownExport.cliPath names does not exist' };
            return cliReady(cli) ? cli : { problem: 'Node.js was not found' };
        },
        capture: (command, args, cwd, timeoutMs) => captureCli(command, args, cwd, undefined, timeoutMs),
        log: (message) => output.appendLine(message),
    });

    // The closest thing to "on install": the extension API has no install hook,
    // so activation is the first moment any of this code runs.
    void offerDependencies(context, { ask: true });

    // The last session's kit serves the first preview straight away; a fresh one
    // replaces it in the background, since themes may have changed in between.
    previewKit = loadPreviewKit(previewKitDir(context));
    void refreshPreviewKit(context);

    // The cover at the top of the preview: built by the CLI from the editor's
    // text whenever the frontmatter changes, and whenever a file it read does.
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(doc => scheduleCover(context, doc)),
        vscode.workspace.onDidChangeTextDocument(e => scheduleCover(context, e.document)),
        vscode.workspace.onDidCloseTextDocument(doc => forgetCover(doc.uri.toString())),
        { dispose: () => { for (const id of [...covers.keys()]) forgetCover(id); } },
    );
    for (const doc of vscode.workspace.textDocuments) scheduleCover(context, doc);

    return {
        extendMarkdownIt(md: MarkdownIt): MarkdownIt {
            previewMarkdownItPlugin(previewHost)(md);
            return md;
        },
    };
}

// ── Theming the built-in Markdown preview ─────────────────────────────────────

/** The kit the preview plugin reads — null until one has been generated. */
let previewKit: PreviewKit | null = null;

/** The run in progress, and whether another was asked for while it ran. */
let previewKitRun: Promise<void> | null = null;
let previewKitAgain = false;

/**
 * What the preview plugin asks at render time, answered from the live settings.
 *
 * `theme` beats the document here because it does in an export: the extension
 * passes it as `--theme`.
 */
const previewHost: PreviewHost = {
    kit: () => previewKit,
    enabled: () => vscode.workspace.getConfiguration('platenMarkdownExport').get<boolean>('preview.enabled') !== false,
    forcedTheme: () => (vscode.workspace.getConfiguration('platenMarkdownExport').get<string>('theme') || '').trim() || null,
    envTheme: () => buildEnv().EXPORT_THEME ?? null,
    coverEnabled: () => coversOn(),
    cover: (document) => covers.get(document)?.entry ?? null,
    coverResolved: (source) => {
        const frontmatter = frontmatterBlock(source);
        if (frontmatter === null) return null;
        for (const state of covers.values()) {
            const entry = state.entry;
            if (state.frontmatter === frontmatter && entry && !('error' in entry)) {
                return { theme: entry.theme, style: entry.style };
            }
        }
        return null;
    },
};

// ── The cover in the preview ──────────────────────────────────────────────────

/** One document's cover: the last build, and the build that may be running. */
interface CoverState {
    /** The inputs the last finished build used; null forces the next one. */
    key: string | null;
    /** Shown until a newer build lands, so the cover does not blink while typing. */
    entry: PreviewCover | null;
    deps: string[];
    /** The frontmatter the entry was built from, for `coverResolved`. */
    frontmatter: string | null;
    running: boolean;
    again: boolean;
    timer?: NodeJS.Timeout;
}

/** By document URI. */
const covers = new Map<string, CoverState>();

/** One watcher per file a cover read, and the documents whose cover read it. */
const coverWatchers = new Map<string, { watcher: vscode.Disposable; documents: Set<string> }>();

/** Said once per session: a CLI from before `--preview-cover` shows no cover. */
let coverUnsupportedLogged = false;

function coversOn(): boolean {
    const config = vscode.workspace.getConfiguration('platenMarkdownExport');
    return config.get<boolean>('preview.enabled') !== false && config.get<boolean>('preview.cover') !== false;
}

function coverInputs(doc: vscode.TextDocument): CoverInputs {
    const config = vscode.workspace.getConfiguration('platenMarkdownExport');
    return {
        text: doc.getText(),
        forcedTheme: previewHost.forcedTheme(),
        envTheme: previewHost.envTheme(),
        themePaths: readSettings().themePaths ?? [],
        remoteImages: config.get<boolean>('preview.coverRemoteImages') !== false,
    };
}

/**
 * Schedules a cover build for a document whose cover inputs changed, debounced
 * so a burst of typing starts one process. `force` rebuilds with unchanged
 * inputs: a file the cover read has changed.
 */
function scheduleCover(context: vscode.ExtensionContext, doc: vscode.TextDocument, force = false): void {
    if (doc.languageId !== 'markdown' || doc.uri.scheme !== 'file') return;
    const id = doc.uri.toString();
    if (!coversOn() || !wantsCoverBuild(doc.getText())) {
        if (covers.has(id)) { forgetCover(id); void refreshMarkdownPreviews(); }
        return;
    }
    const state = covers.get(id) ?? { key: null, entry: null, deps: [], frontmatter: null, running: false, again: false };
    covers.set(id, state);
    if (force) state.key = null;
    else if (state.key === coverKey(coverInputs(doc))) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => void runCover(context, doc), 300);
}

function rebuildAllCovers(context: vscode.ExtensionContext): void {
    for (const doc of vscode.workspace.textDocuments) scheduleCover(context, doc, true);
    void refreshMarkdownPreviews();
}

/** At most one build per document; a change while it runs gets one more after it. */
async function runCover(context: vscode.ExtensionContext, doc: vscode.TextDocument): Promise<void> {
    const id = doc.uri.toString();
    const state = covers.get(id);
    if (!state) return;
    if (state.running) { state.again = true; return; }
    state.running = true;
    try {
        do {
            state.again = false;
            await buildCover(context, doc, state);
        } while (state.again && covers.get(id) === state);
    } finally {
        state.running = false;
    }
}

async function buildCover(context: vscode.ExtensionContext, doc: vscode.TextDocument, state: CoverState): Promise<void> {
    const inputs = coverInputs(doc);
    const key = coverKey(inputs);
    if (state.key === key) return;
    const cli = resolveCli(context, doc.uri);
    if (!cli) return;

    const cwd = (vscode.workspace.getWorkspaceFolder(doc.uri) ?? vscode.workspace.workspaceFolders?.[0])?.uri.fsPath;
    const { code, stdout, stderr } = await captureCli(cli.command,
        previewCoverArgs(cli.baseArgs, inputs, doc.uri.fsPath), cwd, inputs.text);
    const id = doc.uri.toString();
    if (covers.get(id) !== state) return; // closed, or the setting went off, meanwhile

    const name = path.basename(doc.uri.fsPath);
    const outcome = parseCoverOutput(code, stdout, stderr);
    state.key = key;
    state.frontmatter = frontmatterBlock(inputs.text);
    if (outcome.ok) {
        const { theme, style, html, css, deps } = outcome.cover;
        state.entry = { theme, style, html, css };
        watchCoverDeps(context, id, deps);
        // Warnings and notices: a cover image that could not be read, say.
        if (stderr.trim()) output.appendLine(`[cover] ${name}:\n${stderr.trim()}`);
    } else if (outcome.unsupported) {
        state.entry = null;
        if (!coverUnsupportedLogged) {
            coverUnsupportedLogged = true;
            output.appendLine(`[cover] This CLI cannot build preview covers (${outcome.reason}); update it to show the cover.`);
        }
    } else {
        state.entry = { error: outcome.reason };
        output.appendLine(`[cover] ${name}: could not build the cover.\n${(stderr || stdout).trim()}`);
    }
    await refreshMarkdownPreviews();
}

/** Points the file watchers at what this document's cover read last. */
function watchCoverDeps(context: vscode.ExtensionContext, id: string, deps: readonly string[]): void {
    const state = covers.get(id);
    if (!state) return;
    for (const dep of state.deps) unwatchCoverDep(dep, id);
    state.deps = [...deps];
    for (const dep of deps) {
        let entry = coverWatchers.get(dep);
        if (!entry) {
            const watcher = vscode.workspace.createFileSystemWatcher(
                new vscode.RelativePattern(vscode.Uri.file(path.dirname(dep)), path.basename(dep)));
            const documents = new Set<string>();
            const changed = () => {
                for (const doc of vscode.workspace.textDocuments) {
                    if (documents.has(doc.uri.toString())) scheduleCover(context, doc, true);
                }
            };
            watcher.onDidChange(changed);
            watcher.onDidCreate(changed);
            watcher.onDidDelete(changed);
            entry = { watcher, documents };
            coverWatchers.set(dep, entry);
        }
        entry.documents.add(id);
    }
}

function unwatchCoverDep(dep: string, id: string): void {
    const entry = coverWatchers.get(dep);
    if (!entry) return;
    entry.documents.delete(id);
    if (entry.documents.size === 0) {
        entry.watcher.dispose();
        coverWatchers.delete(dep);
    }
}

function forgetCover(id: string): void {
    const state = covers.get(id);
    if (!state) return;
    clearTimeout(state.timer);
    for (const dep of state.deps) unwatchCoverDep(dep, id);
    covers.delete(id);
}

/** What the new-document and frontmatter wizards (wizard.ts) need from the extension. */
function wizardHost(context: vscode.ExtensionContext): WizardHost {
    return {
        readSettings,
        resolveTarget,
        resolveCli: (target) => resolveCli(context, target),
        ensureCliRunnable: (cli) => ensureCliRunnable(context, cli, { manual: true }),
        listThemes: (anchor) => listThemes(context, anchor),
        queryCli,
    };
}

/** Per-machine, outside every workspace: the kit is generated, never edited. */
function previewKitDir(context: vscode.ExtensionContext): string {
    return path.join(context.globalStorageUri.fsPath, 'preview-kit');
}

/** Re-renders open Markdown previews, dropping VS Code's cached tokens. */
async function refreshMarkdownPreviews(): Promise<void> {
    try {
        await vscode.commands.executeCommand('markdown.preview.refresh');
    } catch {
        // The built-in Markdown extension is disabled — there is nothing to refresh.
    }
}

/**
 * Asks the CLI to rebuild the preview kit, then reloads it and refreshes previews.
 *
 * Runs on activation and whenever a setting that decides which themes exist
 * changes. Concurrent requests collapse into one follow-up run, so typing a theme
 * path into settings does not queue a CLI process per keystroke.
 *
 * Quiet unless `announce` (the command): an older CLI without `--preview-kit`, or
 * none at all, just leaves the preview unthemed, with the reason in the log.
 */
async function refreshPreviewKit(context: vscode.ExtensionContext, opts: { announce?: boolean } = {}): Promise<void> {
    if (previewKitRun) {
        previewKitAgain = true;
        return previewKitRun;
    }
    previewKitRun = (async () => {
        do {
            previewKitAgain = false;
            await buildPreviewKit(context, opts.announce === true);
        } while (previewKitAgain);
    })();
    try {
        await previewKitRun;
    } finally {
        previewKitRun = null;
    }
}

async function buildPreviewKit(context: vscode.ExtensionContext, announce: boolean): Promise<void> {
    if (!previewHost.enabled()) {
        if (announce) {
            vscode.window.showInformationMessage(
                'Platen Markdown Export: preview theming is off (platenMarkdownExport.preview.enabled).');
        }
        await refreshMarkdownPreviews();
        return;
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    const anchor = folder?.uri ?? vscode.Uri.file(context.extensionPath);
    const cli = resolveCli(context, anchor);
    if (!cli) {
        output.appendLine('[preview] No CLI found — the Markdown preview stays unthemed.');
        return;
    }

    const dir = previewKitDir(context);
    fs.mkdirSync(dir, { recursive: true });
    // The workspace as cwd, so a platen-markdown-export.json there adds its themes
    // exactly as it does for an export run from that folder.
    const result = await captureCli(cli.command,
        [...cli.baseArgs, ...themePathArgs(readSettings().themePaths), '--preview-kit', dir],
        folder?.uri.fsPath);

    if (result.code !== 0) {
        const reason = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
        output.appendLine(`[preview] Could not build the preview kit: ${reason}`);
        if (announce) {
            vscode.window.showWarningMessage(`Platen Markdown Export: could not build preview themes — ${reason}`);
        }
        return;
    }

    previewKit = loadPreviewKit(dir);
    output.appendLine(`[preview] ${result.stdout.trim()}`);
    if (announce) {
        vscode.window.showInformationMessage(`Platen Markdown Export: ${result.stdout.trim()}`);
    }
    await refreshMarkdownPreviews();
}

/**
 * Writes `.crossnote/parser.js` so Markdown Preview Enhanced themes this
 * workspace's export documents too.
 *
 * A command, never automatic: it writes into the workspace, where a person may
 * have hooks of their own — which the CLI refuses to replace, and whose refusal
 * is shown here rather than buried in the log.
 */
async function setupMpePreview(context: vscode.ExtensionContext): Promise<void> {
    const active = vscode.window.activeTextEditor?.document.uri;
    const folder = (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage('Platen Markdown Export: open a folder first — MPE reads its parser from the workspace.');
        return;
    }
    const cli = resolveCli(context, folder.uri);
    if (!cli) {
        vscode.window.showErrorMessage('Platen Markdown Export: CLI not found. Check "platenMarkdownExport.cliPath".');
        return;
    }

    const settings = readSettings();
    const theme = (settings.theme || '').trim();
    const result = await captureCli(cli.command, [
        ...cli.baseArgs, ...themePathArgs(settings.themePaths),
        ...(theme ? ['--theme', theme] : []),
        '--preview-kit', path.join(folder.uri.fsPath, '.crossnote'), '--preview-format', 'mpe',
    ], folder.uri.fsPath);

    if (result.code !== 0) {
        const reason = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
        vscode.window.showErrorMessage(`Platen Markdown Export: ${reason}`);
        return;
    }
    output.appendLine(`[preview] ${result.stdout.trim()}`);

    const mpe = vscode.workspace.getConfiguration('markdown-preview-enhanced', folder.uri);
    if (mpe.get<string>('previewTheme') === 'none.css') {
        vscode.window.showInformationMessage(
            'Platen Markdown Export: Markdown Preview Enhanced now previews export documents in their theme. ' +
            'Refresh an open MPE preview to see it.');
        return;
    }
    const choice = await vscode.window.showInformationMessage(
        'Platen Markdown Export: Markdown Preview Enhanced parser written. Its own preview theme still ' +
        'styles the page underneath — switch this workspace to "none.css" so only your theme shows?',
        'Use none.css', 'Leave it');
    if (choice === 'Use none.css') {
        await mpe.update('previewTheme', 'none.css', vscode.ConfigurationTarget.Workspace);
    }
}

/**
 * Shows what saving the active document will do.
 *
 * Export on save is silent by design — it runs on every ⌘S and a notification
 * each time would be unbearable — but silence and "not working" look identical,
 * and that is exactly how it was reported. A document whose output filename had
 * just changed (a release renames `_Rev4` to `_Rev5`) looked like a feature that
 * had stopped firing, with nothing anywhere to say otherwise.
 *
 * So the indicator is present whenever a Markdown document is open, says whether
 * a save will export it, and says why not when it will not. Non-Markdown
 * documents hide it entirely: it has nothing to report about them.
 */
function refreshStatusForActiveEditor(): void {
    // Never over a run in progress — that reporter owns the item until it ends.
    if (activeStatusRuns > 0 || statusHideTimer) { return; }

    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.uri.scheme !== 'file'
        || !MARKDOWN_ONLY_EXT.has(path.extname(doc.uri.fsPath).toLowerCase())) {
        status.hide();
        return;
    }

    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const enabled = cfg.get<boolean>('exportOnSave') !== false;
    const reason = exportOnSaveReason(doc.getText(), readSettings(), enabled);

    status.text    = reason ? `$(circle-slash) ${STATUS_LABEL}` : `$(file-pdf) ${STATUS_LABEL}`;
    status.tooltip = reason
        ? `${reason}. Click to show the output log.`
        : 'Saving this document exports it. Click to show the output log.';
    status.show();
}

export function deactivate(): void {
    for (const timer of pendingSaveExports.values()) { clearTimeout(timer); }
    pendingSaveExports.clear();
    // The status bar's own pending hide, so it cannot fire against a disposed item.
    if (statusHideTimer) { clearTimeout(statusHideTimer); statusHideTimer = undefined; }
    activeStatusRuns = 0;
    lastFailureCode.clear();
    // Detached children survive the extension host on their own, so an export
    // running when the window closes would keep WeasyPrint and Chromium going.
    for (const child of running) { killTree(child); }
    running.clear();
}

/**
 * Queues a save-triggered export, collapsing a burst of saves into one run.
 *
 * While an export for the same file is still running the timer is simply set
 * again, so the newest content is exported once the current run finishes rather
 * than the save being dropped with a "save again" note.
 */
function scheduleSaveExport(context: vscode.ExtensionContext, uri: vscode.Uri): void {
    const key = uri.fsPath;

    const existing = pendingSaveExports.get(key);
    if (existing) { clearTimeout(existing); }

    pendingSaveExports.set(key, setTimeout(() => {
        pendingSaveExports.delete(key);
        if (exportsInFlight.has(key)) {
            scheduleSaveExport(context, uri);   // retry once the in-flight run is done
            return;
        }
        void runExport(context, uri, null, { auto: true });
    }, SAVE_DEBOUNCE_MS));
}

/**
 * The extension's settings as plain data.
 *
 * The one place that reads `vscode.workspace.getConfiguration`, so everything
 * downstream of it is testable outside the editor host — see `core.ts`.
 */
function readSettings(): ExportSettings {
    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    return {
        theme:           cfg.get<string>('theme'),
        mode:            cfg.get<string>('mode'),
        stylesheet:      cfg.get<string>('stylesheet'),
        dpi:             cfg.get<number>('dpi'),
        openAfterExport: cfg.get<boolean>('openAfterExport'),
        noBump:          cfg.get<boolean>('noBump'),
        quiet:           cfg.get<boolean>('quiet'),
        strict:          cfg.get<boolean>('strict'),
        extraArgs:       cfg.get<string[]>('extraArgs'),
        themePaths:      cfg.get<string[]>('themePaths'),
        defaultAuthor:   cfg.get<string>('defaultAuthor'),
        infographicIcons: cfg.get<string>('infographicIcons'),
    };
}

/**
 * Warns, once per change, when infographic icons have just been switched to
 * WeaveFox — and offers the way back. The setting is machine-scoped, so the
 * change was made by this user, in their own settings; the point is that they
 * make it knowing where the data goes.
 */
async function warnIfWeavefox(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    if (cfg.get<string>('infographicIcons') !== 'weavefox') return;
    const back = 'Switch back to Iconify';
    const choice = await vscode.window.showWarningMessage(WEAVEFOX_WARNING, back, 'Keep WeaveFox');
    if (choice === back) {
        await cfg.update('infographicIcons', DEFAULT_INFOGRAPHIC_ICONS, vscode.ConfigurationTarget.Global);
    }
}

/** Resolve the markdown/html file to export from the command argument or active editor. */
function resolveTarget(uri?: vscode.Uri): vscode.Uri | undefined {
    if (uri && uri.scheme === 'file') {
        return uri;
    }
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.uri.scheme === 'file') {
        return editor.document.uri;
    }
    return undefined;
}

/**
 * Resolve how to invoke the CLI. Returns the command and the leading args
 * (e.g. ['/path/to/node', '/path/to/dist/index.js'] or ['platen-markdown-export']).
 */
function resolveCli(context: vscode.ExtensionContext, target: vscode.Uri): { command: string; baseArgs: string[] } | undefined {
    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const nodePath = cliRuntime().command;
    const configured = (cfg.get<string>('cliPath') || '').trim();

    const isJs = (p: string) => p.toLowerCase().endsWith('.js');
    const asNode = (p: string) => ({ command: nodePath, baseArgs: [p] });

    // 1. Explicit setting. Machine-scoped, so this is the user's own choice and
    // is taken at face value — the identity check below is for paths nobody named.
    if (configured) {
        if (!fs.existsSync(configured)) {
            return undefined; // surfaced to caller as a clear error below
        }
        return isJs(configured) ? asNode(configured) : { command: configured, baseArgs: [] };
    }

    // 2. Workspace dist/index.js (the folder that owns the target, else the first
    // folder) — but only when its manifest says it is this tool. See isOwnCli.
    const folder = vscode.workspace.getWorkspaceFolder(target) ?? vscode.workspace.workspaceFolders?.[0];
    if (folder) {
        const candidate = path.join(folder.uri.fsPath, 'dist', 'index.js');
        if (usableCandidate(candidate)) {
            return asNode(candidate);
        }
    }

    // 3. CLI bundled INSIDE the packaged extension (bundled/dist + bundled/node_modules +
    // bundled/themes, produced by `npm run bundle`) — the normal path for an end user who
    // just installed the .vsix, with nothing else to build or configure.
    const packaged = path.join(context.extensionPath, 'bundled', 'dist', 'index.js');
    if (usableCandidate(packaged)) {
        return asNode(packaged);
    }

    // 3b. Dev fallback: running the extension straight from the repo (F5) without having
    // run the bundle script yet — repo layout is <repo>/vscode-extension + <repo>/dist.
    const bundled = path.join(context.extensionPath, '..', 'dist', 'index.js');
    if (usableCandidate(bundled)) {
        return asNode(bundled);
    }

    // 4. Global binary on PATH.
    return { command: 'platen-markdown-export', baseArgs: [] };
}


/** Whether VS Code's binary really runs as Node.js; asked once per session. */
let hostRuntimeWorks: boolean | undefined;

/**
 * Asks VS Code's binary for its Node.js version with `ELECTRON_RUN_AS_NODE` set.
 *
 * An editor built with Electron's RunAsNode fuse off ignores the variable, and
 * every export would then start the editor itself instead of the CLI. Only the
 * expected version back counts as working.
 */
function probeHostRuntime(): boolean {
    try {
        const result = spawnSync(process.execPath, ['-p', 'process.versions.node'], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            encoding: 'utf8', timeout: 10_000, windowsHide: true,
        });
        return result.status === 0 && result.stdout.trim() === process.versions.node;
    } catch {
        return false;
    }
}

/** The Node.js a `.js` CLI runs on: `nodePath` when set, else VS Code's own (see `nodeRuntime`). */
function cliRuntime(): NodeRuntime {
    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const runtime = nodeRuntime(cfg.get<string>('nodePath'),
        { execPath: process.execPath, nodeVersion: process.versions.node });
    if (!runtime.host) { return runtime; }
    if (hostRuntimeWorks === undefined) {
        hostRuntimeWorks = probeHostRuntime();
        if (!hostRuntimeWorks) {
            output.appendLine(`[runtime] ${process.execPath} does not run as Node.js; using node on PATH instead.`);
        }
    }
    return hostRuntimeWorks ? runtime : { command: 'node', env: {}, host: false };
}

/**
 * The environment for a child process. Pass the command being started: when it
 * is VS Code's own runtime, it also gets `ELECTRON_RUN_AS_NODE`, without which
 * it would start as an Electron app instead of running the CLI.
 */
function buildEnv(command?: string): NodeJS.ProcessEnv {
    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const extra = cfg.get<Record<string, string>>('env') ?? {};
    const runtime = cliRuntime();
    const runtimeEnv = command !== undefined && command === runtime.command ? runtime.env : {};
    return { ...process.env, ...extra, ...runtimeEnv };
}

async function runExport(
    context: vscode.ExtensionContext,
    uri: vscode.Uri | undefined,
    mode: string | null,
    opts: { auto?: boolean; release?: boolean; releaseNote?: string | null } = {},
): Promise<void> {
    const target = resolveTarget(uri);
    if (!target) {
        vscode.window.showErrorMessage('Platen Markdown Export: no Markdown/HTML file is selected or active.');
        return;
    }
    if (!SUPPORTED_EXT.has(path.extname(target.fsPath).toLowerCase())) {
        vscode.window.showErrorMessage(`Platen Markdown Export: "${path.basename(target.fsPath)}" is not a .md or .html file.`);
        return;
    }

    const cli = resolveCli(context, target);
    if (!cli) {
        const choice = await vscode.window.showErrorMessage(
            'Platen Markdown Export: the configured platenMarkdownExport.cliPath does not exist.',
            'Open Settings',
        );
        if (choice === 'Open Settings') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'platenMarkdownExport.cliPath');
        }
        return;
    }
    if (!(await ensureCliRunnable(context, cli, { manual: opts.auto !== true }))) {
        return;
    }

    const args = [...cli.baseArgs,
                  ...buildCliArgs(readSettings(), mode, target.fsPath, opts.release === true, opts.releaseNote)];
    exportsInFlight.add(target.fsPath);
    try {
        await runCli(cli.command, args, `Exporting ${path.basename(target.fsPath)}`,
                     path.dirname(target.fsPath),
                     { quiet: opts.auto === true, repeatKey: target.fsPath });
    } finally {
        exportsInFlight.delete(target.fsPath);
    }
}

// ── Runtime dependencies ──────────────────────────────────────────────────────
//
// Node.js, WeasyPrint, Chromium and draw.io cannot ship inside the .vsix: one is
// a JS runtime, one a Python package with native libraries, and the other two
// are applications. So the extension offers to install them — with ONE question
// that names everything missing, and ONE install that does all of it, Node.js
// first because the rest is installed by a CLI that runs on it.
//
// What is missing comes from the CLI (`--check-setup --json`), the same code
// `--setup` uses to decide what to install, so the question cannot name
// something the install then skips. An older CLI refuses that flag, and the
// extension then asks nothing rather than guess.

const DECLINED_DEPENDENCIES_KEY = 'platenMarkdownExport.declinedDependencies';

/**
 * The missing sets already asked about this session, so "Not now" is not asked
 * again — keyed by the set rather than a single flag, because what is missing
 * can change within a session (an install that half worked, a playwright upgrade
 * orphaning the browser), and that is worth asking about.
 */
const askedSets = new Set<string>();

/**
 * The missing sets whose question is on screen right now, unanswered.
 *
 * A caller never awaits someone else's question. Sharing that promise meant an
 * export started while the question was up waited on a notification nobody had
 * clicked yet — indefinitely, since a notification with buttons waits for an
 * answer. It showed up as a CI run whose extension-host tests hung for six hours
 * against the question activation had raised on a runner with none of the
 * dependencies installed.
 *
 * Tracked per set rather than as one flag, because one flag blocked too much:
 * a question hides itself in the notification centre after a few seconds and
 * stays pending until dismissed, so an ignored activation question left the
 * Install Dependencies command, and an export that found Node.js missing, doing
 * nothing — silently — for the rest of the session.
 */
const questionsOnScreen = new Set<string>();

/** Whether an install is running; a second one would race it. */
let installInFlight = false;

/** Installs finished this session, so a stale question's "Install" does not repeat one. */
let installsCompleted = 0;

interface DependencyOutcome {
    /** Whether the CLI can run now. */
    ready: boolean;
    /** Whether this call showed the question, so a caller does not follow it with a second message. */
    prompted: boolean;
}

type ResolvedCli = { command: string; baseArgs: string[] };

/** Whether this CLI runs on Node.js (a `.js` entry point) rather than being a binary on PATH. */
function cliUsesNode(cli: ResolvedCli): boolean {
    return cli.baseArgs[0]?.toLowerCase().endsWith('.js') ?? false;
}

function cliReady(cli: ResolvedCli): boolean {
    if (!cliUsesNode(cli)) { return true; }
    const runtime = cliRuntime();
    // VS Code's own runtime is the process running this code: it is there.
    if (runtime.host && cli.command === runtime.command) { return true; }
    return isNodeAvailable(cli.command);
}

/**
 * Checks the runtime dependencies and installs whatever is missing.
 *
 * `ask: true` — activation, or an action that found Node.js missing — shows the
 * one question first, unless it was already shown this session or the user
 * declined everything that is missing. `ask: false` is the Install Dependencies
 * command and button: the user has already asked, so it installs straight away.
 */
async function offerDependencies(
    context: vscode.ExtensionContext,
    opts: { ask: boolean },
): Promise<DependencyOutcome> {
    // An install already has a progress notification up; a second would race it.
    if (installInFlight) { return { ready: false, prompted: true }; }
    return resolveDependencies(context, opts);
}

async function resolveDependencies(context: vscode.ExtensionContext, opts: { ask: boolean }): Promise<DependencyOutcome> {
    const anchor = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(context.extensionPath);
    const cli = resolveCli(context, anchor);
    if (!cli) {
        if (!opts.ask) {
            vscode.window.showErrorMessage('Platen Markdown Export: the configured platenMarkdownExport.cliPath does not exist.');
        }
        return { ready: false, prompted: false };
    }

    let dependencies: Dependency[] = [];
    try {
        dependencies = await checkDependencies(cli);
    } catch (err) {
        output.appendLine(`[dependency check failed] ${(err as Error).message}`);
    }
    const missing = dependencies.filter(d => !d.installed);

    if (opts.ask) {
        const key = missingKey(missing);
        // This very question is on screen: it already says what this caller
        // would, so say nothing more — and do not wait for its answer.
        if (missing.length && questionsOnScreen.has(key)) { return { ready: false, prompted: true }; }
        if (!missing.length || askedSets.has(key)) { return { ready: cliReady(cli), prompted: false }; }
        const declined = context.globalState.get<string[]>(DECLINED_DEPENDENCIES_KEY, []);
        if (!shouldAskAboutDependencies(missing, declined)) { return { ready: cliReady(cli), prompted: false }; }

        askedSets.add(key);
        questionsOnScreen.add(key);
        const installsBefore = installsCompleted;
        let choice: string | undefined;
        try {
            choice = await vscode.window.showInformationMessage(
                dependencyPromptMessage(missing), 'Install', 'Not now', "Don't ask again");
        } finally {
            questionsOnScreen.delete(key);
        }
        if (choice === "Don't ask again") {
            await context.globalState.update(DECLINED_DEPENDENCIES_KEY,
                [...new Set([...declined, ...missing.map(d => d.id)])]);
        }
        if (choice !== 'Install') { return { ready: cliReady(cli), prompted: true }; }
        // Answered late, after Install Dependencies already ran (or is running):
        // that install acted on a fresher check than this question did.
        if (installInFlight || installsCompleted !== installsBefore) { return { ready: cliReady(cli), prompted: true }; }
    } else if (dependencies.length && !missing.length) {
        vscode.window.showInformationMessage('Platen Markdown Export: everything it needs is already installed.');
        return { ready: true, prompted: false };
    }

    // An empty list is a CLI that could not say what is missing — an older one.
    // Only the explicit command gets this far with it, and then `--setup` decides.
    installInFlight = true;
    try {
        await installDependencies(cli, missing, dependencies.length === 0);
    } finally {
        installInFlight = false;
        installsCompleted++;
    }
    return { ready: cliReady(cli), prompted: opts.ask };
}

/** Every dependency and whether it is installed. Empty when the CLI cannot say. */
async function checkDependencies(cli: ResolvedCli): Promise<Dependency[]> {
    if (!cliReady(cli)) {
        return dependenciesWithoutNode(findWithoutNode(cli.baseArgs[0]));
    }
    const stdout = await queryCli(cli.command, [...cli.baseArgs, '--check-setup', '--json']);
    return (stdout !== null ? parseSetupStatus(stdout) : null) ?? [];
}

/**
 * WeasyPrint and draw.io, found by the CLI's own modules loaded in-process — for
 * when Node.js is missing, so the CLI cannot be run to ask.
 */
function findWithoutNode(distIndex: string): { weasyprint: boolean; drawio: boolean } {
    const found = (file: string, fn: string): boolean => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const mod = require(path.join(path.dirname(distIndex), file)) as Record<string, (() => string | null) | undefined>;
            return Boolean(mod[fn]?.());
        } catch {
            return false;
        }
    };
    return { weasyprint: found('bootstrap.js', 'findWeasyprint'), drawio: found('drawio.js', 'findDrawioCli') };
}

/**
 * Installs everything in `missing` under one progress notification, then says
 * once how it went. `blind` is a CLI that could not report what is missing, so
 * `--setup` runs and decides for itself.
 */
async function installDependencies(cli: ResolvedCli, missing: readonly Dependency[], blind: boolean): Promise<void> {
    const node = missing.find(d => d.id === 'node');
    const rest = missing.filter(d => d.id !== 'node');
    const failed: string[] = [];
    let nodeFailed = false;
    let homebrewMissing = false;

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Platen Markdown Export', cancellable: false },
        async (progress) => {
            if (node) {
                progress.report({ message: 'installing Node.js…' });
                if (!(await installNodeForPlatform())) { nodeFailed = true; return; }
            }
            if (!rest.length && !blind) { return; }

            const brewFound = BREW_CANDIDATES.some(p => fs.existsSync(p));
            // A CLI that could not report still ships the module that finds
            // WeasyPrint, so a WeasyPrint from MacPorts or conda is not stopped.
            const weasyprintMissing = blind
                ? (cliUsesNode(cli) ? !findWithoutNode(cli.baseArgs[0]).weasyprint : null)
                : rest.some(d => d.id === 'weasyprint');
            if (needsHomebrewFirst(process.platform, brewFound, weasyprintMissing)) {
                output.appendLine(`\n[install skipped] ${HOMEBREW_MISSING_MESSAGE}`);
                homebrewMissing = true;
                return;
            }

            progress.report({ message: `installing ${blind ? 'runtime dependencies' : joinNames(rest.map(d => d.name))}…` });
            const exitedCleanly = await runStreamed(cli.command, [...cli.baseArgs, '--setup']);
            if (blind) {
                if (!exitedCleanly) { failed.push('the runtime dependencies'); }
                return;
            }

            // `--setup` warns rather than fails when one part cannot be installed,
            // so its exit code says little. Asking again says what is still missing.
            const after = parseSetupStatus(
                (await queryCli(cli.command, [...cli.baseArgs, '--check-setup', '--json'])) ?? '');
            for (const d of rest) {
                if (after?.find(a => a.id === d.id)?.installed !== true) { failed.push(d.name); }
            }
        },
    );

    // Not awaited: the result is information, and holding the install open until
    // someone dismisses it would stall an export waiting on this install.
    if (nodeFailed) {
        const { message, command } = nodeInstallFailure(process.platform);
        void vscode.window.showErrorMessage(message, ...(command ? ['Copy Command'] : []), 'Show Output')
            .then(async (choice) => {
                if (choice === 'Copy Command' && command) { await vscode.env.clipboard.writeText(command); }
                if (choice === 'Show Output') { output.show(); }
            });
        return;
    }

    if (homebrewMissing) {
        void vscode.window.showErrorMessage(HOMEBREW_MISSING_MESSAGE, 'Install Homebrew in Terminal', 'Show Output')
            .then((choice) => {
                if (choice === 'Install Homebrew in Terminal') { openHomebrewInstaller(); }
                if (choice === 'Show Output') { output.show(); }
            });
        return;
    }

    const installed = blind ? [] : missing.filter(d => !failed.includes(d.name)).map(d => d.name);
    if (failed.length) {
        void vscode.window.showErrorMessage(installResultMessage(installed, failed), 'Show Output')
            .then((choice) => { if (choice === 'Show Output') { output.show(); } });
    } else {
        void vscode.window.showInformationMessage(installResultMessage(installed, []));
    }
}

/**
 * Opens a terminal with Homebrew's installer typed in but not run.
 *
 * The installer asks for the Mac password, which only a real terminal can do,
 * and it runs a script from the internet: the user reads it and presses Enter.
 */
function openHomebrewInstaller(): void {
    const terminal = vscode.window.createTerminal('Install Homebrew');
    terminal.show();
    terminal.sendText(HOMEBREW_INSTALL_COMMAND, false);
}

/**
 * Whether the CLI can run, offering the dependency install when Node.js is
 * missing. A manual action that still cannot run says why — unless the question
 * was just on screen, which already did. A save stays quiet.
 */
async function ensureCliRunnable(
    context: vscode.ExtensionContext,
    cli: ResolvedCli,
    opts: { manual: boolean },
): Promise<boolean> {
    if (cliReady(cli)) { return true; }
    const { ready, prompted } = await offerDependencies(context, { ask: true });
    if (!ready && opts.manual && !prompted) {
        void vscode.window.showErrorMessage('Platen Markdown Export needs Node.js to run.', 'Install Dependencies')
            .then((choice) => {
                if (choice === 'Install Dependencies') { void vscode.commands.executeCommand('platenMarkdownExport.setup'); }
            });
    }
    return ready;
}

// ── Node.js discovery + install ──────────────────────────────────────────────
//
// Only reached when VS Code's own runtime cannot run the CLI (VS Code older
// than 1.90) or a `nodePath` the user set does not start: otherwise
// `cliRuntime()` answers with VS Code's runtime and nothing is installed. These run inside `installDependencies`' progress notification and report
// through its single result message, so none of them shows anything itself.

function isNodeAvailable(nodePath: string): boolean {
    try {
        const result = spawnSync(nodePath, ['--version'], { stdio: 'ignore', env: buildEnv(nodePath) });
        return result.error === undefined && result.status === 0;
    } catch {
        return false;
    }
}

/** Runs a command with its output streamed to the output channel. Resolves whether it exited 0. */
function runStreamed(command: string, args: string[]): Promise<boolean> {
    output.appendLine('');
    output.appendLine(`$ ${command} ${args.map(quoteArg).join(' ')}`);
    return new Promise<boolean>((resolve) => {
        const child = spawn(command, args, { env: buildEnv(command) });
        child.stdout?.on('data', (d: Buffer) => output.append(d.toString()));
        child.stderr?.on('data', (d: Buffer) => output.append(d.toString()));
        child.on('error', (err) => {
            output.appendLine(`\n[install error] ${err.message}`);
            resolve(false);
        });
        child.on('close', (code) => resolve(code === 0));
    });
}

function refreshWindowsPath(): void {
    try {
        const machine = execSync(
            'powershell -Command "[System.Environment]::GetEnvironmentVariable(\'PATH\',\'Machine\')"',
            { stdio: 'pipe', encoding: 'utf8' },
        ).trim();
        const user = execSync(
            'powershell -Command "[System.Environment]::GetEnvironmentVariable(\'PATH\',\'User\')"',
            { stdio: 'pipe', encoding: 'utf8' },
        ).trim();
        process.env.PATH = `${machine};${user}`;
    } catch { /* best-effort */ }
}

async function installNodeWindows(): Promise<boolean> {
    const ok = await runStreamed(
        'winget',
        ['install', '--id', 'OpenJS.NodeJS.LTS', '--accept-source-agreements', '--accept-package-agreements'],
    );
    if (ok) refreshWindowsPath();
    return isNodeAvailable('node');
}

async function installNodeMac(): Promise<boolean> {
    const brewPath = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => fs.existsSync(p));
    if (!brewPath) {
        output.appendLine('\n[install skipped] Homebrew not found — it is how Node.js gets installed on macOS.');
        return false;
    }
    const ok = await runStreamed(brewPath, ['install', 'node']);
    if (ok) {
        const prefix = ['/opt/homebrew/bin', '/usr/local/bin'].find((p) => fs.existsSync(path.join(p, 'node')));
        if (prefix) process.env.PATH = `${prefix}:${process.env.PATH}`;
    }
    return isNodeAvailable('node');
}

/**
 * Linux has no password-free install path here, so this hands the command over.
 *
 * `sudo` prompts on a controlling terminal. A spawned child of the extension
 * host has none, so an automatic `sudo` install would wait on a prompt nobody
 * can see or answer — an install that could only ever hang. The result message
 * offers the command to copy instead.
 */
async function installNodeLinux(): Promise<boolean> {
    output.appendLine(`\n[manual step] ${nodeInstallFailure('linux').command}`);
    return isNodeAvailable('node');
}

async function installNodeForPlatform(): Promise<boolean> {
    if (process.platform === 'win32') return installNodeWindows();
    if (process.platform === 'darwin') return installNodeMac();
    return installNodeLinux();
}

/** Insert a starter frontmatter block at the top of a Markdown file that lacks one. */
async function insertFrontmatter(uri?: vscode.Uri): Promise<void> {
    const target = resolveTarget(uri);
    if (!target) {
        vscode.window.showErrorMessage('Platen Markdown Export: no Markdown file is selected or active.');
        return;
    }
    if (!MARKDOWN_ONLY_EXT.has(path.extname(target.fsPath).toLowerCase())) {
        vscode.window.showErrorMessage(`Platen Markdown Export: "${path.basename(target.fsPath)}" is not a Markdown file.`);
        return;
    }

    let doc: vscode.TextDocument;
    try {
        doc = await vscode.workspace.openTextDocument(target);
    } catch {
        vscode.window.showErrorMessage(`Platen Markdown Export: could not open "${path.basename(target.fsPath)}".`);
        return;
    }

    if (hasFrontmatter(doc.getText())) {
        vscode.window.showInformationMessage(`"${path.basename(target.fsPath)}" already starts with a frontmatter block.`);
        return;
    }

    const editor = await vscode.window.showTextDocument(doc);
    const inserted = await editor.edit((e) => e.insert(new vscode.Position(0, 0), frontmatterTemplate()));
    if (!inserted) {
        vscode.window.showErrorMessage(`Platen Markdown Export: failed to insert frontmatter into "${path.basename(target.fsPath)}".`);
        return;
    }
    // Select the placeholder title so the user can start typing over it.
    const titleValue = new vscode.Range(1, 7, 1, 21); // "Title: Document Title"
    editor.selection = new vscode.Selection(titleValue.start, titleValue.end);
    editor.revealRange(titleValue);
}

/**
 * The last exit code each document failed with, so a repeat can stop nagging.
 *
 * A failure always interrupts, and that is right: a save-triggered export that
 * silently produced nothing is worse than one that says so. But "always" and
 * "every time" are different. An exit 3 for an image you have not added yet is
 * one useful interruption and then a modal error on every subsequent save until
 * you add it — which is how people turn `exportOnSave` off. The second and later
 * identical failures for the same document go to the status bar and the output
 * channel instead; a different failure, or a success, interrupts again.
 *
 * Only save-triggered runs are quietened. A manual export is one the user is
 * waiting on, so it always reports.
 */
const lastFailureCode = new Map<string, number>();

/** Spawn the CLI, stream to the output channel, report result. Resolves the exit code. */
function runCli(
    command: string,
    args: string[],
    title: string,
    cwd: string | undefined,
    opts: { quiet?: boolean; repeatKey?: string } = {},
): Thenable<void> {
    output.appendLine('');
    output.appendLine(`$ ${command} ${args.map(quoteArg).join(' ')}`);

    const run = (report: RunReporter): Promise<void> =>
        new Promise<void>((resolve) => {
            // `detached` on POSIX makes the child a process-group leader, which is
            // the whole point: the CLI spawns WeasyPrint, and Playwright spawns
            // Chromium. `child.kill()` signals the CLI alone, so cancelling used
            // to leave a WeasyPrint run and a headless browser finishing the work
            // nobody wanted any more. Killing the group reaches them.
            //
            // Not `unref`'d: we still want the close event. Windows has no process
            // groups to signal, so it gets `taskkill /T` instead.
            const detached = process.platform !== 'win32';
            const child = spawn(command, args, { cwd, env: buildEnv(command), detached });
            let lastResultLine = '';

            running.add(child);
            const done = (): void => { running.delete(child); resolve(); };

            report.onCancel(() => killTree(child));

            child.stdout.on('data', (d: Buffer) => {
                const text = d.toString();
                output.append(text);
                const lines = text.split(/\r?\n/).filter(Boolean);
                if (lines.length) { lastResultLine = lines[lines.length - 1]; }
            });
            child.stderr.on('data', (d: Buffer) => output.append(d.toString()));

            child.on('error', (err: NodeJS.ErrnoException) => {
                output.appendLine(`\n[spawn error] ${err.message}`);

                if (err.code === 'ENOENT' && command === 'node') {
                    // `ensureCliRunnable` should normally catch this first — this is
                    // the safety net if that check was skipped or raced.
                    vscode.window.showErrorMessage(
                        `Platen Markdown Export failed: Node.js was not found on PATH.`,
                        'Install Dependencies', 'Show Output',
                    ).then((c) => {
                        if (c === 'Show Output') { output.show(); }
                        if (c === 'Install Dependencies') { vscode.commands.executeCommand('platenMarkdownExport.setup'); }
                    });
                    done();
                    return;
                }

                const hint = command === 'platen-markdown-export'
                    ? ' Could not find the CLI — set platenMarkdownExport.cliPath.'
                    : '';
                vscode.window.showErrorMessage(`Platen Markdown Export failed: ${err.message}.${hint}`, 'Show Output')
                    .then((c) => { if (c === 'Show Output') { output.show(); } });
                done();
            });

            child.on('close', (code) => {
                const key = opts.repeatKey;
                if (code === 0) {
                    if (key) { lastFailureCode.delete(key); }
                    report.succeeded(lastResultLine.replace(/^[✔✓]\s*/, '').trim());
                } else if (code === null) {
                    report.cancelled();
                } else {
                    const msg = EXIT_MESSAGES[code] ?? `Exited with code ${code}.`;
                    // A repeat of the same failure for the same document, on a
                    // run the user did not ask for. It is already in the output
                    // channel and the status bar says it failed; a fifth modal
                    // dialog about the same missing image helps nobody.
                    const repeat = Boolean(opts.quiet && key && lastFailureCode.get(key) === code);
                    if (key) { lastFailureCode.set(key, code); }

                    report.failed();
                    if (repeat) {
                        output.appendLine(`[still failing] ${msg} — fix it and save again.`);
                        done();
                        return;
                    }

                    const actions = code === 4 ? ['Install Dependencies', 'Show Output'] : ['Show Output'];
                    vscode.window.showErrorMessage(`Markdown export failed: ${msg}`, ...actions).then((c) => {
                        if (c === 'Show Output') { output.show(); }
                        if (c === 'Install Dependencies') { vscode.commands.executeCommand('platenMarkdownExport.setup'); }
                    });
                }
                done();
            });
        });

    return opts.quiet ? run(statusBarReporter(title)) : run(notificationReporter(title));
}

/**
 * Ends a spawned export and everything it started.
 *
 * The CLI is a tree, not a process: it runs WeasyPrint through `execFile` and,
 * for a document with Mermaid, a headless Chromium through Playwright. Signalling
 * only the CLI left those running — the cancel button reported success while the
 * machine carried on rendering.
 */
function killTree(child: ReturnType<typeof spawn>): void {
    if (child.pid === undefined) { return; }
    try {
        if (process.platform === 'win32') {
            // No process groups to signal; taskkill /T walks the tree itself.
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            // Negative pid = the whole group, which `detached` made this child lead.
            process.kill(-child.pid, 'SIGTERM');
        }
    } catch {
        try { child.kill(); } catch { /* already gone */ }
    }
}

/**
 * How one run reports itself.
 *
 * A manual export is a thing you asked for and are waiting on, so it gets a
 * progress notification and a completion toast. A save-triggered one is not:
 * with `exportOnSave` on by default, every ⌘S popped a toast, which is how a
 * useful feature turns into something people switch off. It reports in the
 * status bar instead — visible if you look, silent if you don't. Failures
 * interrupt either way.
 */
interface RunReporter {
    onCancel(fn: () => void): void;
    succeeded(detail: string): void;
    cancelled(): void;
    failed(): void;
}

function notificationReporter(title: string): RunReporter {
    // The notification lives as long as the promise handed to `withProgress`, so
    // the run resolves it when it ends rather than the other way round.
    let onCancel: () => void = () => { /* set by the caller below */ };
    let settle:   () => void = () => { /* replaced synchronously by withProgress */ };

    void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Platen Markdown Export: ${title}…`, cancellable: true },
        (_progress, token) => new Promise<void>((resolve) => {
            token.onCancellationRequested(() => onCancel());
            settle = resolve;
        }),
    );

    return {
        onCancel: (fn) => { onCancel = fn; },
        succeeded: (detail) => {
            settle();
            vscode.window.showInformationMessage(
                `Markdown export complete${detail ? `: ${detail}` : ''}.`, 'Show Output',
            ).then((c) => { if (c === 'Show Output') { output.show(); } });
        },
        cancelled: () => { settle(); vscode.window.showWarningMessage('Markdown export cancelled.'); },
        failed: () => { settle(); },
    };
}

/** Idle text for the shared status-bar item; also what a finished run fades back to. */
const STATUS_LABEL = 'Platen Markdown Export';
const STATUS_IDLE = `$(file-pdf) ${STATUS_LABEL}`;

/**
 * Save-triggered runs in flight, and the pending hide for the last one to finish.
 *
 * There is one status-bar item and there can be several exports — VS Code's
 * auto-save fires per document, so saving a book and a chapter together starts
 * two. Each run used to claim the item outright and set its own 4-second hide
 * timer, so the first to finish printed its result over a run that was still
 * going and then hid the item out from under it. Counting the runs means the
 * spinner stays up until the last one lands, and only one timer is ever pending.
 */
let activeStatusRuns = 0;
let statusHideTimer: NodeJS.Timeout | undefined;

function statusBarReporter(title: string): RunReporter {
    activeStatusRuns++;
    if (statusHideTimer) { clearTimeout(statusHideTimer); statusHideTimer = undefined; }

    status.text    = activeStatusRuns > 1
        ? `$(sync~spin) Exporting ${activeStatusRuns} documents…`
        : `$(sync~spin) ${title}…`;
    status.tooltip = 'Platen Markdown Export — click to show the output log';
    status.show();

    const finish = (text: string): void => {
        activeStatusRuns = Math.max(0, activeStatusRuns - 1);
        // A run that finishes while others are still going reports into the
        // output channel, not over their spinner.
        if (activeStatusRuns > 0) {
            status.text = `$(sync~spin) Exporting ${activeStatusRuns} more…`;
            return;
        }
        status.text = text;
        // Long enough to read in passing, short enough not to nag.
        statusHideTimer = setTimeout(() => {
            statusHideTimer = undefined;
            // Back to the armed indicator, not gone: the point is that a glance
            // at the status bar always answers "will saving this export it?".
            refreshStatusForActiveEditor();
        }, 4000);
    };

    return {
        onCancel:  () => { /* a save-triggered run has no cancel button to offer */ },
        succeeded: (detail) => finish(`$(check) ${detail || 'Exported'}`),
        cancelled: () => finish('$(circle-slash) Cancelled'),
        failed:    () => finish('$(error) Export failed'),
    };
}


// ── Reading the CLI's answer to a question ────────────────────────────────────

/**
 * Runs the CLI purely to capture its stdout, with no progress UI.
 *
 * `runCli` is built for exports: it opens a notification, streams to the output
 * channel and reports a result line. `--inspect` and `--list-themes --json` are
 * questions, answered in milliseconds, and putting a progress toast on each one
 * would flash a notification every time the release command runs.
 *
 * Returns null on any failure — a missing CLI, a non-zero exit, a document that
 * does not parse. Every caller has a sensible answer for "I could not find out",
 * and none of them should surface a stack trace for a question the user did not
 * know was being asked.
 */
async function queryCli(command: string, args: string[], cwd?: string): Promise<string | null> {
    const { code, stdout, stderr } = await captureCli(command, args, cwd);
    if (code === 0) { return stdout; }
    if (code !== null) {
        output.appendLine(`[query exited ${code}] ${command} ${args.map(quoteArg).join(' ')}`);
        if (stderr.trim()) { output.appendLine(stderr.trim()); }
    }
    return null;
}

/**
 * Runs the CLI and hands back everything it said, whatever the exit code.
 *
 * For callers that must show the CLI's own reason for failing — a refusal to
 * overwrite a file is worth reading, and "the query failed" is not. `code` is
 * null when the process could not be started at all.
 */
function captureCli(command: string, args: string[], cwd?: string, input?: string, timeout?: number):
    Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        const child = spawn(command, args, { cwd, env: buildEnv(command), timeout });
        // Decoded as a stream, so a character split across two chunks survives.
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        if (input !== undefined) {
            // A CLI that exits before reading it closes the pipe; that is its
            // exit code's story to tell, not an unhandled EPIPE.
            child.stdin.on('error', () => undefined);
            child.stdin.end(input);
        }
        child.stdout.on('data', (d: string) => { stdout += d; });
        child.stderr.on('data', (d: string) => { stderr += d; });
        child.on('error', (err: Error) => {
            output.appendLine(`[query failed] ${command}: ${err.message}`);
            resolve({ code: null, stdout, stderr: err.message });
        });
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

/** Every theme the CLI can see right now, built-in and external. */
async function listThemes(context: vscode.ExtensionContext, anchor: vscode.Uri): Promise<ThemeEntry[]> {
    const cli = resolveCli(context, anchor);
    if (!cli) { return []; }
    const settings = readSettings();
    const out = await queryCli(cli.command,
                               [...cli.baseArgs, ...themePathArgs(settings.themePaths), '--list-themes', '--json']);
    return out === null ? [] : parseThemeList(out);
}

// ── External theme folders ────────────────────────────────────────────────────

/**
 * Registers a folder of themes, after checking it actually holds some.
 *
 * Validated before it is saved, deliberately: a mistyped path stored in settings
 * fails later, at export time, as "Theme not found" — naming the theme rather
 * than the folder that does not contain it, which sends you looking in the wrong
 * place. Checking here means the error arrives while the folder picker is still
 * the thing you were thinking about.
 */
async function addThemeFolder(context: vscode.ExtensionContext): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        openLabel: 'Add theme folder',
        title: 'Select a folder containing theme folders (each with a theme.json)',
    });
    if (!picked || picked.length === 0) { return; }
    const folder = picked[0].fsPath;

    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const current = cfg.get<string[]>('themePaths') ?? [];
    if (current.some(p => path.resolve(p) === path.resolve(folder))) {
        vscode.window.showInformationMessage(`Platen Markdown Export: "${folder}" is already a theme folder.`);
        return;
    }

    // Ask the CLI what it would find there, rather than reading theme.json here:
    // the CLI owns what a valid theme is, and a second opinion in the editor is
    // one refactor away from disagreeing with it.
    const anchor = vscode.Uri.file(folder);
    const cli = resolveCli(context, anchor);
    if (cli) {
        const out = await queryCli(cli.command,
                                   [...cli.baseArgs, '--theme-path', folder, '--list-themes', '--json']);
        const found = out === null ? [] : parseThemeList(out).filter(t => t.source === 'external');
        if (found.length === 0) {
            const choice = await vscode.window.showWarningMessage(
                `No themes found in "${path.basename(folder)}". A theme folder holds ` +
                'one directory per theme, each containing a theme.json.',
                'Add anyway', 'Cancel',
            );
            if (choice !== 'Add anyway') { return; }
        } else {
            vscode.window.showInformationMessage(
                `Added ${found.length} theme${found.length === 1 ? '' : 's'}: ${found.map(themeLabel).join(', ')}`);
        }
    }

    // Workspace when there is one — a theme folder beside a project is a
    // property of that project — and the user's own settings otherwise.
    const target = vscode.workspace.workspaceFolders?.length
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await cfg.update('themePaths', [...current, folder], target);
}

/** Picks a theme from every one the CLI can see, and stores the choice. */
async function selectTheme(context: vscode.ExtensionContext): Promise<void> {
    const anchor = resolveTarget() ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!anchor) {
        vscode.window.showErrorMessage('Platen Markdown Export: open a folder or a document first.');
        return;
    }

    const themes = await listThemes(context, anchor);
    if (themes.length === 0) {
        vscode.window.showErrorMessage(
            'Platen Markdown Export: could not list themes — see the output log.');
        return;
    }

    const items: vscode.QuickPickItem[] = [
        { label: '$(circle-slash) Let the document decide',
          description: 'Clear the setting; the Theme: frontmatter key wins' },
        ...themes.map(t => ({
            // `label` is written into the setting, so it stays the folder name —
            // the identity --theme resolves. What the theme calls itself goes in
            // the description, where it helps you recognise it without becoming
            // the value.
            label: t.name,
            description: [themeLabel(t) === t.name ? '' : themeLabel(t).replace(`${t.name} `, ''),
                          t.source === 'external' ? 'external' : 'built-in'].filter(Boolean).join(' · '),
            detail: t.source === 'external' ? t.dir : undefined,
        })),
    ];

    const choice = await vscode.window.showQuickPick(items, {
        title: 'Platen Markdown Export: theme',
        placeHolder: 'Theme used for every export unless a document names its own',
    });
    if (!choice) { return; }

    const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
    const value = choice.label.startsWith('$(') ? '' : choice.label;
    const target = vscode.workspace.workspaceFolders?.length
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await cfg.update('theme', value, target);
    vscode.window.showInformationMessage(
        value ? `Platen Markdown Export: theme set to "${value}".`
              : 'Platen Markdown Export: theme cleared — each document decides.');
}


// ── Release, with the note the revision is missing ────────────────────────────

/**
 * Asks the CLI whether the revision about to be released carries a remark, and
 * prompts for one when it does not.
 *
 * Only when it is empty: prompting every time turns a two-click release into a
 * dialog you learn to dismiss, and a remark that is already written is not
 * improved by being asked about. A document the CLI could not read does not
 * prompt at all — `--release` will report that problem itself, in its own words,
 * rather than through a question we could not ask accurately.
 *
 * The note lands on the OUTGOING revision — the row describing the work being
 * signed off, which is the one the cover's revision table shows. `--release`
 * then appends the next row with an empty remark of its own, because nothing has
 * happened in it yet.
 */
async function releaseDocument(context: vscode.ExtensionContext, uri?: vscode.Uri): Promise<void> {
    const target = resolveTarget(uri);
    if (!target) {
        vscode.window.showErrorMessage('Platen Markdown Export: no Markdown file is selected or active.');
        return;
    }

    let note: string | null = null;
    const cli = resolveCli(context, target);
    if (cli) {
        const settings = readSettings();
        const out = await queryCli(cli.command, [
            ...cli.baseArgs, ...themePathArgs(settings.themePaths), '--inspect', target.fsPath,
        ], path.dirname(target.fsPath));
        const info = parseDocumentInfo(out ?? '');

        if (shouldPromptForReleaseNote(info)) {
            const answer = await vscode.window.showInputBox({
                title: `Release note for revision ${info?.revision ?? ''}`.trim(),
                prompt: 'What changed in the revision being released? Left empty, the row stays blank.',
                placeHolder: 'Incorporated client review comments',
                ignoreFocusOut: true,
            });
            // Escape abandons the release; an empty box releases without a note,
            // which is exactly what happened before this prompt existed.
            if (answer === undefined) { return; }
            note = answer.trim() || null;
        }
    }

    await runExport(context, target, null, { release: true, releaseNote: note });
}


// ── MCP server ────────────────────────────────────────────────────────────────

/**
 * Offers the bundled MCP server (`mcp-server/`) to VS Code.
 *
 * The API landed in VS Code 1.101; this extension still supports 1.85, so it is
 * looked up at runtime and an older editor simply gets no server. The server
 * drives the same CLI the export commands resolve, with the same Node, the
 * same `env` setting and the same theme folders.
 */
function registerMcpServer(context: vscode.ExtensionContext): void {
    const lm = (vscode as { lm?: Partial<typeof vscode.lm> }).lm;
    if (typeof lm?.registerMcpServerDefinitionProvider !== 'function'
        || typeof (vscode as { McpStdioServerDefinition?: unknown }).McpStdioServerDefinition !== 'function') return;

    const changed = new vscode.EventEmitter<void>();
    context.subscriptions.push(changed, lm.registerMcpServerDefinitionProvider('platenMarkdownExport.mcp', {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: () => {
            const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
            if (cfg.get<boolean>('mcp.enabled') === false) return [];

            const script = mcpServerScript(context.extensionPath, p => fs.existsSync(p));
            if (!script) return [];

            const folder = vscode.workspace.workspaceFolders?.[0];
            const cli = resolveCli(context, folder?.uri ?? context.extensionUri);
            const env = mcpServerEnv({
                env: cfg.get<Record<string, string>>('env') ?? {},
                themePaths: cfg.get<string[]>('themePaths'),
                cliScript: cli?.baseArgs[0] ?? null,
                inheritedThemePath: process.env.EXPORT_THEME_PATH,
                infographicIcons: cfg.get<string>('infographicIcons'),
            });

            const runtime = cliRuntime();
            const def = new vscode.McpStdioServerDefinition(
                'Platen Markdown Export', runtime.command, [script], { ...env, ...runtime.env },
                String(context.extension.packageJSON.version));
            // Relative document paths resolve against the open folder.
            if (folder) def.cwd = folder.uri;
            return [def];
        },
    }));

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (['mcp.enabled', 'themePaths', 'cliPath', 'nodePath', 'env', 'infographicIcons']
                .some(k => e.affectsConfiguration(`platenMarkdownExport.${k}`))) changed.fire();
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
    );
}

