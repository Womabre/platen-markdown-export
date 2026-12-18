import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import {
    frontmatterBlock, declaresExportMode, optsOutOfExportOnSave, hasFrontmatter,
    frontmatterTemplate, isOwnCli, usableCandidate, quoteArg, EXIT_MESSAGES,
    themePathArgs, parseThemeList, themeLabel, parseDocumentInfo, shouldPromptForReleaseNote,
    applyWizardFeatures, suggestFileName, validateTitle, WIZARD_FEATURES,
    themePickItems, themeAnswer, parseStyleList, MODE_CHOICES, newDocumentContent, MARKDOWN_ONLY_EXT,
    parseTemplateList, templatePickItems, templateSets, wizardQuestions, splitScaffold, BLANK_TEMPLATE,
    type TemplateInfo,
    type ThemeEntry,
    shouldExportOnSave, exportOnSaveReason,
    buildCliArgs, hasConfiguredMode,
    DEFAULT_INFOGRAPHIC_ICONS, WEAVEFOX_WARNING,
    parseSetupStatus, dependenciesWithoutNode, joinNames, dependencyPromptMessage,
    shouldAskAboutDependencies, nodeInstallFailure, installResultMessage, missingKey, type Dependency,
    mcpServerScript, mcpServerEnv, MCP_SERVER_PACKAGED,
    CLI_MIN_NODE, nodeVersionAtLeast, nodeRuntime, needsHomebrewFirst, HOMEBREW_INSTALL_COMMAND,
    wantsCoverBuild, coverKey, previewCoverArgs, parseCoverOutput, PREVIEW_COVER_SCHEMA,
} from '../core';

/**
 * The extension's editor-free logic.
 *
 * The extension shipped ~670 lines with no test of any kind — including two
 * functions whose own comments said they were exported for testing. What is
 * covered here is the part that decides things: whether saving a file triggers
 * an export (which runs on every save of every Markdown file in the workspace),
 * and whether a `dist/index.js` found lying around is safe to hand to Node.
 */

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-ext-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

const doc = (frontmatter: string, body = '\n# Title\n'): string => `---\n${frontmatter}\n---${body}`;

describe('frontmatterBlock', () => {
    it('returns the block between the fences', () => {
        assert.equal(frontmatterBlock(doc('Title: T')), 'Title: T');
    });

    it('reads a file written on Windows — BOM and CRLF', () => {
        assert.equal(frontmatterBlock('﻿---\r\nTitle: T\r\n---\r\n# H'), 'Title: T');
    });

    it('returns null when the document has no frontmatter', () => {
        assert.equal(frontmatterBlock('# Just a heading\n'), null);
    });

    it('returns null for an unterminated block', () => {
        assert.equal(frontmatterBlock('---\nTitle: T\n'), null);
    });

    it('ignores a fence that does not start the document', () => {
        assert.equal(frontmatterBlock('# Heading\n\n---\nTitle: T\n---\n'), null);
    });
});

describe('declaresExportMode', () => {
    it('is true for a top-level Mode key', () => {
        assert.equal(declaresExportMode(doc('Title: T\nMode: pdf')), true);
    });

    it('accepts any casing and spacing', () => {
        assert.equal(declaresExportMode(doc('mode : html')), true);
        assert.equal(declaresExportMode(doc('MODE:\tpdf,html')), true);
    });

    it('is false for an indented Mode — the CLI would not read it either', () => {
        // The whole point of anchoring to the line start: a `Mode:` nested under
        // `Document Info:` is a different key, and exporting on it would run on
        // documents that never asked to be exported.
        assert.equal(declaresExportMode(doc('Document Info:\n    Mode: pdf')), false);
    });

    it('is false for a README with no frontmatter — the common case', () => {
        assert.equal(declaresExportMode('# README\n\nSome notes.\n'), false);
    });

    it('does not see a Mode key in the body', () => {
        assert.equal(declaresExportMode(doc('Title: T', '\nMode: pdf\n')), false);
    });
});

describe('optsOutOfExportOnSave', () => {
    for (const value of ['false', 'no', 'off', '0', 'FALSE', ' No ', '"false"', "'off'"]) {
        it(`opts out on ${JSON.stringify(value)}`, () => {
            assert.equal(optsOutOfExportOnSave(doc(`Mode: pdf\nExport On Save: ${value}`)), true);
        });
    }

    for (const value of ['true', 'yes', 'on', '1']) {
        it(`stays opted in on ${JSON.stringify(value)}`, () => {
            assert.equal(optsOutOfExportOnSave(doc(`Mode: pdf\nExport On Save: ${value}`)), false);
        });
    }

    it('stays opted in when the key is absent', () => {
        assert.equal(optsOutOfExportOnSave(doc('Mode: pdf')), false);
    });

    it('stays opted in when there is no frontmatter at all', () => {
        assert.equal(optsOutOfExportOnSave('# Notes\n'), false);
    });

    it('shares the CLI\'s false vocabulary, so there is one set of spellings to remember', () => {
        // Same words `parseOverride`/`parseBool` accept on the CLI side.
        assert.equal(optsOutOfExportOnSave(doc('Export On Save: nope')), false,
            'an unrecognised word is not an opt-out');
    });
});

describe('hasFrontmatter', () => {
    it('is true for a document that opens with a fence', () => {
        assert.equal(hasFrontmatter('---\nTitle: T\n---\n'), true);
        assert.equal(hasFrontmatter('﻿---\r\nTitle: T\r\n---\r\n'), true);
    });

    it('is false otherwise', () => {
        assert.equal(hasFrontmatter('# Heading\n'), false);
        assert.equal(hasFrontmatter('\n---\nTitle: T\n---\n'), false);
    });
});

describe('frontmatterTemplate', () => {
    it('is a document the extension\'s own reader recognises', () => {
        const t = frontmatterTemplate('2026-01-15');
        assert.equal(hasFrontmatter(t), true);
        assert.equal(declaresExportMode(t), true, 'the template must produce a document that exports');
    });

    it('stamps the date it is given in both places', () => {
        const t = frontmatterTemplate('2026-01-15');
        assert.equal((t.match(/2026-01-15/g) ?? []).length, 2);
    });
});

describe('isOwnCli', () => {
    /** Builds `<name>/dist/index.js` with the given package manifest beside it. */
    const project = (name: string, manifest: string | null): string => {
        const root = path.join(dir, name);
        fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'console.log(1)');
        if (manifest !== null) fs.writeFileSync(path.join(root, 'package.json'), manifest);
        return path.join(root, 'dist', 'index.js');
    };

    it('accepts a real checkout of this tool', () => {
        assert.equal(isOwnCli(project('ours', '{"name":"platen-markdown-export"}')), true);
    });

    it('rejects someone else\'s project that happens to build to dist/index.js', () => {
        // The case that actually happens: almost every TypeScript project does.
        assert.equal(isOwnCli(project('theirs', '{"name":"some-other-tool"}')), false);
    });

    it('rejects a manifest that is not JSON', () => {
        assert.equal(isOwnCli(project('broken', 'not json{')), false);
    });

    it('rejects a dist with no manifest beside it', () => {
        assert.equal(isOwnCli(project('bare', null)), false);
    });

    it('rejects a manifest with no name', () => {
        assert.equal(isOwnCli(project('nameless', '{"version":"1.0.0"}')), false);
    });

    it('rejects a path that does not exist', () => {
        assert.equal(isOwnCli(path.join(dir, 'nothing', 'dist', 'index.js')), false);
    });

    it('accepts the real repository this extension lives in', () => {
        // Not a fixture: the actual layout resolveCli's dev fallback walks —
        // out/tests -> out -> vscode-extension -> the repo root's manifest.
        assert.equal(isOwnCli(path.join(__dirname, '..', '..', '..', 'dist', 'index.js')), true);
    });
});

describe('usableCandidate', () => {
    it('requires the file to exist as well as to identify itself', () => {
        const root = path.join(dir, 'missing-dist');
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), '{"name":"platen-markdown-export"}');
        const candidate = path.join(root, 'dist', 'index.js');

        assert.equal(isOwnCli(candidate), true, 'the manifest alone says yes');
        assert.equal(usableCandidate(candidate), false, 'but there is no file to run');
    });
});

describe('quoteArg', () => {
    it('quotes an argument containing a space', () => {
        assert.equal(quoteArg('/tmp/My Docs/report.md'), '"/tmp/My Docs/report.md"');
    });

    it('leaves an ordinary argument bare', () => {
        assert.equal(quoteArg('--quiet'), '--quiet');
    });
});

describe('EXIT_MESSAGES', () => {
    // Read from the CLI's own help text rather than restated here. This was a
    // hardcoded ['1'..'5'] and it went stale the moment the CLI grew exit 6 —
    // the extension would have shown "Exited with code 6" for a documented
    // failure. A list two packages have to agree on by hand is the same shape as
    // the versions `check:versions` guards and the frontmatter template's drift
    // test: keep the copy, but make it fail when it drifts.
    const cliHelp = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'src', 'cli.ts'), 'utf8');
    const documented = [...cliHelp.matchAll(/^\s{2}([1-9])\s{2}\S/gm)].map((m) => m[1]).sort();

    it('finds the exit codes in the CLI help, so this test cannot pass vacuously', () => {
        assert.ok(documented.length >= 5, `parsed only ${documented.length} exit codes from cli.ts`);
    });

    it('explains every exit code the CLI documents', () => {
        assert.deepEqual(Object.keys(EXIT_MESSAGES).sort(), documented);
        for (const code of documented) {
            assert.ok(EXIT_MESSAGES[Number(code)].length > 0, `code ${code} needs a message`);
        }
    });
});

describe('buildCliArgs', () => {
    // Ordinary data-shaping that decides what actually runs — the difference
    // between exporting and cutting a release is one element of this array — and
    // none of it was reachable by a test while it read the vscode config itself.
    it('passes only the settings that are set', () => {
        assert.deepEqual(buildCliArgs({}, null, '/docs/a.md', false), ['/docs/a.md']);
    });

    it('maps each setting to its flag', () => {
        const args = buildCliArgs(
            { theme: 'modern', mode: 'pdf', stylesheet: 's.css', dpi: 150,
              openAfterExport: true, noBump: true, quiet: true, strict: true },
            null, '/docs/a.md', false);
        assert.deepEqual(args, [
            '--theme', 'modern', '--mode', 'pdf', '--stylesheet', 's.css', '--dpi', '150',
            '--open', '--no-bump', '--quiet', '--strict', '/docs/a.md',
        ]);
    });

    it('lets a per-command mode override the configured one', () => {
        const args = buildCliArgs({ mode: 'pdf' }, 'html', '/docs/a.md', false);
        assert.ok(args.includes('html'));
        assert.ok(!args.includes('pdf'));
    });

    it('adds --release only when asked', () => {
        assert.ok(!buildCliArgs({}, null, '/a.md', false).includes('--release'));
        assert.ok(buildCliArgs({}, null, '/a.md', true).includes('--release'));
    });

    it('ignores blank and zero settings rather than passing empty flags', () => {
        const args = buildCliArgs({ theme: '   ', mode: '', stylesheet: '', dpi: 0 }, null, '/a.md', false);
        assert.deepEqual(args, ['/a.md']);
    });

    it('passes a non-default infographic icon provider', () => {
        assert.deepEqual(buildCliArgs({ infographicIcons: 'weavefox' }, null, '/a.md', false),
            ['--infographic-icons', 'weavefox', '/a.md']);
        assert.deepEqual(buildCliArgs({ infographicIcons: 'none' }, null, '/a.md', false),
            ['--infographic-icons', 'none', '/a.md']);
    });

    it('passes no icon flag for the default, so an older CLI and EXPORT_INFOGRAPHIC_ICONS both still work', () => {
        assert.deepEqual(buildCliArgs({ infographicIcons: DEFAULT_INFOGRAPHIC_ICONS }, null, '/a.md', false), ['/a.md']);
        assert.deepEqual(buildCliArgs({ infographicIcons: '  ' }, null, '/a.md', false), ['/a.md']);
    });

    it('puts the input last and extraArgs just before it', () => {
        // extraArgs is the user's escape hatch, so it comes after everything the
        // settings produced; the input is positional and must be final.
        const args = buildCliArgs({ theme: 't', extraArgs: ['--dpi', '600'] }, null, '/docs/a.md', false);
        assert.equal(args[args.length - 1], '/docs/a.md');
        assert.deepEqual(args.slice(-3), ['--dpi', '600', '/docs/a.md']);
    });
});

describe('infographic icon provider', () => {
    it('defaults to Iconify, as the CLI does', () => {
        assert.equal(DEFAULT_INFOGRAPHIC_ICONS, 'iconify');
    });

    it('the WeaveFox warning says where the data goes, and what goes there', () => {
        assert.match(WEAVEFOX_WARNING, /www\.weavefox\.cn/);
        assert.match(WEAVEFOX_WARNING, /Ant Group/);
        assert.match(WEAVEFOX_WARNING, /icon names and search terms/);
        assert.match(WEAVEFOX_WARNING, /servers in China/);
    });

    it('the setting is machine-scoped and matches the CLI\'s providers', () => {
        // A repository must not be able to opt this machine into WeaveFox.
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
        const setting = pkg.contributes.configuration.properties['platenMarkdownExport.infographicIcons'];
        assert.equal(setting.scope, 'machine');
        assert.equal(setting.default, DEFAULT_INFOGRAPHIC_ICONS);
        assert.deepEqual(setting.enum, ['iconify', 'weavefox', 'none']);
        assert.match(setting.markdownDescription, /China/);
    });
});

describe('hasConfiguredMode', () => {
    // Decides whether a document with no `Mode:` still exports on save.
    it('is false with nothing configured', () => {
        assert.equal(hasConfiguredMode({}), false);
        assert.equal(hasConfiguredMode({ mode: '  ' }), false);
    });

    it('is true for a configured mode', () => {
        assert.equal(hasConfiguredMode({ mode: 'pdf' }), true);
    });

    it('is true for a mode forced through extraArgs, in either spelling', () => {
        assert.equal(hasConfiguredMode({ extraArgs: ['--mode', 'html'] }), true);
        assert.equal(hasConfiguredMode({ extraArgs: ['--mode=html'] }), true);
        assert.equal(hasConfiguredMode({ extraArgs: ['--quiet'] }), false);
    });
});


// ── Theme search path ─────────────────────────────────────────────────────────

describe('themePathArgs', () => {
    it('emits one flag per root', () => {
        assert.deepEqual(themePathArgs(['/a', '/b']),
                         ['--theme-path', '/a', '--theme-path', '/b']);
    });

    it('is empty for no roots', () => {
        assert.deepEqual(themePathArgs([]), []);
        assert.deepEqual(themePathArgs(undefined), []);
    });

    it('drops blank entries an array setting collects by hand', () => {
        // `--theme-path ""` is a usage error the user did not commit.
        assert.deepEqual(themePathArgs(['', '   ', '/a']), ['--theme-path', '/a']);
    });

    it('does not join roots into one delimited value', () => {
        // A Windows path carries a drive colon, so joining then re-splitting is a
        // round trip through exactly the ambiguity that would break it.
        const args = themePathArgs(['C:\\themes', 'D:\\more']);
        assert.deepEqual(args, ['--theme-path', 'C:\\themes', '--theme-path', 'D:\\more']);
    });

    it('reaches the export command line ahead of --theme', () => {
        const args = buildCliArgs({ themePaths: ['/roots'], theme: 'acme' }, null, 'doc.md', false);
        assert.ok(args.indexOf('--theme-path') < args.indexOf('--theme'));
        assert.deepEqual(args.slice(0, 4), ['--theme-path', '/roots', '--theme', 'acme']);
    });
});

describe('parseThemeList', () => {
    const entry = { name: 'acme', dir: '/x/acme', source: 'external', root: '/x' };

    it('parses the CLI listing', () => {
        assert.deepEqual(parseThemeList(JSON.stringify([entry])), [entry]);
    });

    it('returns nothing for a non-JSON answer', () => {
        // An older CLI on the PATH predates --json and prints the human listing;
        // that has to degrade to an empty picker, not throw inside a command.
        assert.deepEqual(parseThemeList('Available themes:\n  default'), []);
        assert.deepEqual(parseThemeList(''), []);
    });

    it('returns nothing when the JSON is not an array', () => {
        assert.deepEqual(parseThemeList('{"name":"acme"}'), []);
    });

    it('drops entries missing the fields a picker needs', () => {
        assert.deepEqual(parseThemeList(JSON.stringify([entry, { name: 'x' }, null, 'nope'])), [entry]);
    });

    it('drops an entry whose source is not one of the two known values', () => {
        assert.deepEqual(parseThemeList(JSON.stringify([{ ...entry, source: 'other' }])), []);
    });
});

// ── Release notes ─────────────────────────────────────────────────────────────

describe('shouldPromptForReleaseNote', () => {
    it('prompts when the CLI says the note is missing', () => {
        assert.equal(shouldPromptForReleaseNote({ needsReleaseNote: true }), true);
    });

    it('does not prompt when the revision already carries one', () => {
        // A remark that is already written is not improved by being asked about,
        // and prompting every time turns a two-click release into a dialog you
        // learn to dismiss.
        assert.equal(shouldPromptForReleaseNote({ needsReleaseNote: false }), false);
    });

    it('does not prompt when the document could not be read', () => {
        // --release will report that problem itself, in its own words.
        assert.equal(shouldPromptForReleaseNote(null), false);
    });

    it('falls back to released + empty remarks for an older CLI', () => {
        assert.equal(shouldPromptForReleaseNote({ released: true, lastRemarks: '' }), true);
        assert.equal(shouldPromptForReleaseNote({ released: true, lastRemarks: '   ' }), true);
        assert.equal(shouldPromptForReleaseNote({ released: true, lastRemarks: 'done' }), false);
        assert.equal(shouldPromptForReleaseNote({ released: false, lastRemarks: '' }), false);
    });
});

describe('parseDocumentInfo', () => {
    it('parses an --inspect answer', () => {
        const info = parseDocumentInfo('{"title":"T","released":true,"lastRemarks":null}');
        assert.equal(info?.title, 'T');
        assert.equal(info?.released, true);
    });

    it('returns null rather than a default object when it cannot parse', () => {
        // The caller has to tell "needs a note" apart from "I could not find
        // out", and those lead to different behaviour.
        assert.equal(parseDocumentInfo('not json'), null);
        assert.equal(parseDocumentInfo('[1,2]'), null);
        assert.equal(parseDocumentInfo(''), null);
    });
});

describe('buildCliArgs --release-note', () => {
    it('passes the note with the release', () => {
        const args = buildCliArgs({}, null, 'doc.md', true, 'signed off');
        assert.ok(args.includes('--release'));
        assert.deepEqual(args.slice(args.indexOf('--release-note'), args.indexOf('--release-note') + 2),
                         ['--release-note', 'signed off']);
    });

    it('omits an empty note — that is the same as none', () => {
        // An empty --release-note value is a usage error in the CLI, and an empty
        // box means "release without a note", which is the old behaviour.
        for (const note of ['', '   ', null, undefined]) {
            const args = buildCliArgs({}, null, 'doc.md', true, note);
            assert.ok(!args.includes('--release-note'), `note ${JSON.stringify(note)} should be dropped`);
        }
    });

    it('never passes a note without --release', () => {
        // The CLI rejects the pair; sending it would turn a plain export into a
        // usage error.
        const args = buildCliArgs({}, null, 'doc.md', false, 'signed off');
        assert.ok(!args.includes('--release-note'));
        assert.ok(!args.includes('--release'));
    });

    it('trims the note', () => {
        const args = buildCliArgs({}, null, 'doc.md', true, '  signed off  ');
        assert.equal(args[args.indexOf('--release-note') + 1], 'signed off');
    });
});

// ── Wizard ────────────────────────────────────────────────────────────────────

describe('applyWizardFeatures', () => {
    it('sets only the picked features', () => {
        const out = applyWizardFeatures({ title: 'T' }, ['Numbered headings', 'List of tables']);
        assert.equal(out.numberedHeadings, true);
        assert.equal(out.listOfTables, true);
        assert.equal(out.runningHeader, undefined);
        assert.equal(out.title, 'T', 'existing answers survive');
    });

    it('leaves an unpicked feature undefined, not false', () => {
        // The CLI omits an unanswered key entirely; writing
        // `Numbered Headings: false` is noise the author has to read and decide
        // about.
        const out = applyWizardFeatures({}, []);
        for (const f of WIZARD_FEATURES) { assert.equal(out[f.key], undefined, f.label); }
    });

    it('ignores a label that is not a feature', () => {
        assert.deepEqual(applyWizardFeatures({}, ['Nonsense']), {});
    });

    it('offers only features the frontmatter reference documents', () => {
        // Each label maps to a real answers key; a typo here would silently
        // produce a document control that does nothing.
        const keys = ['numberedHeadings', 'runningHeader', 'listOfTables', 'listOfFigures', 'codeLineNumbers'];
        assert.deepEqual(WIZARD_FEATURES.map(f => f.key).sort(), [...keys].sort());
    });
});

describe('suggestFileName', () => {
    it('turns a title into a filename', () => {
        assert.equal(suggestFileName('Q3 Report'), 'Q3 Report.md');
    });

    it('removes characters a filesystem would refuse', () => {
        assert.equal(suggestFileName('Q3: Report/Draft'), 'Q3 Report Draft.md');
        assert.equal(suggestFileName('a<b>c|d?e*f"g'), 'a b c d e f g.md');
        assert.equal(suggestFileName('back\\slash'), 'back slash.md');
    });

    it('drops a trailing dot or space, which Windows silently strips', () => {
        assert.equal(suggestFileName('Report.'), 'Report.md');
        assert.equal(suggestFileName('Report '), 'Report.md');
    });

    it('collapses the whitespace it introduced', () => {
        assert.equal(suggestFileName('a  :  b'), 'a b.md');
    });

    it('returns null when nothing usable is left', () => {
        assert.equal(suggestFileName(''), null);
        assert.equal(suggestFileName('///'), null);
        assert.equal(suggestFileName(undefined), null);
    });
});

describe('validateTitle', () => {
    it('accepts an ordinary title', () => {
        assert.equal(validateTitle('Q3 Report'), null);
    });

    it('accepts punctuation the YAML writer will quote for us', () => {
        // A colon or an apostrophe is ordinary in a title; `yamlScalar` in the
        // CLI quotes whatever needs quoting, so rejecting them here would be
        // inventing a restriction the format does not have.
        assert.equal(validateTitle('Q3 Report: Draft'), null);
        assert.equal(validateTitle("O'Brien's report"), null);
    });

    it('rejects an empty title', () => {
        assert.ok(validateTitle('')); 
        assert.ok(validateTitle('   '));
    });

    it('rejects an absurdly long one', () => {
        assert.ok(validateTitle('x'.repeat(201)));
    });
});


describe('themeLabel', () => {
    const entry = (name: string, displayName?: string) =>
        ({ name, displayName, dir: `/x/${name}`, source: 'external' as const, root: '/x' });

    it('shows the folder name alone when the theme agrees with it', () => {
        assert.equal(themeLabel(entry('default', 'default')), 'default');
    });

    it('shows what the theme calls itself when that differs', () => {
        // Every shipped theme disagrees with its folder, so a picker listing
        // only folder names leaves you guessing which is the brand you know.
        assert.equal(themeLabel(entry('markedapp-byword', 'Byword')), 'markedapp-byword (Byword)');
        assert.equal(themeLabel(entry('acme-theme', 'Acme')), 'acme-theme (Acme)');
    });

    it('treats a case-only difference as agreement', () => {
        assert.equal(themeLabel(entry('default', 'Default')), 'default');
    });

    it('falls back to the folder name for an older CLI that reports no alias', () => {
        assert.equal(themeLabel(entry('acme')), 'acme');
    });
});

describe('parseThemeList with aliases', () => {
    it('keeps displayName when the CLI reports it', () => {
        const raw = JSON.stringify([
            { name: 'acme-theme', displayName: 'Acme', dir: '/x/acme-theme', source: 'external', root: '/x' },
        ]);
        assert.equal(parseThemeList(raw)[0].displayName, 'Acme');
    });

    it('still accepts an entry without one', () => {
        // displayName is additive; an older CLI on the PATH omits it entirely.
        const raw = JSON.stringify([{ name: 'acme', dir: '/x/acme', source: 'external', root: '/x' }]);
        assert.equal(parseThemeList(raw).length, 1);
        assert.equal(parseThemeList(raw)[0].displayName, undefined);
    });
});


// ── Export on save ────────────────────────────────────────────────────────────

/**
 * Reported as "the export does not trigger on save". It did — the outputs were
 * timestamped to the same second as the save. What had happened was that a
 * release renamed them from `_Rev4` to `_Rev5`, so the file being watched
 * stopped changing, and a silent feature gives you nothing to check against.
 *
 * These pin the rule itself, now that the status bar reads the same predicate
 * the handler does and the two can no longer disagree about what a save will do.
 */
describe('shouldExportOnSave', () => {
    const doc = (extra = '') => `---\nTitle: T\nMode: html\n${extra}---\n\n# T\n`;

    it('exports a document that declares a Mode', () => {
        assert.equal(shouldExportOnSave(doc(), {}, true), true);
    });

    it('does not export when the setting is off', () => {
        assert.equal(shouldExportOnSave(doc(), {}, false), false);
    });

    it('does not export a document with no Mode', () => {
        // Otherwise saving any .md — a README, a changelog — spawns a process
        // that reads the file and exits with nothing to do.
        assert.equal(shouldExportOnSave('# Just notes\n', {}, true), false);
    });

    it('exports a document with no Mode when settings force one', () => {
        assert.equal(shouldExportOnSave('# Just notes\n', { mode: 'html' }, true), true);
    });

    it('honours a per-document opt-out', () => {
        assert.equal(shouldExportOnSave(doc('Export On Save: false\n'), {}, true), false);
    });

    it('lets the opt-out beat a configured mode', () => {
        // The document is the more specific statement, and the one a colleague
        // reading the file can see.
        assert.equal(shouldExportOnSave(doc('Export On Save: false\n'), { mode: 'html' }, true), false);
    });
});

describe('exportOnSaveReason', () => {
    const doc = (extra = '') => `---\nTitle: T\nMode: html\n${extra}---\n\n# T\n`;

    it('is null when a save will export', () => {
        assert.equal(exportOnSaveReason(doc(), {}, true), null);
    });

    it('names the setting when it is off', () => {
        // "Off" and "this document has no Mode" send you to different places.
        assert.match(exportOnSaveReason(doc(), {}, false) ?? '', /exportOnSave/);
    });

    it('names the missing Mode key', () => {
        assert.match(exportOnSaveReason('# Notes\n', {}, true) ?? '', /Mode:/);
    });

    it('names the per-document opt-out', () => {
        assert.match(exportOnSaveReason(doc('Export On Save: false\n'), {}, true) ?? '',
                     /Export On Save/);
    });

    it('agrees with shouldExportOnSave in every case', () => {
        // The indicator and the behaviour are the same question asked twice;
        // this is what stops them drifting apart again.
        for (const text of [doc(), doc('Export On Save: false\n'), '# Notes\n']) {
            for (const settings of [{}, { mode: 'html' }]) {
                for (const enabled of [true, false]) {
                    assert.equal(exportOnSaveReason(text, settings, enabled) === null,
                                 shouldExportOnSave(text, settings, enabled),
                                 `disagreed for ${JSON.stringify({ text, settings, enabled })}`);
                }
            }
        }
    });
});

// ── Runtime dependencies ──────────────────────────────────────────────────────

describe('parseSetupStatus', () => {
    // Exactly what `--check-setup --json` prints: the CLI's result line pads the
    // object with blank lines and indents its first line.
    const REPORT = '\n  {\n  "components": [\n    { "id": "weasyprint", "name": "WeasyPrint", "installed": true },\n'
        + '    { "id": "chromium", "name": "Chromium", "installed": false },\n'
        + '    { "id": "drawio", "name": "draw.io", "installed": false }\n  ]\n}\n\n';

    it('reads the report as the CLI prints it', () => {
        assert.deepEqual(parseSetupStatus(REPORT), [
            { id: 'weasyprint', name: 'WeasyPrint', installed: true },
            { id: 'chromium', name: 'Chromium', installed: false },
            { id: 'drawio', name: 'draw.io', installed: false },
        ]);
    });

    it('is null for an older CLI, which refuses the flag instead of reporting', () => {
        assert.equal(parseSetupStatus('Error: unknown option "--check-setup"\n\nUsage: …'), null);
        assert.equal(parseSetupStatus(''), null);
    });

    it('is null for JSON that is not the report, rather than guessing', () => {
        assert.equal(parseSetupStatus('{"theme":"default","styles":[]}'), null);
        assert.equal(parseSetupStatus('{"components":[{"id":"chromium","installed":"yes"}]}'), null);
        assert.equal(parseSetupStatus('{ not json }'), null);
    });
});

describe('dependenciesWithoutNode', () => {
    it('puts Node.js first and lists Chromium as missing, since it cannot be checked without Node', () => {
        const deps = dependenciesWithoutNode({ weasyprint: true, drawio: false });
        assert.deepEqual(deps.map(d => [d.id, d.installed]), [
            ['node', false], ['weasyprint', true], ['chromium', false], ['drawio', false],
        ]);
    });
});

describe('nodeVersionAtLeast', () => {
    it('compares major, minor and patch as numbers, with or without a leading v', () => {
        assert.equal(nodeVersionAtLeast('20.9.0', '20.9.0'), true);
        assert.equal(nodeVersionAtLeast('v20.10.0', '20.9.0'), true);
        assert.equal(nodeVersionAtLeast('24.22.1', CLI_MIN_NODE), true);
        assert.equal(nodeVersionAtLeast('20.8.9', '20.9.0'), false);
        assert.equal(nodeVersionAtLeast('18.18.2', CLI_MIN_NODE), false);
    });

    it('says no to a version it cannot read', () => {
        assert.equal(nodeVersionAtLeast('', CLI_MIN_NODE), false);
        assert.equal(nodeVersionAtLeast('latest', CLI_MIN_NODE), false);
    });
});

describe('nodeRuntime', () => {
    const modern = { execPath: '/Applications/Code Helper (Plugin)', nodeVersion: '22.15.1' };
    const old    = { execPath: '/Applications/Code Helper (Plugin)', nodeVersion: '18.15.0' };

    it("runs on VS Code's own runtime when no nodePath is set, so no Node.js install is needed", () => {
        for (const unset of [undefined, '', '   ']) {
            assert.deepEqual(nodeRuntime(unset, modern),
                { command: modern.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, host: true });
        }
    });

    it('takes a nodePath the user set at face value, with nothing added to its environment', () => {
        assert.deepEqual(nodeRuntime('/opt/homebrew/bin/node', modern),
            { command: '/opt/homebrew/bin/node', env: {}, host: false });
        assert.deepEqual(nodeRuntime('node', modern), { command: 'node', env: {}, host: false });
    });

    it("falls back to node on PATH when VS Code's runtime is older than the CLI supports", () => {
        assert.deepEqual(nodeRuntime(undefined, old), { command: 'node', env: {}, host: false });
    });
});

describe('needsHomebrewFirst', () => {
    it('stops a Mac with no Homebrew whose WeasyPrint is missing or unknown', () => {
        assert.equal(needsHomebrewFirst('darwin', false, true), true);
        assert.equal(needsHomebrewFirst('darwin', false, null), true);
    });

    it('lets setup run when Homebrew is there, WeasyPrint is already installed, or it is not a Mac', () => {
        assert.equal(needsHomebrewFirst('darwin', true, true), false);
        assert.equal(needsHomebrewFirst('darwin', false, false), false);
        assert.equal(needsHomebrewFirst('win32', false, true), false);
        assert.equal(needsHomebrewFirst('linux', false, null), false);
    });

    it("offers Homebrew's own installer from its own host", () => {
        assert.match(HOMEBREW_INSTALL_COMMAND, /^\/bin\/bash -c "\$\(curl -fsSL https:\/\/raw\.githubusercontent\.com\/Homebrew\/install\/HEAD\/install\.sh\)"$/);
    });
});

describe('joinNames', () => {
    it('reads like a sentence at every length', () => {
        assert.equal(joinNames([]), '');
        assert.equal(joinNames(['Node.js']), 'Node.js');
        assert.equal(joinNames(['Node.js', 'Chromium']), 'Node.js and Chromium');
        assert.equal(joinNames(['Node.js', 'WeasyPrint', 'Chromium']), 'Node.js, WeasyPrint and Chromium');
    });
});

describe('dependencyPromptMessage', () => {
    const dep = (name: string): Dependency => ({ id: name.toLowerCase(), name, installed: false });

    it('names every missing dependency in the one question', () => {
        const message = dependencyPromptMessage([dep('Node.js'), dep('WeasyPrint'), dep('Chromium'), dep('draw.io')]);
        assert.match(message, /needs Node\.js, WeasyPrint, Chromium and draw\.io /);
        assert.match(message, /Install them now\?$/);
    });

    it('says "it" for a single dependency', () => {
        assert.match(dependencyPromptMessage([dep('Chromium')]), /needs Chromium .*Install it now\?$/);
    });
});

describe('shouldAskAboutDependencies', () => {
    const missing = (...ids: string[]): Dependency[] => ids.map(id => ({ id, name: id, installed: false }));

    it('asks when something missing has not been declined', () => {
        assert.equal(shouldAskAboutDependencies(missing('chromium'), []), true);
    });

    it('stays quiet when everything missing was declined', () => {
        assert.equal(shouldAskAboutDependencies(missing('drawio'), ['drawio']), false);
        assert.equal(shouldAskAboutDependencies([], []), false);
    });

    it('asks again when something new goes missing after a decline', () => {
        assert.equal(shouldAskAboutDependencies(missing('drawio', 'chromium'), ['drawio']), true);
    });
});

describe('nodeInstallFailure', () => {
    it('hands Linux a command to run, since sudo cannot prompt from the extension', () => {
        const linux = nodeInstallFailure('linux');
        assert.equal(linux.command, 'sudo apt-get install -y nodejs npm');
        assert.match(linux.message, /administrator rights/);
    });

    it('points Windows and macOS at an installer instead', () => {
        assert.equal(nodeInstallFailure('win32').command, undefined);
        assert.match(nodeInstallFailure('win32').message, /nodejs\.org.*Add to PATH/);
        assert.match(nodeInstallFailure('darwin').message, /Homebrew/);
    });
});

describe('installResultMessage', () => {
    it('names what was installed when everything worked', () => {
        assert.equal(installResultMessage(['WeasyPrint', 'Chromium'], []),
            'Platen Markdown Export: installed WeasyPrint and Chromium.');
    });

    it('names what failed and what still got installed', () => {
        const message = installResultMessage(['WeasyPrint'], ['draw.io']);
        assert.match(message, /could not install draw\.io\. WeasyPrint was installed\./);
    });

    it('has something to say when the CLI could not report what it installed', () => {
        assert.equal(installResultMessage([], []), 'Platen Markdown Export: setup finished.');
    });
});

describe('missingKey', () => {
    const deps = (...ids: string[]): Dependency[] => ids.map(id => ({ id, name: id, installed: false }));

    it('is the same key however the set is ordered', () => {
        assert.equal(missingKey(deps('chromium', 'node')), missingKey(deps('node', 'chromium')));
    });

    it('differs once the set does, so a changed set is asked about again', () => {
        assert.notEqual(missingKey(deps('chromium')), missingKey(deps('chromium', 'drawio')));
    });
});

// ── Wizard helpers ────────────────────────────────────────────────────────────

describe('wizard helpers', () => {
    const themes: ThemeEntry[] = [
        { name: 'default', displayName: 'Default', dir: '/b/default', source: 'builtin', root: '/b' },
        { name: 'markedapp-byword', displayName: 'Byword', dir: '/b/markedapp-byword', source: 'builtin', root: '/b' },
        { name: 'acme-theme', displayName: 'Acme', dir: '/ext/acme-theme', source: 'external', root: '/ext' },
        { name: 'legacy', dir: '/old/legacy', source: 'external', root: '/old' },
    ];

    it('labels themes by folder, describes their own name and source', () => {
        const items = themePickItems(themes);
        assert.deepEqual(items.map(i => i.label), ['default', 'markedapp-byword', 'acme-theme', 'legacy']);
        assert.equal(items[0].description, 'built-in', 'a name that only differs in case is not repeated');
        assert.equal(items[1].description, '(Byword) · built-in');
        assert.equal(items[2].description, '(Acme) · external');
        assert.equal(items[2].detail, '/ext/acme-theme', 'an external theme shows where it lives');
        assert.equal(items[0].detail, undefined);
    });

    it('writes the theme\'s own name, falling back to the folder for an older CLI', () => {
        assert.equal(themeAnswer(themes, 'acme-theme'), 'Acme');
        assert.equal(themeAnswer(themes, 'legacy'), 'legacy');
        assert.equal(themeAnswer(themes, 'not-listed'), 'not-listed');
    });

    it('parses --list-styles --json and degrades to no styles', () => {
        assert.deepEqual(parseStyleList('{"theme":"default","styles":["Navy","Grey"]}'), ['Navy', 'Grey']);
        for (const bad of [null, '', 'Available styles in theme "default":\n  Navy', '{"styles":"Navy"}', '[]'])
            assert.deepEqual(parseStyleList(bad), [], String(bad));
        assert.deepEqual(parseStyleList('{"styles":["Navy",3,null]}'), ['Navy']);
    });

    it('offers modes the CLI accepts', () => {
        for (const { label } of MODE_CHOICES)
            for (const mode of label.split(',').map(m => m.trim()))
                assert.ok(['pdf', 'html'].includes(mode), mode);
    });

    it('puts the title under the frontmatter as the first heading', () => {
        assert.equal(newDocumentContent('---\nTitle: T\n---\n\n', 'T'), '---\nTitle: T\n---\n\n# T\n\n');
        assert.equal(newDocumentContent('---\n---\n', undefined), '---\n---\n');
    });

    it('treats only .md and .markdown as Markdown', () => {
        assert.ok(MARKDOWN_ONLY_EXT.has('.md') && MARKDOWN_ONLY_EXT.has('.markdown'));
        assert.ok(!MARKDOWN_ONLY_EXT.has('.html'));
    });
});

// ── Template helpers ──────────────────────────────────────────────────────────

describe('template helpers', () => {
    const report: TemplateInfo = {
        name: 'report', description: 'Formal report', file: '/t/report/template.md', source: 'builtin',
        sets: ['Theme', 'Style', 'Classification'], theme: 'default',
    };
    const ours: TemplateInfo = {
        name: 'offer', description: 'Our offer', file: '/ext/offer/template.md', source: 'external',
        sets: ['mode'], theme: null,
    };

    it('parses --list-templates --json and degrades to none', () => {
        const json = JSON.stringify([{ ...report, dir: 'ignored' }, { name: 'broken' }, { ...ours, sets: ['mode', 3] }]);
        assert.deepEqual(parseTemplateList(json), [report, ours]);
        for (const bad of [null, '', 'Error: unknown option "--list-templates"', '{}', '[null]'])
            assert.deepEqual(parseTemplateList(bad), [], String(bad));
    });

    it('offers a blank document first, then each template', () => {
        const items = templatePickItems([report, ours]);
        assert.deepEqual(items.map(i => i.label), [BLANK_TEMPLATE, 'report', 'offer']);
        assert.equal(items[2].description, 'Our offer · external');
        assert.equal(items[2].detail, '/ext/offer/template.md');
        assert.equal(items[1].detail, undefined);
    });

    it('skips the questions a template already answers, case-insensitively', () => {
        assert.deepEqual(wizardQuestions(null), ['title', 'author', 'theme', 'style', 'mode']);
        assert.deepEqual(wizardQuestions(report), ['title', 'author', 'mode']);
        assert.deepEqual(wizardQuestions(ours), ['title', 'author', 'theme', 'style']);
        assert.ok(templateSets(ours, 'Mode') && !templateSets(null, 'Mode'));
    });

    it('splits rendered output into frontmatter and body', () => {
        const doc = '---\nTitle: T\n---\n\n# T\n\n## Agenda\n';
        assert.deepEqual(splitScaffold(doc), { frontmatter: '---\nTitle: T\n---\n\n', body: '# T\n\n## Agenda\n' });
        assert.deepEqual(splitScaffold('---\r\nTitle: T\r\n---\r\n'), { frontmatter: '---\r\nTitle: T\r\n---\r\n', body: '' });
        assert.deepEqual(splitScaffold('no frontmatter'), { frontmatter: 'no frontmatter', body: '' });
    });
});

describe('mcpServerScript', () => {
    const ext = path.join('/x', 'ext');
    const packaged = path.join(ext, ...MCP_SERVER_PACKAGED);
    const dev = path.join('/x', 'mcp-server', 'out', 'index.js');

    it('prefers the bundle inside the packaged extension', () => {
        assert.equal(mcpServerScript(ext, () => true), packaged);
    });
    it('falls back to the sibling mcp-server build when run from the repo', () => {
        assert.equal(mcpServerScript(ext, p => p === dev), dev);
    });
    it('is null when neither exists, so no server is offered', () => {
        assert.equal(mcpServerScript(ext, () => false), null);
    });
});

describe('mcpServerEnv', () => {
    it('passes the env setting through and names a .js CLI', () => {
        assert.deepEqual(mcpServerEnv({ env: { A: '1' }, cliScript: '/c/dist/index.js' }),
            { A: '1', PLATEN_CLI: '/c/dist/index.js' });
    });
    it('leaves a CLI binary on PATH to the server\'s own fallback', () => {
        assert.deepEqual(mcpServerEnv({ cliScript: 'platen-markdown-export' }), {});
    });
    it('turns themePaths into EXPORT_THEME_PATH, keeping an existing value after them', () => {
        assert.equal(mcpServerEnv({ themePaths: [' /t1 ', '', '/t2'], inheritedThemePath: '/old', delimiter: ':' })
            .EXPORT_THEME_PATH, '/t1:/t2:/old');
        assert.equal(mcpServerEnv({ themePaths: ['/t1'], env: { EXPORT_THEME_PATH: '/set' }, delimiter: ':' })
            .EXPORT_THEME_PATH, '/t1:/set');
    });
    it('carries the infographic-icons privacy choice, but not the default', () => {
        assert.equal(mcpServerEnv({ infographicIcons: 'none' }).EXPORT_INFOGRAPHIC_ICONS, 'none');
        assert.equal(mcpServerEnv({ infographicIcons: ' weavefox ' }).EXPORT_INFOGRAPHIC_ICONS, 'weavefox');
        assert.equal('EXPORT_INFOGRAPHIC_ICONS' in mcpServerEnv({ infographicIcons: DEFAULT_INFOGRAPHIC_ICONS }), false);
    });
    it('sets no EXPORT_THEME_PATH without theme folders', () => {
        assert.equal('EXPORT_THEME_PATH' in mcpServerEnv({ themePaths: [' '], inheritedThemePath: '/old' }), false);
    });
});

// ── The cover in the preview ──────────────────────────────────────────────────

describe('wantsCoverBuild', () => {
    it('asks for a cover only for frontmatter that speaks to this tool', () => {
        assert.equal(wantsCoverBuild('---\nMode: pdf\n---\n# x'), true);
        assert.equal(wantsCoverBuild('---\ntheme: modern\n---\n'), true);
        assert.equal(wantsCoverBuild('# README'), false);
        assert.equal(wantsCoverBuild('---\ntitle: Notes\n---\n'), false);
        assert.equal(wantsCoverBuild('---\nInfo:\n  Mode: pdf\n---\n'), false);
    });
});

describe('coverKey', () => {
    const base = { text: '---\nMode: pdf\n---\nbody', forcedTheme: null, envTheme: null, themePaths: [] as string[], remoteImages: true };

    it('ignores the body, so typing there never rebuilds the cover', () => {
        assert.equal(coverKey(base), coverKey({ ...base, text: '---\nMode: pdf\n---\nanother body' }));
    });

    it('changes with each input a cover is built from', () => {
        const variants = [
            { ...base, text: '---\nMode: pdf\nTitle: A\n---\nbody' },
            { ...base, forcedTheme: 'modern' },
            { ...base, envTheme: 'gaia' },
            { ...base, themePaths: ['/themes'] },
            { ...base, remoteImages: false },
        ];
        const keys = new Set([coverKey(base), ...variants.map(coverKey)]);
        assert.equal(keys.size, variants.length + 1);
    });
});

describe('previewCoverArgs', () => {
    it('passes theme paths, the theme setting and the remote-image switch, then the file', () => {
        assert.deepEqual(previewCoverArgs(['cli.js'], { forcedTheme: ' modern ', themePaths: ['/t'], remoteImages: false }, '/d/doc.md'),
            ['cli.js', '--theme-path', '/t', '--theme', 'modern', '--preview-cover', '--no-remote-images', '/d/doc.md']);
        assert.deepEqual(previewCoverArgs(['cli.js'], { forcedTheme: null, themePaths: [], remoteImages: true }, '/d/doc.md'),
            ['cli.js', '--preview-cover', '/d/doc.md']);
    });
});

describe('parseCoverOutput', () => {
    const answer = { schema: PREVIEW_COVER_SCHEMA, theme: 'modern', style: null, html: '<div></div>', css: '', deps: ['/a', 3] };

    it('reads a cover, dropping deps that are not paths', () => {
        assert.deepEqual(parseCoverOutput(0, `\n  ${JSON.stringify(answer)}\n`, ''),
            { ok: true, cover: { theme: 'modern', style: null, html: '<div></div>', css: '', deps: ['/a'] } });
    });

    it('treats an answer of another schema, or an older CLI, as unsupported rather than an error', () => {
        assert.deepEqual(parseCoverOutput(0, JSON.stringify({ ...answer, schema: 2 }), ''),
            { ok: false, reason: 'the CLI answered in a shape this extension does not read', unsupported: true });
        const old = parseCoverOutput(2, '', 'Error: unknown option "--preview-cover"\n\nUsage: …');
        assert.equal(old.ok, false);
        assert.equal(!old.ok && old.unsupported, true);
    });

    it('gives a failure the CLI\'s own reason, undecorated and past any warnings', () => {
        assert.deepEqual(parseCoverOutput(3, '', '  0.3s  ⚠  WARNING: x\nTheme not found: "nope"'),
            { ok: false, reason: 'Theme not found: "nope"', unsupported: false });
        assert.deepEqual(parseCoverOutput(3, '', 'Error: Theme not found: "nope"\n'),
            { ok: false, reason: 'Theme not found: "nope"', unsupported: false });
        assert.deepEqual(parseCoverOutput(null, '', ''), { ok: false, reason: 'the CLI could not be started', unsupported: false });
    });
});
