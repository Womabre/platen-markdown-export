import * as vscode from 'vscode';
import * as path from 'path';
import { LatestRuns, lintArgs, parseLintOutput, shouldLint, type LintOutcome } from './core';

// The CLI's `--lint` findings in the Problems panel: run on open and on save,
// cleared on close. Everything that can be decided without an editor is in
// core.ts; rule names, messages and lines all come from the CLI.

/** What lint needs from the rest of the extension. */
export interface LintHost {
    /** How to run the CLI for this document, or why it cannot be run. */
    cli(target: vscode.Uri): { command: string; baseArgs: string[] } | { problem: string };
    capture(command: string, args: string[], cwd: string, timeoutMs: number):
        Promise<{ code: number | null; stdout: string; stderr: string }>;
    log(message: string): void;
}

const DEBOUNCE_MS = 300;
/** A lint only renders Markdown, so one that takes this long is stuck. */
const TIMEOUT_MS = 60_000;

/** The settings a change to which can change what a lint says, or whether one runs. */
const RELEVANT_SETTINGS = ['lint.enabled', 'lint.skip', 'cliPath', 'nodePath', 'env'];

export function registerLint(context: vscode.ExtensionContext, host: LintHost): void {
    const diagnostics = vscode.languages.createDiagnosticCollection('platen');
    const config = () => vscode.workspace.getConfiguration('platenMarkdownExport');
    /** Run keys are document URIs. */
    const openDocument = (key: string) => vscode.workspace.textDocuments.find(d => d.uri.toString() === key);

    /** No diagnostics, rather than the ones from before the failure. */
    const failed = (uri: vscode.Uri, reason: string): void => {
        diagnostics.delete(uri);
        host.log(`[lint] ${path.basename(uri.fsPath)}: ${reason}`);
    };

    async function run(key: string): Promise<LintOutcome | null> {
        const doc = openDocument(key);
        if (!doc) return null;
        const cli = host.cli(doc.uri);
        if ('problem' in cli) return { ok: false, reason: cli.problem };
        const { code, stdout, stderr } = await host.capture(cli.command,
            lintArgs(cli.baseArgs, doc.uri.fsPath, config().get<string[]>('lint.skip')),
            path.dirname(doc.uri.fsPath), TIMEOUT_MS);
        return parseLintOutput(code, stdout, stderr);
    }

    const runs = new LatestRuns<LintOutcome | null>({
        delayMs: DEBOUNCE_MS,
        run,
        done: (key, outcome) => {
            const doc = openDocument(key);
            if (!doc || !outcome) return;
            if (!outcome.ok) { failed(doc.uri, outcome.reason); return; }
            diagnostics.set(doc.uri, outcome.diagnostics.map(found => {
                // The document may have been edited since the CLI read it.
                const range = doc.lineAt(Math.min(found.line, doc.lineCount) - 1).range;
                const diagnostic = new vscode.Diagnostic(range, found.message, vscode.DiagnosticSeverity.Warning);
                diagnostic.source = 'platen';
                diagnostic.code = found.rule;
                return diagnostic;
            }));
        },
        failed: (key, err) => {
            failed(vscode.Uri.parse(key), err instanceof Error ? err.message : String(err));
        },
    });

    /** Asks for a run, or takes away what a document no longer earns. */
    const check = (doc: vscode.TextDocument): void => {
        const key = doc.uri.toString();
        const wanted = shouldLint({ scheme: doc.uri.scheme, fsPath: doc.uri.fsPath, text: doc.getText() },
                                  config().get<boolean>('lint.enabled') !== false);
        if (wanted) runs.request(key);
        else { runs.cancel(key); diagnostics.delete(doc.uri); }
    };

    context.subscriptions.push(
        diagnostics,
        { dispose: () => runs.cancelAll() },
        vscode.workspace.onDidOpenTextDocument(check),
        vscode.workspace.onDidSaveTextDocument(check),
        vscode.workspace.onDidCloseTextDocument(doc => {
            runs.cancel(doc.uri.toString());
            diagnostics.delete(doc.uri);
        }),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (RELEVANT_SETTINGS.some(k => e.affectsConfiguration(`platenMarkdownExport.${k}`))) {
                vscode.workspace.textDocuments.forEach(check);
            }
        }),
    );
    vscode.workspace.textDocuments.forEach(check);
}
