import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { listThemeEntries, setThemeRoots } from '../theme';

/** `--init-theme` as the CLI parser runs it. */

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-init-theme-')); });
after(()  => { setThemeRoots([]); fs.rmSync(dir, { recursive: true, force: true }); });

/** The ExitError a parse ends in. */
function outcome(argv: string[]): ExitError {
    try { parseArgs(argv); } catch (err) { if (err instanceof ExitError) return err; throw err; }
    throw new Error('parseArgs returned instead of exiting');
}

describe('--init-theme', () => {
    it('creates the theme, exits 0 and prints what it wrote and how to try it', () => {
        const target = path.join(dir, 'acme');
        const out = outcome(['--init-theme', target]);
        assert.equal(out.exitCode, 0);
        assert.match(out.message, /Created theme "acme"/);
        assert.match(out.message, /^ {2}theme\.json$/m);
        assert.match(out.message, /--theme ".*acme" ".*sample acme\.md"/);
        assert.ok(fs.existsSync(path.join(target, 'theme.json')));
        assert.ok(fs.existsSync(path.join(target, 'sample acme.md')));
    });

    it('accepts the --flag=value spelling and needs no document', () => {
        assert.equal(outcome([`--init-theme=${path.join(dir, 'eq')}`]).exitCode, 0);
    });

    it('makes a theme --list-themes shows when its parent is on the theme path', () => {
        const root = path.join(dir, 'themes');
        fs.mkdirSync(root);
        outcome(['--init-theme', path.join(root, 'listed')]);
        setThemeRoots([root]);
        const entry = listThemeEntries().find(e => e.name === 'listed');
        assert.equal(entry?.source, 'external');
        assert.match(outcome(['--theme-path', root, '--list-themes']).message, /^ {2}listed {2}— /m);
    });

    it('exits 2 for a target that already holds something, and leaves it alone', () => {
        const target = path.join(dir, 'taken');
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'mine.txt'), 'keep');
        assert.equal(outcome(['--init-theme', target]).exitCode, 2);
        assert.deepEqual(fs.readdirSync(target), ['mine.txt']);
        assert.equal(fs.readFileSync(path.join(target, 'mine.txt'), 'utf8'), 'keep');
    });

    it('exits 2 without a directory, and 3 when the parent folder is missing', () => {
        assert.equal(outcome(['--init-theme']).exitCode, 2);
        assert.equal(outcome(['--init-theme', path.join(dir, 'no', 'such', 'parent')]).exitCode, 3);
    });
});
