import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The extension, running inside a real VS Code extension host.
 *
 * `core.test.ts` covers everything that can be decided without an editor, which
 * is most of it — but not the half that only exists once VS Code is running: are
 * the commands actually registered under the ids `package.json` promises, do the
 * settings resolve with the defaults declared, and does a command that asks the
 * user three questions and spawns the CLI produce the file it should.
 *
 * That gap used to be closed by a human pressing F5 and clicking, which is both
 * the slowest test in the project and the one most likely to be skipped. Here the
 * prompts are stubbed — the host and the test share one `vscode` module instance,
 * so replacing `window.showInputBox` replaces the one the extension calls — and
 * the assertions are about what reached disk.
 *
 * No mocha: a runner is a `run()` that resolves or rejects, and thirty lines of
 * `describe`/`it` below is less to carry than a framework and its reporter.
 */

type Case = { name: string; fn: () => Promise<void> | void };
const cases: Case[] = [];
let currentSuite = '';

function describe(name: string, body: () => void): void {
    const outer = currentSuite;
    currentSuite = outer ? `${outer} › ${name}` : name;
    body();
    currentSuite = outer;
}

function it(name: string, fn: () => Promise<void> | void): void {
    cases.push({ name: `${currentSuite} › ${name}`, fn });
}

/**
 * This extension, found by the `name` in its own manifest.
 *
 * Not a hardcoded `publisher.name` id: that string is assembled by VS Code from
 * two manifest fields, and pinning it here means a publisher change fails as
 * "extension not found" — which reads like the extension is broken rather than
 * like the test is out of date. Searching by `name` cannot drift.
 */
const PACKAGE_NAME = 'platen-markdown-export-vscode';

function thisExtension(): vscode.Extension<unknown> {
    const found = vscode.extensions.all.find(
        e => (e.packageJSON as { name?: string }).name === PACKAGE_NAME);
    assert.ok(found, `no loaded extension named "${PACKAGE_NAME}"`);
    return found;
}

/** Where each test writes; emptied between cases so one cannot see another's files. */
let workDir: string;

/**
 * Restores every `vscode.window` prompt this suite replaces.
 *
 * Stubs are installed per test and undone here whatever happens, so a failing
 * assertion cannot leave a later test answering a question with the previous
 * one's answer — which is the failure mode that makes stubbed UI tests lie.
 */
const restores: Array<() => void> = [];
function stub<K extends keyof typeof vscode.window>(key: K, value: (typeof vscode.window)[K]): void {
    const original = vscode.window[key];
    (vscode.window as Record<string, unknown>)[key as string] = value;
    restores.push(() => { (vscode.window as Record<string, unknown>)[key as string] = original; });
}

/** Picks the QuickPick item whose label matches, so a stub reads like the click it replaces. */
function pickLabelled(label: string) {
    return async (items: unknown): Promise<unknown> => {
        const list = (await items) as Array<string | vscode.QuickPickItem>;
        const found = list.find(i => (typeof i === 'string' ? i : i.label) === label);
        assert.ok(found, `no QuickPick item labelled "${label}" — offered: ${
            list.map(i => (typeof i === 'string' ? i : i.label)).join(', ')}`);
        return found;
    };
}


/**
 * Every command a right-click on `menu` can reach, following submenus.
 *
 * A submenu is a legitimate way to offer a command — one labelled entry beats
 * five appended to the bottom of a crowded menu — so the assertion that matters
 * is whether the command is reachable, not which level it is declared on.
 */
function commandsReachableFrom(menu: string, seen = new Set<string>()): Set<string> {
    const menus = thisExtension().packageJSON.contributes.menus as
        Record<string, Array<{ command?: string; submenu?: string }>>;
    const found = new Set<string>();
    if (seen.has(menu)) { return found; }
    seen.add(menu);

    for (const entry of menus[menu] ?? []) {
        if (entry.command) { found.add(entry.command); }
        if (entry.submenu) {
            for (const c of commandsReachableFrom(entry.submenu, seen)) { found.add(c); }
        }
    }
    return found;
}

// ── Cases ─────────────────────────────────────────────────────────────────────

describe('activation', () => {
    it('activates without throwing', async () => {
        const ext = thisExtension();
        await ext.activate();
        assert.equal(ext.isActive, true);
    });

    it('declares the identity the marketplace will publish it under', async () => {
        const pkg = thisExtension().packageJSON as { publisher?: string; name?: string };
        assert.ok(pkg.publisher, 'a missing publisher makes the id "undefined_publisher.<name>"');
        assert.equal(thisExtension().id, `${pkg.publisher}.${pkg.name}`);
    });

    it('registers every command package.json declares', async () => {
        // The ids are the contract between the manifest and `activate()`. A typo
        // in either is invisible until someone runs the command and VS Code says
        // "command not found".
        const ext = thisExtension();
        const declared = (ext.packageJSON.contributes.commands as Array<{ command: string }>)
            .map(c => c.command);
        const registered = await vscode.commands.getCommands(true);
        for (const id of declared) {
            assert.ok(registered.includes(id), `command not registered: ${id}`);
        }
        assert.ok(declared.includes('platenMarkdownExport.newDocument'));
        assert.ok(declared.includes('platenMarkdownExport.selectTheme'));
        assert.ok(declared.includes('platenMarkdownExport.addThemeFolder'));
    });

    it('exposes the new settings with their declared defaults', async () => {
        const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
        assert.deepEqual(cfg.get('themePaths'), []);
        assert.equal(cfg.get('defaultAuthor'), '');
    });

    it('puts every document command within reach of BOTH context menus', async () => {
        // Registration is not discoverability. `newDocument` was registered,
        // worked, and had passing tests — while being reachable only from the
        // explorer context menu and the palette, so someone right-clicking
        // inside a Markdown file could not find the wizard at all.
        //
        // Reachability rather than literal placement, because a submenu is a
        // legitimate way to offer a command: what matters is that a right-click
        // can get you there, not which level it sits on.
        const onDocuments = [
            'platenMarkdownExport.frontmatterWizard',
            'platenMarkdownExport.insertFrontmatter',
            'platenMarkdownExport.release',
            'platenMarkdownExport.newDocument',
            'platenMarkdownExport.export',
        ];
        for (const menu of ['editor/context', 'explorer/context']) {
            const reachable = commandsReachableFrom(menu);
            for (const command of onDocuments) {
                assert.ok(reachable.has(command), `${command} not reachable from ${menu}`);
            }
        }
    });

    it('does not bury either context menu in a custom group', async () => {
        // VS Code renders a menu's predefined groups first and appends every
        // custom one after them. Our entries sat in a custom group in both
        // menus, so they landed below Command Palette in the editor and below
        // Delete in the explorer — present, and easy to miss entirely, which is
        // exactly how this was reported twice.
        const KNOWN: Record<string, string[]> = {
            'editor/context':   ['navigation', '1_modification', '9_cutcopypaste', 'z_commands'],
            'explorer/context': ['navigation', '2_workspace', '3_compare', '4_search',
                                 '5_cutcopypaste', '6_copypath', '7_modification', 'z_commands'],
        };
        const menus = thisExtension().packageJSON.contributes.menus as
            Record<string, Array<{ group?: string }>>;
        for (const [menu, known] of Object.entries(KNOWN)) {
            for (const entry of menus[menu]) {
                const group = (entry.group ?? '').split('@')[0];
                assert.ok(known.includes(group),
                          `${menu} group "${group}" is custom, so VS Code appends it after every ` +
                          `predefined group; use one of ${known.join(', ')}`);
            }
        }
    });

    it('offers a folder only what applies to one', async () => {
        // The submenu is shared, and a folder is not a document: exporting or
        // releasing it means nothing. Everything except the new-document wizard
        // is hidden there — and hidden by `!explorerResourceIsFolder`, which is
        // unset in the editor, so all of it still shows when right-clicking
        // inside a document.
        const menus = thisExtension().packageJSON.contributes.menus as
            Record<string, Array<{ command?: string; when?: string }>>;
        const sub = menus['platenMarkdownExport.contextMenu'];
        assert.ok(sub?.length, 'the shared submenu should have entries');

        for (const entry of sub) {
            if (entry.command === 'platenMarkdownExport.newDocument') {
                assert.equal(entry.when, undefined, 'the wizard applies to a folder too');
            } else {
                assert.equal(entry.when, '!explorerResourceIsFolder',
                             `${entry.command} should be hidden on a folder`);
            }
        }
    });

    it('declares every submenu it references', async () => {
        // A menu entry pointing at an id with no `submenus` declaration is
        // dropped silently — the contribution simply does not render, with
        // nothing in the UI to say why.
        const contributes = thisExtension().packageJSON.contributes as {
            menus: Record<string, Array<{ submenu?: string }>>;
            submenus?: Array<{ id: string; label: string }>;
        };
        const declared = new Set((contributes.submenus ?? []).map(s => s.id));
        for (const [menu, entries] of Object.entries(contributes.menus)) {
            for (const entry of entries) {
                if (entry.submenu) {
                    assert.ok(declared.has(entry.submenu),
                              `${menu} references undeclared submenu "${entry.submenu}"`);
                }
            }
        }
        for (const sub of contributes.submenus ?? []) {
            assert.ok(sub.label, `submenu ${sub.id} needs a label to render`);
            assert.ok(contributes.menus[sub.id]?.length, `submenu ${sub.id} is empty`);
        }
    });

    it('hides nothing from the command palette by accident', async () => {
        // A command is palette-visible by default; a `commandPalette` entry can
        // only ever restrict it. `when: "true"` was a literal that bought
        // nothing and could only have hidden things if it evaluated false.
        const menus = thisExtension().packageJSON.contributes.menus as
            Record<string, Array<{ command: string; when?: string }>>;
        for (const entry of menus.commandPalette) {
            assert.notEqual(entry.when, 'true',
                            `${entry.command}: drop the entry rather than gating it on a literal`);
        }
    });

    it('names the frontmatter commands so they can be found by searching', async () => {
        // Someone looking for "the frontmatter wizard" types "frontmatter".
        // "New Document (wizard)…" did not contain the word.
        const commands = thisExtension().packageJSON.contributes.commands as
            Array<{ command: string; title: string }>;
        const titled = (id: string) => commands.find(c => c.command === id)?.title ?? '';
        for (const id of ['platenMarkdownExport.frontmatterWizard',
                          'platenMarkdownExport.insertFrontmatter',
                          'platenMarkdownExport.newDocument']) {
            assert.match(titled(id), /frontmatter/i, `${id} should be findable by "frontmatter"`);
        }
    });
});

describe('new-document wizard', () => {
    it('writes a document from the answers it was given', async () => {
        const target = path.join(workDir, 'wizard-out.md');

        stub('showInputBox', (async (opts?: vscode.InputBoxOptions) =>
            /title/i.test(opts?.title ?? '') ? 'Integration Doc: Draft' : 'Wouter, W.') as never);
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            if (opts?.title === 'Document type') { return pickLabelled('Blank document')(items); }
            if (/theme/i.test(opts?.title ?? '')) { return pickLabelled('default')(items); }
            if (/style/i.test(opts?.title ?? '')) { return pickLabelled('Navy')(items); }
            if (/mode/i.test(opts?.title ?? '')) { return pickLabelled('html')(items); }
            // The optional controls: canPickMany, so an array comes back.
            return [{ label: 'Numbered headings' }];
        }) as never);
        stub('showSaveDialog', (async () => vscode.Uri.file(target)) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');

        assert.ok(fs.existsSync(target), 'the wizard wrote no file');
        const text = fs.readFileSync(target, 'utf8');

        // Quoted because of the colon — the reason answers go through the CLI's
        // yamlScalar rather than being assembled in the editor.
        assert.ok(text.includes('Title: "Integration Doc: Draft"'), text.slice(0, 300));
        // Quoted because a comma ends a scalar inside the inline revisions row.
        assert.ok(text.includes('Author: "Wouter, W."') || text.includes('Author: Wouter, W.'), text.slice(0, 300));
        // The name the theme DECLARES, not the folder it sits in. The bundled
        // `default` folder declares `Default`; an external `acme-theme` folder
        // declares `Acme`. Writing the folder name put a machine-specific path
        // artefact into documents, which resolved here — the extension passes
        // --theme-path — and nowhere else.
        assert.ok(text.includes('Theme: Default'),
                  `expected the declared theme name:\n${text.slice(0, 300)}`);
        assert.ok(!/^Theme: default$/m.test(text), 'the folder name must not be written');
        assert.ok(text.includes('Style: Navy'), 'the picked style');
        assert.ok(text.includes('Mode: html'), 'the picked mode');
        assert.ok(text.includes('Numbered Headings: true'), 'the picked optional control');
        // An unpicked control must be absent, not written as false.
        assert.ok(!text.includes('List of Tables'), 'unpicked controls must not be written');
        assert.ok(text.trimEnd().endsWith('# Integration Doc: Draft'), 'a heading follows the frontmatter');
    });

    it('asks for the document type first, offering a blank document and the built-in templates', async () => {
        const offered: string[] = [];
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            if (opts?.title === 'Document type') {
                offered.push(...((await items) as vscode.QuickPickItem[]).map(i => i.label));
            }
            return undefined;
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');
        assert.deepEqual(offered.slice(0, 1), ['Blank document']);
        for (const name of ['report', 'technical-design', 'meeting-notes', 'how-to'])
            assert.ok(offered.includes(name), `"${name}" should be offered: ${offered.join(', ')}`);
    });

    it('writes nothing when the first question is cancelled', async () => {
        // The document type is the first question now.
        const before = fs.readdirSync(workDir);
        stub('showQuickPick', (async () => undefined) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');
        assert.deepEqual(fs.readdirSync(workDir), before, 'a cancelled wizard must leave nothing behind');
    });

    it('writes nothing when the title is cancelled', async () => {
        const before = fs.readdirSync(workDir);
        stub('showQuickPick', pickLabelled('Blank document') as never);
        stub('showInputBox', (async () => undefined) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');
        assert.deepEqual(fs.readdirSync(workDir), before, 'a cancelled wizard must leave nothing behind');
    });

    it('writes a whole document from a template, skipping the questions it answers', async () => {
        const target = path.join(workDir, 'from-template.md');
        const asked: string[] = [];

        stub('showInputBox', (async (opts?: vscode.InputBoxOptions) => {
            asked.push(opts?.title ?? '');
            return /title/i.test(opts?.title ?? '') ? 'Weekly sync' : 'Wouter';
        }) as never);
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            asked.push(opts?.title ?? '');
            if (opts?.title === 'Document type') { return pickLabelled('meeting-notes')(items); }
            if (/mode/i.test(opts?.title ?? '')) { return pickLabelled('html')(items); }
            return [];
        }) as never);
        stub('showSaveDialog', (async () => vscode.Uri.file(target)) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');

        assert.ok(fs.existsSync(target), 'the wizard wrote no file');
        const text = fs.readFileSync(target, 'utf8');
        assert.ok(!asked.some(t => /theme|style/i.test(t)), `the template sets theme and style: ${asked.join(' | ')}`);
        assert.ok(text.includes('Cover Page: false'), 'the template\'s own keys');
        assert.ok(text.includes('Mode: html'), 'the answered mode');
        assert.ok(text.includes('# Weekly sync') && text.includes('## Action items'), 'the template\'s body');
        assert.ok(text.includes('**Minutes by:** Wouter'), '{{Author}} filled in');
    });

    it('writes nothing when the save dialog is dismissed', async () => {
        const before = fs.readdirSync(workDir);
        stub('showInputBox', (async () => 'Doc') as never);
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            if (opts?.title === 'Document type') { return pickLabelled('Blank document')(items); }
            if (/theme/i.test(opts?.title ?? '')) { return pickLabelled('default')(items); }
            if (/style/i.test(opts?.title ?? '')) { return pickLabelled('Navy')(items); }
            if (/mode/i.test(opts?.title ?? '')) { return pickLabelled('html')(items); }
            return [];
        }) as never);
        stub('showSaveDialog', (async () => undefined) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.newDocument');
        assert.deepEqual(fs.readdirSync(workDir), before);
    });
});

describe('frontmatter wizard', () => {
    it('fills in a document that has none', async () => {
        const file = path.join(workDir, 'needs-frontmatter.md');
        fs.writeFileSync(file, '# Already Started\n\nSome prose I wrote earlier.\n');

        stub('showInputBox', (async (opts?: vscode.InputBoxOptions) =>
            /title/i.test(opts?.title ?? '') ? 'Filled In' : 'Wouter') as never);
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            if (opts?.title === 'Document type') { return pickLabelled('Blank document')(items); }
            if (/theme/i.test(opts?.title ?? '')) { return pickLabelled('default')(items); }
            if (/style/i.test(opts?.title ?? '')) { return pickLabelled('Navy')(items); }
            if (/mode/i.test(opts?.title ?? '')) { return pickLabelled('pdf')(items); }
            return [];
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.frontmatterWizard',
                                             vscode.Uri.file(file));

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const text = doc.getText();
        assert.ok(text.startsWith('---'), `frontmatter was not inserted:\n${text.slice(0, 200)}`);
        assert.ok(text.includes('Title: Filled In'), text.slice(0, 300));
        assert.ok(text.includes('Mode: pdf'), text.slice(0, 300));
        // The prose that was already there must survive, below the block.
        assert.ok(text.includes('Some prose I wrote earlier.'), 'existing content must be kept');
    });

    it('adds only the template\'s frontmatter to a document that already has content', async () => {
        const file = path.join(workDir, 'needs-template.md');
        fs.writeFileSync(file, '# Started\n\nMy own text.\n');

        stub('showInputBox', (async (opts?: vscode.InputBoxOptions) =>
            /title/i.test(opts?.title ?? '') ? 'Design' : 'Wouter') as never);
        stub('showQuickPick', (async (items: unknown, opts?: vscode.QuickPickOptions) => {
            if (opts?.title === 'Document type') { return pickLabelled('technical-design')(items); }
            if (/mode/i.test(opts?.title ?? '')) { return pickLabelled('pdf')(items); }
            return [];
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.frontmatterWizard', vscode.Uri.file(file));

        const text = (await vscode.workspace.openTextDocument(vscode.Uri.file(file))).getText();
        assert.ok(text.includes('Code Line Numbers: true'), `the template's keys:\n${text.slice(0, 400)}`);
        assert.ok(!text.includes('## Requirements'), 'the template\'s outline must not be inserted');
        assert.ok(text.trimEnd().endsWith('My own text.'), 'existing content kept, after the block');
    });

    it('refuses a document that already has frontmatter', async () => {
        // Rewriting a block someone has edited is not a wizard's decision.
        const file = path.join(workDir, 'already-has.md');
        const before = '---\nTitle: Mine\n---\n\n# Mine\n';
        fs.writeFileSync(file, before);

        stub('showInputBox', (async () => {
            throw new Error('must not ask anything about a document that already has frontmatter');
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.frontmatterWizard',
                                             vscode.Uri.file(file));
        assert.equal(fs.readFileSync(file, 'utf8'), before);
    });
});

describe('frontmatter completion', () => {
    it('suggests keys and values from the CLI\'s schema, and nothing in the body', async () => {
        const file = path.join(workDir, 'complete.md');
        fs.writeFileSync(file, ['---', 'Title: T', 'Numb', 'Classification: ', '---', '', 'Prose'].join('\n'));
        const uri = vscode.Uri.file(file);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));

        const labels = async (line: number, character: number): Promise<string[]> => {
            const list = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider', uri, new vscode.Position(line, character));
            return list.items
                .filter(i => i.kind === vscode.CompletionItemKind.Property || i.kind === vscode.CompletionItemKind.Value)
                .map(i => (typeof i.label === 'string' ? i.label : i.label.label));
        };

        const keys = await labels(2, 4);
        assert.ok(keys.includes('Numbered Headings'), keys.join(', '));
        assert.ok(!keys.includes('Title'), 'a key the document sets is not offered again');
        assert.ok(!keys.includes('Cover Title Colour'), 'aliases are not offered');
        assert.deepEqual(await labels(3, 16), ['Public', 'Internal', 'Confidential']);
        assert.deepEqual(await labels(6, 3), []);
    });
});

describe('export on save', () => {
    it('exports a document that declares a Mode when it is saved', async () => {
        const file = path.join(workDir, 'on-save.md');
        fs.writeFileSync(file, [
            '---', 'Title: On Save', 'Theme: default', 'Style: Navy', 'Mode: html', '---',
            '', '# On Save', '', 'Body.', '',
        ].join('\n'));

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const editor = await vscode.window.showTextDocument(doc);
        await editor.edit(e => e.insert(new vscode.Position(doc.lineCount - 1, 0), 'Edited.\n'));
        assert.ok(await doc.save(), 'the document should have saved');

        const out = path.join(workDir, 'on-save.html');
        await settle(() => fs.existsSync(out));
        assert.ok(fs.existsSync(out),
                  `no export appeared for a saved document that declares Mode:\n` +
                  `  expected ${out}\n  present: ${fs.readdirSync(workDir).join(', ')}`);
    });

    it('does not export a document that declares no Mode', async () => {
        // Saving any .md in a workspace — a README, a scratch note — must not
        // spawn a Node process that reads the file and exits with nothing to do.
        const file = path.join(workDir, 'no-mode.md');
        fs.writeFileSync(file, '# Just Notes\n\nNothing to export here.\n');

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const editor = await vscode.window.showTextDocument(doc);
        await editor.edit(e => e.insert(new vscode.Position(0, 0), '<!-- edit -->\n'));
        await doc.save();

        await pause(2500);
        assert.ok(!fs.existsSync(path.join(workDir, 'no-mode.html')),
                  'a document with no Mode must not export on save');
    });

    it('honours a document opting out with Export On Save: false', async () => {
        const file = path.join(workDir, 'opted-out.md');
        fs.writeFileSync(file, [
            '---', 'Title: Opted Out', 'Theme: default', 'Mode: html',
            'Export On Save: false', '---', '', '# Opted Out', '',
        ].join('\n'));

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const editor = await vscode.window.showTextDocument(doc);
        await editor.edit(e => e.insert(new vscode.Position(doc.lineCount - 1, 0), 'Edited.\n'));
        await doc.save();

        await pause(2500);
        assert.ok(!fs.existsSync(path.join(workDir, 'opted-out.html')),
                  'Export On Save: false must be honoured');
    });
});

describe('release', () => {
    /** A released document whose outgoing revision carries `remarks`. */
    const releasedDoc = (remarks: string): string => [
        '---',
        'Title: Release Integration',
        'Theme: default',
        'Style: Navy',
        'Mode: html',
        'Document Info:',
        '    Author: Wouter',
        '    Revision: 5',
        '    Status: Released',
        'Revisions:',
        `    - {Revision: 5, Date: "2026-02-01", Author: Wouter, Remarks: ${remarks}}`,
        '---',
        '',
        '# Release Integration',
        '',
    ].join('\n');

    it('prompts when the outgoing revision has no note, and records it there', async () => {
        const file = path.join(workDir, 'release-empty.md');
        fs.writeFileSync(file, releasedDoc(''));

        let prompted = false;
        stub('showInputBox', (async (opts?: vscode.InputBoxOptions) => {
            prompted = true;
            assert.ok(/release note/i.test(opts?.title ?? ''), `unexpected prompt: ${opts?.title}`);
            return 'Approved at the Q3 review';
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.release', vscode.Uri.file(file));
        await settle(() => /Remarks: Approved/.test(fs.readFileSync(file, 'utf8')));

        assert.ok(prompted, 'an empty note must be asked about');
        const text = fs.readFileSync(file, 'utf8');
        // The note lands on the OUTGOING revision (5) — the row the cover's
        // revision table shows — and 6 is appended empty.
        assert.match(text, /Revision: 5,[^}]*Remarks: Approved at the Q3 review/);
        assert.match(text, /Revision: 6,[^}]*Remarks: \s*\}/);
        assert.match(text, /Status: Work In Progress/);
    });

    it('does not prompt when the revision already says something', async () => {
        const file = path.join(workDir, 'release-noted.md');
        fs.writeFileSync(file, releasedDoc('already written'));

        stub('showInputBox', (async () => {
            throw new Error('must not prompt when a note is already there');
        }) as never);

        await vscode.commands.executeCommand('platenMarkdownExport.release', vscode.Uri.file(file));
        await settle(() => /Revision: 6/.test(fs.readFileSync(file, 'utf8')));
        assert.match(fs.readFileSync(file, 'utf8'), /Revision: 5,[^}]*Remarks: already written/);
    });

    it('abandons the release when the prompt is dismissed', async () => {
        const file = path.join(workDir, 'release-cancelled.md');
        const before = releasedDoc('');
        fs.writeFileSync(file, before);

        stub('showInputBox', (async () => undefined) as never);
        await vscode.commands.executeCommand('platenMarkdownExport.release', vscode.Uri.file(file));

        // Escape means "not now" — the document must be untouched, and in
        // particular must not have been released without its note.
        await pause(1500);
        assert.equal(fs.readFileSync(file, 'utf8'), before, 'a dismissed prompt must not release');
    });
});

describe('lint in the Problems panel', () => {
    const BAD = ['---', 'Title: Lint', 'Mode: html', 'Export On Save: false', '---', '',
        '## One', '', '#### Four', '', '[!include](chapter.md)', ''].join('\n');

    const ours = (uri: vscode.Uri): vscode.Diagnostic[] =>
        vscode.languages.getDiagnostics(uri).filter(d => d.source === 'platen');
    const seen = (uri: vscode.Uri): Array<[string, number]> =>
        ours(uri).map(d => [String(d.code), d.range.start.line + 1]);

    const write = (name: string, body: string): vscode.Uri => {
        const file = path.join(workDir, name);
        fs.writeFileSync(path.join(workDir, 'chapter.md'), '![](c.png)\n');
        fs.writeFileSync(file, body);
        return vscode.Uri.file(file);
    };
    const open = async (uri: vscode.Uri): Promise<vscode.TextEditor> =>
        vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    const replace = async (editor: vscode.TextEditor, from: string, to: string): Promise<void> => {
        const at = editor.document.positionAt(editor.document.getText().indexOf(from));
        await editor.edit(e => e.replace(new vscode.Range(at, at.translate(0, from.length)), to));
        assert.ok(await editor.document.save(), 'the document should have saved');
    };
    const setting = (key: string, value: unknown): Thenable<void> =>
        vscode.workspace.getConfiguration('platenMarkdownExport').update(key, value, vscode.ConfigurationTarget.Global);
    /** The extension's output channel, as the editor shows it. */
    const outputLog = async (needle: RegExp): Promise<string> => {
        await vscode.commands.executeCommand('platenMarkdownExport.showOutput');
        const read = (): string => vscode.workspace.textDocuments
            .filter(d => d.uri.scheme === 'output').map(d => d.getText()).join('\n');
        await settle(() => needle.test(read()), 10_000);
        return read();
    };

    it('shows each finding as a warning on its line when a document with a Mode is opened', async () => {
        await thisExtension().activate();
        const uri = write('lint-open.md', BAD);
        await open(uri);
        await settle(() => ours(uri).length === 2);
        assert.deepEqual(seen(uri), [['heading-skip', 9], ['missing-alt', 11]]);
        assert.ok(ours(uri).every(d => d.severity === vscode.DiagnosticSeverity.Warning));
        assert.match(ours(uri)[1].message, /\(in chapter\.md\)$/);
    });

    it('follows the document on save, and clears when the Mode is taken away', async () => {
        const uri = write('lint-save.md', BAD);
        const editor = await open(uri);
        await settle(() => ours(uri).length === 2);
        await replace(editor, '#### Four', '### Three');
        await settle(() => ours(uri).length === 1);
        assert.deepEqual(seen(uri), [['missing-alt', 11]]);
        await replace(editor, 'Mode: html', 'Draft: true');
        await settle(() => ours(uri).length === 0);
        assert.deepEqual(seen(uri), []);
    });

    it('passes lint.skip to the CLI and follows lint.enabled', async () => {
        const uri = write('lint-settings.md', BAD);
        await open(uri);
        await settle(() => ours(uri).length === 2);
        try {
            await setting('lint.skip', ['missing-alt']);
            await settle(() => ours(uri).length === 1);
            assert.deepEqual(seen(uri), [['heading-skip', 9]]);
            await setting('lint.enabled', false);
            await settle(() => ours(uri).length === 0);
            assert.deepEqual(seen(uri), []);
            await setting('lint.enabled', true);
            await settle(() => ours(uri).length === 1);
            assert.deepEqual(seen(uri), [['heading-skip', 9]]);
        } finally {
            await setting('lint.skip', undefined);
            await setting('lint.enabled', undefined);
        }
    });

    it('leaves nothing stale when the CLI fails, and says why in the output channel', async () => {
        const uri = write('lint-fails.md', BAD);
        const editor = await open(uri);
        await settle(() => ours(uri).length === 2);
        try {
            await setting('lint.skip', ['no-such-rule']);
            await settle(() => ours(uri).length === 0);
            assert.deepEqual(seen(uri), []);
            assert.match(await outputLog(/lint-fails\.md: Unknown lint rule/),
                         /\[lint\] lint-fails\.md: Unknown lint rule "no-such-rule"/);
        } finally {
            await setting('lint.skip', undefined);
        }
        await settle(() => ours(uri).length === 2);
        const garbled = path.join(workDir, 'garbled-cli.js');
        fs.writeFileSync(garbled, "console.log('not JSON');\n");
        try {
            await setting('cliPath', garbled);
            await settle(() => ours(uri).length === 0);
            assert.deepEqual(seen(uri), []);
            assert.match(await outputLog(/did not answer with JSON/), /lint-fails\.md: the CLI did not answer with JSON/);
        } finally {
            await setting('cliPath', undefined);
        }
        await replace(editor, '#### Four', '### Three');
        await settle(() => ours(uri).length === 1);
        assert.deepEqual(seen(uri), [['missing-alt', 11]]);
    });

    it('starts no CLI run for a document without a Mode', async () => {
        const log = path.join(workDir, 'lint-calls.log');
        const cli = path.join(workDir, 'recording-cli.js');
        fs.writeFileSync(cli, "require('fs').appendFileSync(" + JSON.stringify(log) +
            ", process.argv.slice(2).join(' ') + '\\n'); console.log(JSON.stringify({ findings: [] }));\n");
        const calls = (): string => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
        try {
            await setting('cliPath', cli);
            const plain = write('lint-no-mode.md', '# Notes\n\n![](x.png)\n');
            const editor = await open(plain);
            await replace(editor, '# Notes', '# Still notes');
            await pause(2000);
            assert.ok(!/--lint.*lint-no-mode/.test(calls()), calls());
            assert.deepEqual(seen(plain), []);
            // The control: the same stand-in does record a document that declares one.
            await open(write('lint-with-mode.md', BAD));
            await settle(() => /--lint.*lint-with-mode/.test(calls()));
            assert.match(calls(), /--lint --json .*lint-with-mode\.md/);
        } finally {
            await setting('cliPath', undefined);
        }
    });

    it('clears the warnings when the document closes', async () => {
        const uri = write('lint-close.md', BAD);
        // Opened the way a click opens it. A document an extension opened with
        // openTextDocument is held for minutes after its tab has gone.
        await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
        await settle(() => ours(uri).length === 2);
        let closed = false;
        const listener = vscode.workspace.onDidCloseTextDocument(d => { closed ||= d.uri.toString() === uri.toString(); });
        try {
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await settle(() => closed, 30_000);
            assert.ok(closed, 'the editor never closed the document');
            assert.deepEqual(seen(uri), []);
        } finally {
            listener.dispose();
        }
    });
});

// ── Runner ────────────────────────────────────────────────────────────────────

const pause = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * Waits for a condition the export completes asynchronously.
 *
 * `executeCommand` resolves when the command's own promise does, and the export
 * it starts is a spawned CLI writing the file afterwards. Polling for the result
 * rather than sleeping a fixed time keeps the suite fast when it passes and
 * still gives a slow machine room.
 */
async function settle(done: () => boolean, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try { if (done()) { return; } } catch { /* file not written yet */ }
        await pause(100);
    }
}

describe('built-in Markdown preview theming', () => {
    /**
     * Renders through the built-in preview's own markdown-it engine — the
     * `markdown.api.render` command is that engine, plugins included — so this is
     * the path a preview takes, not a re-creation of it.
     */
    const render = async (markdown: string): Promise<string> =>
        String(await vscode.commands.executeCommand('markdown.api.render', markdown));

    const exportDoc = '---\nTheme: modern\nStyle: Cherry\nMode: pdf\n---\n\n# Hello\n\n| A | B |\n| - | - |\n| 1 | 2 |\n';

    /** The kit is built in the background on activation; wait for the first themed render. */
    async function themedRender(markdown: string): Promise<string> {
        const deadline = Date.now() + 60_000;
        for (;;) {
            const html = await render(markdown);
            if (html.includes('id="pme-preview"') || Date.now() > deadline) return html;
            await new Promise(r => setTimeout(r, 500));
        }
    }

    it('wraps an export document in its theme markup, with that style\'s CSS after it', async () => {
        await thisExtension().activate();
        const html = await themedRender(exportDoc);
        // Other preview plugins may add markup of their own around the document
        // (a Mermaid extension emits a config span first), so: opened before the
        // content, closed after it.
        const open = html.indexOf('<div id="pme-preview"><div class="pme-body"><div class="pme-content">');
        const heading = html.search(/<h1[^>]*>Hello<\/h1>/);
        assert.ok(open >= 0 && heading > open, `not wrapped: ${html.slice(0, 300)}`);
        assert.match(html, /<\/div><\/div><\/div><style>[\s\S]*--brand-main:[\s\S]*<\/style>$/);
        // A wide table scrolls in its own box instead of widening the preview pane.
        assert.match(html, /<div class="pme-scroll"><table[^>]*>/);
        // VS Code marks every block element .code-line; an unscoped rule for it broke every table.
        assert.ok(!/^\.code-line\b/m.test(html), 'kit CSS must not carry an unscoped .code-line rule');
        assert.ok(!/body\.html-export/.test(html), 'preview CSS must not keep export-only selectors');
    });

    it('leaves a Markdown file that is not an export document alone', async () => {
        await themedRender(exportDoc);
        const html = await render('# README\n\nJust notes.\n');
        assert.ok(!html.includes('pme-preview'), html.slice(0, 200));
        assert.ok(!html.includes('<style>'));
    });

    it('stops theming as soon as platenMarkdownExport.preview.enabled is off', async () => {
        await themedRender(exportDoc);
        const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
        await cfg.update('preview.enabled', false, vscode.ConfigurationTarget.Global);
        try {
            assert.ok(!(await render(exportDoc)).includes('pme-preview'));
        } finally {
            await cfg.update('preview.enabled', undefined, vscode.ConfigurationTarget.Global);
        }
        assert.ok((await themedRender(exportDoc)).includes('pme-preview'), 'turning it back on re-themes');
    });
});

describe('MCP server', () => {
    // What a user gets: VS Code finds the server through the extension's
    // provider, starts it, and its tools reach the language-model tool list —
    // the same list Copilot agent mode and other MCP clients in VS Code read.
    it('is offered to VS Code, starts, and lists its tools', async () => {
        await thisExtension().activate();
        const [major, minor] = vscode.version.split('.').map(Number);
        if (major === 1 && minor < 101) return; // the provider API arrived in 1.101
        await vscode.commands.executeCommand('workbench.mcp.startServer', '*',
            { waitForLiveTools: true, autoTrustChanges: true });
        const names = vscode.lm.tools.map(t => t.name);
        for (const tool of ['export_document', 'validate_document', 'inspect_document', 'create_document']) {
            assert.ok(names.some(n => n.endsWith(tool)), `no "${tool}" in vscode.lm.tools: [${names.join(', ')}]`);
        }
    });
});

describe('runtime dependencies', () => {
    /** Records every notification, answering a question with `answer`. */
    const recordMessages = (answer?: string): { info: string[]; errors: string[] } => {
        const seen = { info: [] as string[], errors: [] as string[] };
        stub('showInformationMessage', (async (message: string) => { seen.info.push(message); return answer; }) as never);
        stub('showErrorMessage', (async (message: string) => { seen.errors.push(message); return undefined; }) as never);
        return seen;
    };

    /**
     * A stand-in CLI that logs every call. It reports Chromium and draw.io
     * missing until `--setup` has run; `knowsCheck: false` is an older CLI that
     * refuses `--check-setup` the way a real one refuses any unknown flag.
     */
    const fakeCli = (name: string, knowsCheck = true): { cliPath: string; setupCalls: () => string[] } => {
        const dir = path.join(workDir, name);
        fs.mkdirSync(dir, { recursive: true });
        const cliPath = path.join(dir, 'fake-cli.js');
        fs.writeFileSync(cliPath, [
            "const fs = require('fs'), path = require('path');",
            'const args = process.argv.slice(2);',
            "fs.appendFileSync(path.join(__dirname, 'calls.log'), args.join(' ') + '\\n');",
            "const installed = fs.existsSync(path.join(__dirname, 'installed'));",
            "if (args.includes('--check-setup')) {",
            `    if (!${knowsCheck}) { console.error('Error: unknown option "--check-setup"'); process.exit(2); }`,
            "    console.log('\\n  ' + JSON.stringify({ components: [",
            "        { id: 'weasyprint', name: 'WeasyPrint', installed: true },",
            "        { id: 'chromium', name: 'Chromium', installed },",
            "        { id: 'drawio', name: 'draw.io', installed },",
            '    ] }, null, 2));',
            '    process.exit(0);',
            '}',
            "if (args.includes('--setup')) { fs.writeFileSync(path.join(__dirname, 'installed'), ''); process.exit(0); }",
            'process.exit(2);',
        ].join('\n'));
        const log = path.join(dir, 'calls.log');
        // Only the dependency calls: a cliPath change also rebuilds the preview kit through it.
        const setupCalls = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
            .filter(call => /setup/.test(call));
        return { cliPath, setupCalls };
    };

    const withSettings = async (settings: Record<string, unknown>, body: () => Promise<void>): Promise<void> => {
        const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
        for (const [key, value] of Object.entries(settings)) {
            await cfg.update(key, value, vscode.ConfigurationTarget.Global);
        }
        try {
            await body();
        } finally {
            for (const key of Object.keys(settings)) {
                await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
            }
        }
    };

    const exportsOf = (base: string): string[] =>
        fs.readdirSync(workDir).filter(f => f.startsWith(base) && f.endsWith('.html'));

    it('installs everything missing from the one command, and reports once', async () => {
        const cli = fakeCli('deps-install');
        const seen = recordMessages();
        await withSettings({ cliPath: cli.cliPath }, async () => {
            await vscode.commands.executeCommand('platenMarkdownExport.setup');
        });

        assert.deepEqual(cli.setupCalls(), ['--check-setup --json', '--setup', '--check-setup --json']);
        assert.deepEqual(seen.info, ['Platen Markdown Export: installed Chromium and draw.io.']);
        assert.deepEqual(seen.errors, []);
    });

    it('still runs --setup for a CLI too old to say what is missing', async () => {
        const cli = fakeCli('deps-old-cli', false);
        const seen = recordMessages();
        await withSettings({ cliPath: cli.cliPath }, async () => {
            await vscode.commands.executeCommand('platenMarkdownExport.setup');
        });

        assert.deepEqual(cli.setupCalls(), ['--check-setup --json', '--setup']);
        assert.deepEqual(seen.info, ['Platen Markdown Export: setup finished.']);
        assert.deepEqual(seen.errors, []);
    });

    // The next two share the session: the first shows the question, and the
    // second proves it is not shown again.
    it('asks ONE question naming everything missing when Node.js is missing, and says nothing more on "Not now"', async () => {
        const file = path.join(workDir, 'deps-ask.md');
        fs.writeFileSync(file, '---\nTitle: Deps\nMode: html\n---\n\n# Deps\n');
        const seen = recordMessages('Not now');
        await withSettings({ nodePath: path.join(workDir, 'no-such-node') }, async () => {
            await vscode.commands.executeCommand('platenMarkdownExport.exportHtml', vscode.Uri.file(file));
        });

        assert.equal(seen.info.length, 1, `expected exactly one question, got ${JSON.stringify(seen.info)}`);
        assert.match(seen.info[0], /^Platen Markdown Export needs Node\.js(, | and )/);
        assert.match(seen.info[0], /Chromium/);
        assert.match(seen.info[0], /Install them now\?$/);
        assert.deepEqual(seen.errors, [], 'declining the question must not be followed by another message');
        assert.deepEqual(exportsOf('deps-ask'), [], 'nothing can be exported without Node.js');
    });

    it('does not park an export behind a question already on screen', async () => {
        // A question waits for an answer, so a second caller must not wait for
        // it. Sharing that wait hung a CI run for six hours, against the question
        // activation raised on a runner with none of the dependencies installed.
        // It has to be a missing set no earlier test asked about, on any machine.
        // A fake-CLI folder with no bootstrap.js or drawio.js finds neither
        // WeasyPrint nor draw.io — exactly what the real CLI finds on a runner
        // with nothing installed, so there it matched the test above and was
        // never asked. A drawio.js that finds draw.io makes the set unique.
        const cli = fakeCli('deps-inflight');
        fs.writeFileSync(path.join(path.dirname(cli.cliPath), 'drawio.js'),
            "exports.findDrawioCli = () => '/usr/bin/drawio';\n");
        const files = ['inflight-a', 'inflight-b'].map((name) => {
            const file = path.join(workDir, `${name}.md`);
            fs.writeFileSync(file, '---\nTitle: Deps\nMode: html\n---\n\n# Deps\n');
            return vscode.Uri.file(file);
        });

        const asked: string[] = [];
        let answer: () => void = () => { /* replaced below */ };
        const unanswered = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
        stub('showInformationMessage', ((message: string) => { asked.push(message); return unanswered; }) as never);
        stub('showErrorMessage', (async () => undefined) as never);

        await withSettings({ cliPath: cli.cliPath, nodePath: path.join(workDir, 'no-such-node') }, async () => {
            const asking = vscode.commands.executeCommand('platenMarkdownExport.exportHtml', files[0]);
            await settle(() => asked.length === 1, 10_000);
            assert.equal(asked.length, 1, 'the first export must raise the question');

            await Promise.race([
                vscode.commands.executeCommand('platenMarkdownExport.exportHtml', files[1]),
                pause(8000).then(() => { throw new Error('the second export waited for the unanswered question'); }),
            ]);
            assert.equal(asked.length, 1, 'and it must not raise a second question');

            answer();
            await asking;
        });
    });

    it('lets Install Dependencies run while an unanswered question waits in the notification centre', async () => {
        // A question with buttons hides itself after a few seconds and stays
        // pending until dismissed. One in-flight flag for "question or install"
        // made the explicit command a silent no-op behind it for the rest of the
        // session — on CI, behind the question activation raised on a runner
        // with nothing installed. A bootstrap.js that finds WeasyPrint makes this
        // missing set differ from the tests above, so it is asked about.
        const cli = fakeCli('deps-behind-question');
        fs.writeFileSync(path.join(path.dirname(cli.cliPath), 'bootstrap.js'),
            "exports.findWeasyprint = () => '/usr/bin/weasyprint';\n");
        const file = path.join(workDir, 'behind-question.md');
        fs.writeFileSync(file, '---\nTitle: Deps\nMode: html\n---\n\n# Deps\n');

        const asked: string[] = [];
        const infos: string[] = [];
        let answer: () => void = () => { /* replaced below */ };
        const unanswered = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
        stub('showInformationMessage', ((message: string) => {
            if (/Install them now\?$/.test(message)) { asked.push(message); return unanswered; }
            infos.push(message);
            return Promise.resolve(undefined);
        }) as never);
        stub('showErrorMessage', (async () => undefined) as never);

        const cfg = vscode.workspace.getConfiguration('platenMarkdownExport');
        await withSettings({ cliPath: cli.cliPath, nodePath: path.join(workDir, 'no-such-node') }, async () => {
            const asking = vscode.commands.executeCommand('platenMarkdownExport.exportHtml', vscode.Uri.file(file));
            await settle(() => asked.length === 1, 10_000);
            assert.equal(asked.length, 1, 'the export must raise the question');

            // Node.js back, the question still unanswered: the command must act.
            await cfg.update('nodePath', undefined, vscode.ConfigurationTarget.Global);
            await Promise.race([
                vscode.commands.executeCommand('platenMarkdownExport.setup'),
                pause(8000).then(() => { throw new Error('Install Dependencies waited for the unanswered question'); }),
            ]);
            assert.deepEqual(cli.setupCalls(), ['--check-setup --json', '--setup', '--check-setup --json']);
            assert.deepEqual(infos, ['Platen Markdown Export: installed Chromium and draw.io.']);

            answer();   // "dismissed" — nothing more may happen
            await asking;
            assert.equal(cli.setupCalls().length, 3, 'a dismissed question must not install');
        });
    });

    it('does not ask twice in a session; a manual export then says why, once', async () => {
        const file = path.join(workDir, 'deps-again.md');
        fs.writeFileSync(file, '---\nTitle: Deps\nMode: html\n---\n\n# Deps\n');
        const seen = recordMessages('Install'); // would install if it asked — it must not ask
        await withSettings({ nodePath: path.join(workDir, 'no-such-node') }, async () => {
            await vscode.commands.executeCommand('platenMarkdownExport.exportHtml', vscode.Uri.file(file));
        });

        assert.deepEqual(seen.info, []);
        assert.deepEqual(seen.errors, ['Platen Markdown Export needs Node.js to run.']);
    });
});

/**
 * Makes every prompt a test did not stub fail at once, naming the prompt.
 *
 * A real QuickPick or input box in this host waits for a click that never comes.
 * When the wizard gained a question its tests did not answer, that wait hung the
 * CI job until GitHub killed it six hours later, with nothing in the log to say
 * which prompt was open. A test that wants a prompt stubs it after this, which
 * replaces the guard; `restores` undoes both.
 */
function guardPrompts(): void {
    const refuse = (kind: string) => (async (...args: unknown[]) => {
        const opts = args.find(a => a && typeof a === 'object' && !Array.isArray(a) && !(a instanceof Promise)) as
            { title?: string; prompt?: string } | undefined;
        throw new Error(`unstubbed ${kind}: "${opts?.title ?? opts?.prompt ?? '(untitled)'}" — the test must answer it`);
    }) as never;
    stub('showQuickPick', refuse('showQuickPick'));
    stub('showInputBox', refuse('showInputBox'));
    stub('showSaveDialog', refuse('showSaveDialog'));
    stub('showOpenDialog', refuse('showOpenDialog'));
}

/** Backstop for anything else that waits forever; the prompt guard catches the usual cause. */
const CASE_TIMEOUT_MS = 120_000;

function withTimeout<T>(promise: Promise<T>, ms: number, name: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s: ${name}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function run(): Promise<void> {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmex-integration-'));

    // The wizard and the release both resolve the CLI relative to the workspace,
    // and the workspace opened for these tests is the repository itself — so they
    // exercise the freshly built `dist/index.js`, not whatever is on PATH.
    const failures: string[] = [];
    for (const c of cases) {
        try {
            guardPrompts();
            await withTimeout(Promise.resolve(c.fn()), CASE_TIMEOUT_MS, c.name);
            console.log(`  ok  ${c.name}`);
        } catch (err: unknown) {
            failures.push(`${c.name}\n      ${err instanceof Error ? err.message : String(err)}`);
            console.log(`  FAIL ${c.name}`);
        } finally {
            while (restores.length) { restores.pop()?.(); }
        }
    }

    fs.rmSync(workDir, { recursive: true, force: true });

    console.log(`\n  ${cases.length - failures.length}/${cases.length} passed`);
    if (failures.length) {
        throw new Error(`${failures.length} integration test(s) failed:\n    ${failures.join('\n    ')}`);
    }
}
