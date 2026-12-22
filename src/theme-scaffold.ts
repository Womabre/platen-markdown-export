import * as fs from 'fs';
import * as path from 'path';
import { ExitError } from './errors';
import { writeFileAtomic } from './fsutil';
import { THEMES_DIR, DEFAULT_THEME } from './theme';

/** What a scaffold produced. */
export interface ScaffoldResult {
    /** The new theme folder, absolute. */
    dir: string;
    /** The theme's name: the folder's base name. */
    name: string;
    /** Every file written, relative to `dir` with `/` separators, sorted. */
    files: string[];
}

/**
 * A theme name is a folder name that is safe to type after `--theme`, to write
 * as `Theme: <name>` and to put in a file name (`sample <name>.md`). It starts
 * with a letter or digit, so it is never a dot-folder or an option.
 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Rendered sample exports (`sample default_Rev3.pdf`): output, not theme. */
const RENDERED_SAMPLE = /^sample.*_Rev.*\.(?:pdf|html)$/i;

/** Files that are only ever debris, never part of a theme. */
function isDebris(name: string): boolean {
    return name === '.DS_Store' || RENDERED_SAMPLE.test(name) || /^\..*\.\d+\.tmp$/.test(name);
}

/**
 * Extensions written through `writeFileAtomic` as UTF-8. Everything else (logos,
 * fonts, photographs) is a binary asset and is copied byte for byte. SVG is on
 * the binary side on purpose: nothing here edits it, so it is never re-encoded.
 */
const TEXT_EXTENSIONS = new Set(['.json', '.css', '.html', '.md', '.txt']);

const isTextFile = (file: string): boolean => TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());

interface SourceFile {
    /** Absolute path to read from. */
    from: string;
    /** Path relative to the theme folder, `/`-separated. */
    rel: string;
}

/**
 * Every file under `root` that belongs in a copy of the theme.
 *
 * A symlink is followed only while its target stays inside `root`, so a link
 * planted in the theme folder cannot pull a file from somewhere else into the
 * scaffold. A link that leaves the folder, a broken link, and a link back into a
 * folder already being walked (a cycle) are skipped.
 */
function collectSourceFiles(root: string): SourceFile[] {
    const realRoot = fs.realpathSync(root);
    const inside = (p: string): boolean => p === realRoot || p.startsWith(realRoot + path.sep);
    const out: SourceFile[] = [];
    const walking = new Set<string>();

    const walk = (dir: string, relDir: string): void => {
        const realDir = fs.realpathSync(dir);
        if (walking.has(realDir)) return;
        walking.add(realDir);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (isDebris(entry.name)) continue;
            const from = path.join(dir, entry.name);
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

            let stat: fs.Stats;
            if (entry.isSymbolicLink()) {
                try {
                    if (!inside(fs.realpathSync(from))) continue;
                    stat = fs.statSync(from);
                } catch { continue; }
            } else {
                stat = fs.statSync(from);
            }

            if (stat.isDirectory()) walk(from, rel);
            else if (stat.isFile()) out.push({ from, rel });
        }
        walking.delete(realDir);
    };

    walk(root, '');
    return out;
}

/**
 * Replaces the value of a top-level `Key:` line, keeping any trailing
 * `  # comment` that explains the key.
 */
function replaceKeyValue(frontmatter: string, key: string, value: string): string {
    const line = new RegExp(`^(${key}:[ \\t]*)(.*?)([ \\t]+#.*?)?(?=\\r?$)`, 'm');
    return frontmatter.replace(line, (_all, head: string, _old: string, comment?: string) =>
        `${head}${value}${comment ?? ''}`);
}

/**
 * Retitles `default`'s sample document for the new theme: its cover title,
 * running header and `Theme` key, and the two asset references that only
 * resolve from inside this repository.
 */
function retitleSample(source: string, name: string): string {
    const m = /^(---[ \t]*\r?\n)([\s\S]*?\r?\n)(---[ \t]*(?:\r?\n|$))/.exec(source);
    if (!m) return source;

    let fm = m[2];
    fm = replaceKeyValue(fm, 'Title', `${name} — Theme sample`);
    fm = replaceKeyValue(fm, 'Header', `${name} sample`);
    // Quoted: a theme called `true` or `2026` must stay a string.
    fm = replaceKeyValue(fm, 'Theme', JSON.stringify(name));
    // `themes/acme-logo-white.svg` is this repository's placeholder customer
    // mark; the theme's own white logo is the one that is always there.
    fm = fm.replace(/^(\s*-\s*Path:[ \t]*)themes\/acme-logo-white\.svg/m, '$1logos/logo-white.svg');

    // The sample's one live include quotes a file of this repository; a copy
    // elsewhere quotes the theme's own manifest instead, so the include resolves.
    const body = source.slice(m[0].length)
        .split('![GitHub logo](../acme-logo-black.svg)').join('![Logo](logos/logo.svg)')
        .split('Lines 3–9 of this project\'s `src/types.ts`, pulled in live at export time:')
        .join('Lines 1–9 of this theme\'s `theme.json`, pulled in live at export time:')
        .split('[!include](../../src/types.ts#L3-L9)').join('[!include](theme.json#L1-L9)');
    return `${m[1]}${fm}${m[3]}${body}`;
}

/**
 * Gives the copied manifest the new theme's name.
 *
 * A text substitution on the first `"name"` line rather than a parse and
 * re-print, so the hand-aligned palette rows in `default`'s manifest survive.
 * The result is parsed back; if the substitution did not land (a manifest laid
 * out differently), the manifest is re-printed instead.
 */
function renameManifest(source: string, name: string): string {
    const replaced = source.replace(/("name"\s*:\s*)"(?:[^"\\]|\\.)*"/, (_all, head: string) =>
        `${head}${JSON.stringify(name)}`);
    try {
        if ((JSON.parse(replaced) as { name?: unknown }).name === name) return replaced;
    } catch { /* fall through to the re-print */ }
    const parsed = JSON.parse(source) as Record<string, unknown>;
    parsed.name = name;
    return `${JSON.stringify(parsed, null, 4)}\n`;
}

function readmeFor(name: string): string {
    return `# ${name}

A Platen theme, started from the built-in \`default\` theme. It exports as it is.
Change the files below until it looks like your brand.

## Use it

\`\`\`sh
platen-markdown-export --theme . "sample ${name}.md"
\`\`\`

Run that from this folder. To pick the theme by name from anywhere, add this
folder's parent to the theme search path (\`--theme-path <parent>\`, or
\`themePaths\` in \`platen-markdown-export.json\`) and write \`Theme: ${name}\` in a
document's frontmatter.

## What is in it

| File | What it is for |
| --- | --- |
| \`theme.json\` | The manifest: name, slogan, address, logo paths, fonts, colour palettes and cover styles. |
| \`logos/logo.svg\` | The logo for light backgrounds. |
| \`logos/logo-white.svg\` | The logo for dark backgrounds, such as the cover panel. |
| \`css/theme.css\` | Body typography, headings, tables, code and the other document elements. |
| \`css/page.css\` | The page box: size, margins, running header and footer. |
| \`css/cover.css\` | The cover page layout. |
| \`html/cover-page.html\` | The cover template. It holds the \`{{...}}\` slots the exporter fills in. |
| \`html/revision-table.html\` | The revision history table on the cover. |
| \`sample ${name}.md\` | A document that shows the formatting features, set to this theme. |

## Change these first

1. **Logos.** Replace \`logos/logo.svg\` and \`logos/logo-white.svg\`. Keep the file
   names, or change the paths in \`theme.json\`.
2. **Palettes and styles.** Edit \`palettes\` in \`theme.json\` for your brand
   colours, then edit \`styles\` so each cover style points at a palette. Headings,
   table headers and the cover gradient take their colour from there. Do not
   repeat a hex value in the CSS; the manifest is the one place for colour.
3. **Fonts.** Set \`fontFamily\` in \`theme.json\`. For a web font, add it to
   \`fonts\` with a \`url\`, or an \`env\` variable that holds the URL.
4. **The cover.** Edit \`html/cover-page.html\` and \`css/cover.css\`. Keep every
   \`{{...}}\` slot in the template, or the matching frontmatter key stops working.
   In \`cover.css\`, write title colours as \`var(--cover-title-color, <your value>)\`.
5. **Name, slogan and address.** Set \`slogan\` and \`address\` in \`theme.json\` if
   the cover should carry them.

The full reference is \`docs/THEMES.md\` in the Platen repository.
`;
}

/**
 * Creates a new theme folder at `targetDir`, whose base name is the theme's name.
 *
 * The folder is a copy of the built-in `default` theme as it is installed now,
 * read from the same `THEMES_DIR` the exporter loads it from, so the scaffold
 * can never drift from the theme it starts from.
 *
 * - A bad name, or a target that exists and is not an empty directory, exits 2.
 * - A parent folder that does not exist exits 3.
 * - All of that is checked before anything is written, and nothing outside
 *   `targetDir` is ever written. If a write fails part-way, what this call
 *   created is removed again.
 */
export function scaffoldTheme(targetDir: string): ScaffoldResult {
    const dir = path.resolve(targetDir);
    // The last segment as written, not as resolved: `themes/..` resolves to a
    // folder with a perfectly good name that the caller never meant to scaffold
    // into. A trailing separator is not part of the name.
    const name = path.basename(targetDir.replace(/[\\/]+$/, ''));

    if (!NAME_PATTERN.test(name)) {
        throw new ExitError(
            `Invalid theme name "${name}". Use letters, digits, ".", "_" and "-", starting with a letter or digit.`,
            2,
        );
    }

    const parent = path.dirname(dir);
    let parentIsDir = false;
    try { parentIsDir = fs.statSync(parent).isDirectory(); } catch { /* reported below */ }
    if (!parentIsDir) {
        throw new ExitError(`Cannot create theme "${name}": the folder ${parent} does not exist.`, 3);
    }

    // `lstat`, not `stat`: a symlink that points nowhere IS something at this
    // path, and `stat` would report it as absent. The scaffold would then fail
    // to create the folder and, cleaning up, remove a link it never made.
    let targetExists = false;
    try {
        const stat = fs.lstatSync(dir);
        targetExists = true;
        if (!stat.isDirectory())
            throw new ExitError(`Cannot create theme "${name}": ${dir} exists and is not a directory.`, 2);
        if (fs.readdirSync(dir).length > 0)
            throw new ExitError(`Cannot create theme "${name}": ${dir} is not empty.`, 2);
    } catch (err) {
        if (err instanceof ExitError) throw err;
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const source = path.join(THEMES_DIR, DEFAULT_THEME);
    const sample = `sample ${DEFAULT_THEME}.md`;
    const sourceFiles = collectSourceFiles(source);

    const written: string[] = [];
    // What this call made, so a failure removes that and nothing else.
    let createdTarget = false;
    const createdDirs: string[] = [];
    try {
        if (!targetExists) {
            // Not recursive: it throws when something appeared at the path since
            // the check above, and then the folder is not this call's to remove.
            fs.mkdirSync(dir);
            createdTarget = true;
        }

        const put = (rel: string, data: string | { copyFrom: string }): void => {
            const to = path.join(dir, ...rel.split('/'));
            const first = fs.mkdirSync(path.dirname(to), { recursive: true });
            if (first) createdDirs.push(first);
            if (typeof data === 'string') writeFileAtomic(to, data);
            else fs.copyFileSync(data.copyFrom, to, fs.constants.COPYFILE_EXCL);
            written.push(rel);
        };

        for (const { from, rel } of sourceFiles) {
            if (rel === 'theme.json') {
                put(rel, renameManifest(fs.readFileSync(from, 'utf8'), name));
            } else if (rel === sample) {
                put(`sample ${name}.md`, retitleSample(fs.readFileSync(from, 'utf8'), name));
            } else if (isTextFile(rel)) {
                put(rel, fs.readFileSync(from, 'utf8'));
            } else {
                put(rel, { copyFrom: from });
            }
        }
        // The scaffold's own README replaces any README the source carries.
        if (written.includes('README.md')) {
            writeFileAtomic(path.join(dir, 'README.md'), readmeFor(name));
        } else {
            put('README.md', readmeFor(name));
        }
    } catch (err) {
        // Only what this call made: the folder when it created it, otherwise
        // the files and subfolders it had put into the empty folder it was given.
        try {
            if (createdTarget) {
                fs.rmSync(dir, { recursive: true, force: true });
            } else if (targetExists) {
                for (const rel of written) fs.rmSync(path.join(dir, ...rel.split('/')), { force: true });
                for (const made of createdDirs.reverse()) fs.rmSync(made, { recursive: true, force: true });
            }
        } catch { /* best-effort cleanup */ }
        throw err;
    }

    return { dir, name, files: [...written].sort() };
}
