import * as fs from 'fs';
import * as path from 'path';
import frontMatter from 'front-matter';
import { log } from './logger';
import { readVariablesFile } from './data-includes';
import { PDF_VARIANTS } from './config';
import { unknownKeyWarnings } from './frontmatter-keys';
import { notAnAudience, parseAudience } from './audience';
import type {
    FrontmatterAnswers,
    FrontmatterData,
    ApprovalEntry,
    DocumentInfoEntry,
    RevisionEntry,
    StyleFrontmatter,
    CoverLogoSpec,
    Classification,
    PaperDimensions,
    PageOrientation,
    Override,
} from './types';

// ── Case-insensitive key access ───────────────────────────────────────────────

/** A style written inline as a mapping rather than named. */
interface RawStyleObject {
    Name?: string; name?: string;
    Color?: string; color?: string;
    Image?: string; image?: string;
    Position?: unknown; position?: unknown;
    Overlay?: unknown; overlay?: unknown;
}

/**
 * Builds a case-insensitive reader over a YAML mapping.
 *
 * Frontmatter keys are documented in Title Case (`Cover Title Color`) but must
 * keep working in any casing the author happens to type. This used to be spelled
 * out as ~40 pairs of optional interface members plus `attrs.X ?? attrs.x` at
 * every read — which is how `Cover Title Colour` came to need four separate
 * declarations, and how a key wired for only one casing would silently do
 * nothing. One index removes that whole class of bug.
 *
 * Several names may be given; the first one present wins, which is how spelling
 * variants (`Color` / `Colour`) are handled.
 */
export function reader(source: unknown): (...names: string[]) => unknown {
    const index = new Map<string, unknown>();
    if (source && typeof source === 'object' && !Array.isArray(source)) {
        for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
            // First spelling wins, so an exact-case key is never shadowed by a
            // differently-cased duplicate later in the mapping.
            if (!index.has(key.toLowerCase())) index.set(key.toLowerCase(), value);
        }
    }
    return (...names: string[]) => {
        for (const name of names) {
            const value = index.get(name.toLowerCase());
            if (value !== undefined) return value;
        }
        return undefined;
    };
}

/** The first value that stringifies to something non-empty, or null. */
function firstNonEmpty(...values: unknown[]): string | null {
    for (const v of values) {
        if (v == null) continue;
        const s = `${v}`;
        if (s !== '') return s;
    }
    return null;
}

/**
 * The revision a document declares.
 *
 * One rule, in one place, because there used to be two that disagreed. This
 * function is what `extractFrontmatter` uses for the document being exported;
 * `resolveIncludes` in markdown.ts used a second copy for an included file, and
 * that copy ordered the sources differently — top-level `Revision`/`Version`
 * ahead of the newest `Revisions` row rather than behind it. A document carrying
 * `Revision: 2` alongside a `Revisions` table ending at 5 therefore reported 5
 * as itself and stamped `(Rev. 2)` on its own heading when included somewhere
 * else. The two can no longer drift because there is only one.
 *
 * Order: `Document Info.Revision` (the explicit statement) → the newest
 * `Revisions` row (the history's own idea of current) → a top-level
 * `Version`/`Revision` (the legacy shorthand). Empty values are skipped rather
 * than returned, so a `Revisions` row with no `Revision:` field falls through
 * instead of resolving to the empty string.
 */
export function resolveRevision(attributes: unknown): string | null {
    const at   = reader(attributes);
    const info = reader(at('Document Info'));

    const rows = at('Revisions');
    const last = Array.isArray(rows) ? rows.at(-1) : undefined;

    return firstNonEmpty(
        info('Revision'),
        last !== undefined ? reader(last)('Revision') : null,
        at('Version', 'Revision'),
    );
}

// ── Scalar coercion ───────────────────────────────────────────────────────────

/**
 * YAML already turns `true`/`yes`/`on` into booleans, but a value can still
 * arrive as a string when quoted (`"true"`) or written in a case YAML doesn't
 * recognise. Anything unset falls back to `false`.
 */
function parseBool(raw: unknown): boolean {
    if (raw == null) return false;
    if (typeof raw === 'boolean') return raw;
    return /^(true|yes|on|1)$/i.test(String(raw).trim());
}

/**
 * An on/off key for which any other value is a misunderstanding worth a
 * warning: `Attach Source: notes.xlsx` reads as a request to attach that file,
 * and quietly attaching nothing would hide that it was not understood.
 */
function parseSwitch(key: string, raw: unknown): boolean {
    if (parseBool(raw)) return true;
    if (raw != null && !/^(?:false|no|off|0|none|)$/i.test(String(raw).trim()))
        log(`WARNING: ${key} takes true or false, not "${String(raw)}"; ignoring`);
    return false;
}

const CLASSIFICATIONS: Classification[] = ['Public', 'Internal', 'Confidential'];

/** Case-insensitively resolves a Classification, warning (and disabling) on an unknown value. */
function parseClassification(raw: unknown): Classification | null {
    if (raw == null || raw === '') return null;
    const value = String(raw).trim();
    const match = CLASSIFICATIONS.find(c => c.toLowerCase() === value.toLowerCase());
    if (!match) {
        log(`WARNING: Unknown Classification "${value}" — expected one of ${CLASSIFICATIONS.join(', ')}; ignoring`);
        return null;
    }
    return match;
}

/**
 * Statuses meaning "this document is final" — English and Dutch. A released
 * document is never watermarked: the stamp exists to mark work that is NOT
 * final, so leaving it on a signed-off deliverable is worse than useless.
 */
const RELEASED_STATUSES = ['released', 'vrijgegeven'];

export function isReleasedStatus(status: string | null): boolean {
    return status != null && RELEASED_STATUSES.includes(status.trim().toLowerCase());
}

/**
 * `Watermark: true` reuses the document Status as the stamp text (the common
 * "DRAFT"/"Work in Progress" case); any other string is used verbatim.
 * Suppressed entirely once the document is Released / Vrijgegeven, whatever
 * the value — an explicit string included.
 */
function parseWatermark(raw: unknown, status: string | null): string | null {
    if (raw == null || raw === '' || raw === false) return null;

    if (isReleasedStatus(status)) {
        log(`Watermark suppressed — document status is "${status}"`);
        return null;
    }

    if (raw === true) return status?.trim() || null;
    const value = String(raw).trim();
    if (/^(false|no|off|0)$/i.test(value)) return null;
    if (/^(true|yes|on|1)$/i.test(value)) return status?.trim() || null;
    return value || null;
}

// ── Variables, TOC depth, page geometry ───────────────────────────────────────

/** Flattens a `Variables:` mapping to string→string; non-mapping values are ignored. */
function parseVariables(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        out[k] = v == null ? '' : `${v}`;
    }
    return out;
}

/**
 * A frontmatter value as the text a document shows.
 *
 * YAML reads an unquoted `2026-01-15` as a timestamp, and a `Date` object
 * stringifies to a line of weekday, clock time and zone. A date a person wrote
 * as a date is shown as one.
 */
export function scalarText(value: unknown): string {
    if (value == null) return '';
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
    return `${value}`;
}

/** `Approvals` rows. A row that is not a mapping, or names nothing at all, is dropped. */
function parseApprovals(raw: unknown): ApprovalEntry[] {
    if (!Array.isArray(raw)) {
        if (raw != null) log('WARNING: Approvals must be a list of rows ({Role, Name, Date}); ignoring');
        return [];
    }
    return raw
        .filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map(entry => {
            const r = reader(entry);
            return { role: scalarText(r('Role')), name: scalarText(r('Name')), date: scalarText(r('Date')) };
        })
        .filter(a => a.role || a.name || a.date);
}

/** Whether a YAML value is something to print: not a list, a mapping or a boolean. */
function isText(raw: unknown): raw is string | number | Date {
    return typeof raw === 'string' || typeof raw === 'number' || raw instanceof Date;
}

/**
 * `Keywords`: a list or a comma-separated string. An entry is split at its
 * commas too, because a PDF's keywords are one comma-separated string.
 */
function parseKeywords(raw: unknown): string[] {
    if (raw == null || raw === '') return [];
    const entries = (Array.isArray(raw) ? raw : [raw]).filter(v => v != null);
    const texts = entries.filter(isText);
    if (texts.length !== entries.length)
        log('WARNING: Keywords must be a list or a comma-separated string; ignoring what is neither');
    const words = texts.flatMap(v => scalarText(v).split(','))
        .map(w => w.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    return [...new Set(words)];
}

/** `Subject`: one line of text, or null. */
function parseSubject(raw: unknown): string | null {
    if (raw == null) return null;
    if (!isText(raw)) {
        log('WARNING: Subject must be one line of text; ignoring');
        return null;
    }
    return scalarText(raw).replace(/\s+/g, ' ').trim() || null;
}

/**
 * `Uncontrolled Copy`: true for the standard phrase of the document's language,
 * any other text as the phrase itself, null when off.
 */
function parseUncontrolledCopy(raw: unknown): true | string | null {
    if (raw == null || raw === false) return null;
    if (typeof raw === 'object' && !(raw instanceof Date)) {
        log('WARNING: Uncontrolled Copy must be true, false or a phrase; ignoring');
        return null;
    }
    const value = scalarText(raw).replace(/\s+/g, ' ').trim();
    if (value === '' || /^(false|no|off|0)$/i.test(value)) return null;
    return /^(true|yes|on|1)$/i.test(value) ? true : value;
}

/**
 * `Review Date`: a real calendar day written YYYY-MM-DD, or null with a warning.
 *
 * `yaml` is the frontmatter as written. YAML turns an unquoted date into a
 * timestamp and rolls an impossible day over (2027-02-30 becomes 2 March), so
 * the day is read back from the text the author typed.
 */
function parseReviewDate(raw: unknown, yaml: string): string | null {
    if (raw == null || raw === '') return null;
    const written = raw instanceof Date
        ? /^["']?review date["']?[ \t]*:[ \t]*(\d{4}-\d{1,2}-\d{1,2})/im.exec(yaml)?.[1] ?? scalarText(raw)
        : String(raw).trim();
    const parts = (raw instanceof Date ? /^(\d{4})-(\d{1,2})-(\d{1,2})$/ : /^(\d{4})-(\d{2})-(\d{2})$/).exec(written);
    if (parts) {
        const [year, month, day] = parts.slice(1).map(Number);
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return scalarText(date);
    }
    log(`WARNING: Review Date "${written.replace(/\s+/g, ' ')}" is not a date (YYYY-MM-DD); ignoring`);
    return null;
}

/**
 * The `{{Name}}` values a `Variables File` holds, and the file they came from.
 *
 * The path is resolved against the document's own directory. A file that is
 * missing, does not hold a mapping, or holds no value at all is a warning and
 * no values, so `--strict` refuses the export instead of shipping the
 * placeholders as written. The warning is raised here, not left to
 * `applyVariables`: that only runs when there is at least one value. `file` is
 * set whenever the path names a readable file, so `--watch` follows it.
 */
function loadVariablesFile(raw: unknown, baseDir: string): { values: Record<string, string>; file: string | null } {
    const none = { values: {}, file: null };
    if (raw == null || raw === '') return none;
    const file = path.resolve(baseDir, String(raw).trim());
    let isFile = false;
    try { isFile = fs.statSync(file).isFile(); } catch { /* missing or unreadable */ }
    if (!isFile) {
        log(`WARNING: Variables File not found: ${file}`);
        return none;
    }
    try {
        const values = parseVariables(readVariablesFile(file));
        if (!Object.keys(values).length) log(`WARNING: Variables File holds no values: ${file}`);
        return { values, file };
    } catch (err) {
        log(`WARNING: Variables File could not be read (${(err as Error).message}): ${file}`);
        return { values: {}, file };
    }
}

/** `Audience`. A value that is no audience name warns and chooses none, which leaves the `only` blocks out. */
function readAudience(raw: unknown): string | null {
    if (raw == null || raw === '') return null;
    const audience = parseAudience(`${raw}`);
    if (audience === null) log(`WARNING: Audience ${notAnAudience(`${raw}`)}; ignoring`);
    return audience;
}

/** `Output Pattern`, as text. Its tokens are checked when a file is named after it (output-pattern.ts). */
function readOutputPattern(raw: unknown): string | null {
    if (raw == null || raw === '') return null;
    if (typeof raw === 'object') {
        log('WARNING: Output Pattern must be text in quotes, e.g. "{title}_Rev{revision}" '
            + '(YAML reads a bare { as a mapping); ignoring');
        return null;
    }
    return `${raw as string}`;
}

/** Deepest heading level shown in the TOC. Out-of-range values warn and disable the limit. */
function parseTocDepth(raw: unknown): number | null {
    if (raw == null || raw === '') return null;
    const n = parseInt(String(raw).trim(), 10);
    if (Number.isNaN(n) || n < 1 || n > 6) {
        log(`WARNING: TOC Depth "${raw}" is not a heading level 1–6; ignoring`);
        return null;
    }
    return n;
}

/** Portrait dimensions of the paper sizes accepted by `Page Size`, in millimetres. */
export const PAPER_SIZES: Record<string, PaperDimensions> = {
    a3:      { widthMm: 297, heightMm: 420 },
    a4:      { widthMm: 210, heightMm: 297 },
    a5:      { widthMm: 148, heightMm: 210 },
    letter:  { widthMm: 216, heightMm: 279 },
    legal:   { widthMm: 216, heightMm: 356 },
    tabloid: { widthMm: 279, heightMm: 432 },
};

/** A named paper size, or any literal CSS `size` value (e.g. `210mm 297mm`) passed through. */
function parsePageSize(raw: unknown): string | null {
    if (raw == null || raw === '') return null;
    const value = String(raw).trim();
    if (PAPER_SIZES[value.toLowerCase()]) return value.toUpperCase();
    if (/^[\d.]+\s*(mm|cm|in|pt|px)\s+[\d.]+\s*(mm|cm|in|pt|px)$/i.test(value)) return value;
    log(`WARNING: Unknown Page Size "${value}" — expected ${Object.keys(PAPER_SIZES).join('/')} or "W H"; ignoring`);
    return null;
}

/**
 * A PDF conformance level (`PDF Variant`), validated against WeasyPrint's own
 * enum so a typo fails with the full list of valid values rather than
 * reaching WeasyPrint as a bare error.
 */
function parsePdfVariant(raw: unknown): string | null {
    if (raw == null || raw === '') return null;
    const value = String(raw).trim().toLowerCase();
    if ((PDF_VARIANTS as readonly string[]).includes(value)) return value;
    log(`WARNING: Unknown PDF Variant "${value}" — expected one of ${PDF_VARIANTS.join(', ')}; ignoring`);
    return null;
}

/**
 * Document-wide sheet orientation. `::: landscape` / `::: portrait` blocks
 * override it per page, so this only sets the default.
 */
function parseOrientation(raw: unknown): PageOrientation {
    if (raw == null || raw === '') return 'portrait';
    const value = String(raw).trim().toLowerCase();
    if (value === 'landscape' || value === 'portrait') return value;
    log(`WARNING: Unknown Orientation "${raw}" — expected portrait or landscape; using portrait`);
    return 'portrait';
}

/**
 * A key that can replace an element's content or switch the element off.
 * `false`/`no`/`none`/`off` remove it; any other text replaces the theme's
 * value; absent leaves the theme default in place.
 *
 * YAML turns a bare `false` into a boolean and `none` into a string, so both
 * shapes have to be handled.
 */
function parseOverride(raw: unknown): Override {
    if (raw == null || raw === '') return null;
    if (raw === false) return false;
    if (raw === true)  return null;          // `true` means "keep the default"
    const value = String(raw).trim();
    if (/^(false|no|none|off)$/i.test(value)) return false;
    return value || null;
}

/** As {@link parseOverride}, but a YAML list becomes the lines of a block. */
function parseOverrideLines(raw: unknown): Override {
    if (Array.isArray(raw)) {
        const lines = raw.filter(v => v != null).map(v => `${v}`.trim()).filter(Boolean);
        return lines.length ? lines.join('\n') : false;
    }
    return parseOverride(raw);
}

/** A 1–4 component CSS length shorthand for `@page { margin }`. */
function parseMargins(raw: unknown): string | null {
    if (raw == null || raw === '') return null;
    const value = String(raw).trim();
    const parts = value.split(/\s+/);
    if (parts.length > 4 || !parts.every(p => /^[\d.]+(mm|cm|in|pt|px)$/i.test(p))) {
        log(`WARNING: Margins "${value}" is not 1–4 CSS lengths (e.g. "20mm" or "25mm 15mm"); ignoring`);
        return null;
    }
    return value;
}

/**
 * A starter frontmatter block, for `--init`.
 *
 * Every key here is one the exporter actually reads and every value is one it
 * accepts — `Navy` is a real style of the `default` theme, checked by the test
 * beside this. A scaffold that names something the tool does not have is worse
 * than no scaffold, because the person following it has no way to tell whose
 * fault the error is.
 *
 * The VS Code extension keeps its own copy in `vscode-extension/src/core.ts`:
 * it compiles as a separate package and inserts this into an editor buffer
 * rather than a file, so it cannot import from here. A test asserts the two
 * declare the same keys, in the same spirit as `check:versions` — two copies
 * that must agree, with something that fails when they stop agreeing.
 *
 * @param today Overridable so the output is deterministic in a test.
 */
export function frontmatterTemplate(
    today: string = new Date().toISOString().slice(0, 10),
    answers: FrontmatterAnswers = {},
): string {
    const a = answers;
    const date     = a.date ?? today;
    const title    = a.title  ?? 'Document Title';
    const author   = a.author ?? 'Your Name';
    const revision = String(a.revision ?? 1);
    const status   = a.status ?? 'Work In Progress';
    const remarks  = a.remarks ?? 'Initial version';

    // Every answered value goes through `yamlQuote`, which is why the wizard is
    // routed here rather than assembling YAML in the editor: a title with a
    // colon in it ("Q3 Report: Draft") or an author with an apostrophe produces
    // a document that does not parse, on the very first export, and the person
    // who typed it has no way to tell whose fault that is.
    const lines: string[] = [
        '---',
        `Title: ${yamlScalar(title)}`,
        'Document Info:',
        `    Author: ${yamlScalar(author)}`,
        `    Date: "${date}"`,
        `    Revision: ${revision}`,
        `    Status: ${yamlScalar(status)}`,
        'Revisions:',
        `    - {Revision: ${revision}, Date: "${date}", Author: ${yamlScalar(author, { flow: true })}, Remarks: ${yamlScalar(remarks, { flow: true })}}`,
        `Revisions Visible: ${a.revisionsVisible ?? 3}`,
        `Theme: ${yamlScalar(a.theme ?? 'default')}`,
        `Style: ${yamlScalar(a.style ?? 'Navy')}`,
        'Header:',
        'Footer:',
        `Mode: ${a.mode ?? 'pdf, html'}`,
    ];

    // Optional keys are emitted only when answered, so a wizard that asked three
    // questions produces the same short scaffold `--init` always did rather than
    // a wall of defaults the author then has to read and delete.
    const maybe = (key: string, value: string | number | boolean | undefined): void => {
        if (value === undefined || value === '' || value === false) return;
        lines.push(`${key}: ${typeof value === 'string' ? yamlScalar(value) : String(value)}`);
    };
    maybe('Lang',             a.lang);
    maybe('Page Size',        a.pageSize);
    maybe('Orientation',      a.orientation);
    maybe('Margins',          a.margins);
    maybe('Classification',   a.classification);
    maybe('Watermark',        a.watermark);
    maybe('Numbered Headings', a.numberedHeadings);
    maybe('Running Header',   a.runningHeader);
    maybe('List of Tables',   a.listOfTables);
    maybe('List of Figures',  a.listOfFigures);
    maybe('Code Line Numbers', a.codeLineNumbers);
    maybe('TOC Depth',        a.tocDepth);

    lines.push(
        '# Cover Logo:',
        '#     - Path: assets/logo.png',
        "#     - Background: '#ffffff'",
        '---',
        '',
        '',
    );
    return lines.join('\n');
}

// ── HTML escaping ─────────────────────────────────────────────────────────────

export function escHtml(str: string): string {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ── Image spec parser ─────────────────────────────────────────────────────────

export function parseImageSpec(spec: string | null | undefined): { src: string | null; position: number } {
    if (!spec) return { src: null, position: 0.5 };

    const match = spec.match(/^(.+?)\s+position:\s*([\d.]+)%\s*$/i);
    if (match)
        return { src: match[1].trim(), position: (100 - parseFloat(match[2])) / 100 };

    return { src: spec.trim(), position: 0.5 };
}

// ── Frontmatter extraction ────────────────────────────────────────────────────

/**
 * The document's frontmatter with `defaults` filled in under it.
 *
 * The document wins per key, compared case-insensitively as the reader does;
 * `Variables` is merged per name, so a document can add or override one
 * variable without restating the rest. Nothing here is ever written back: the
 * source mutations re-read the document's own text.
 */
export function withDefaults(attributes: unknown, defaults: Record<string, unknown>): Record<string, unknown> {
    const doc = attributes && typeof attributes === 'object' && !Array.isArray(attributes)
        ? attributes as Record<string, unknown> : {};
    const out: Record<string, unknown> = { ...doc };
    const docKeys = new Map(Object.keys(doc).map(k => [k.toLowerCase(), k]));
    for (const [key, value] of Object.entries(defaults)) {
        const own = docKeys.get(key.toLowerCase());
        if (own === undefined) { out[key] = value; continue; }
        const mine = doc[own];
        if (key.toLowerCase() === 'variables' && isPlainObject(mine) && isPlainObject(value))
            out[own] = { ...value, ...mine };
    }
    return out;
}

/**
 * `attributes` with the values of a profile put over them (profiles.ts).
 *
 * The mirror of `withDefaults`: here the override wins. `Variables` and
 * `Document Info` are merged per name, so a profile can change one variable or
 * add one cover detail and keep the rest of the document's.
 */
export function withOverrides(attributes: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
    const out = { ...attributes };
    for (const [key, value] of Object.entries(overrides)) {
        const own = Object.keys(out).find(k => k.toLowerCase() === key.toLowerCase()) ?? key;
        const mine = out[own];
        const merges = ['variables', 'document info'].includes(key.toLowerCase());
        if (!merges || !isPlainObject(mine) || !isPlainObject(value)) { out[own] = value; continue; }
        // The labels of `Document Info` are read in any casing, variables are not.
        const nameIn = (name: string): string => key.toLowerCase() === 'variables' ? name
            : Object.keys(mine).find(k => k.toLowerCase() === name.toLowerCase()) ?? name;
        out[own] = { ...mine, ...Object.fromEntries(Object.entries(value).map(([name, v]) => [nameIn(name), v])) };
    }
    return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads a document's frontmatter.
 *
 * @param source Content to parse instead of reading `markdownFile` from disk.
 *               Lets the caller extract from pending source updates that have
 *               not been committed yet — the export must see today's stamped
 *               revision date even though the file is only written once the
 *               export has succeeded.
 * @param defaults `frontmatterDefaults` from the document's config files;
 *               see `withDefaults`.
 * @param overrides The frontmatter of the profile in use; see `withOverrides`.
 */
export function extractFrontmatter(
    markdownFile: string | null,
    source?: string,
    defaults: Record<string, unknown> = {},
    overrides: Record<string, unknown> = {},
): FrontmatterData {
    const empty: FrontmatterData = {
        title: '', documentInfo: [], revisions: [], revisionsVisible: 3,
        revision: null, status: null, author: null, date: null,
        header: null, footer: null, lang: 'en', mode: null, theme: null,
        style: null, logo: null, coverLogo: null,
        numberedHeadings: false, runningHeader: false,
        listOfTables: false, listOfFigures: false,
        watermark: null, codeLineNumbers: false, copyButtons: true, trademarkSymbols: false, classification: null,
        variables: {}, variablesFile: null, approvals: [], documentRegister: false, audience: null, documentAudience: null, outputPattern: null, attachSource: false, pdfForms: false, tocDepth: null, pdfVariant: null, pageSize: null, margins: null,
        orientation: 'portrait',
        coverPage: true, footerLogo: null, coverSlogan: null,
        coverAddress: null, coverFooterLogo: null, coverTitleColor: null,
        reviewDate: null, uncontrolledCopy: null, keywords: [], subject: null,
    };

    if (!markdownFile) return empty;
    if (source === undefined && !fs.existsSync(markdownFile)) return empty;

    const { attributes: own, frontmatter: yaml = '' } = frontMatter(source ?? fs.readFileSync(markdownFile, 'utf8'));
    // A misspelled key is read by nobody, so it is reported here or nowhere.
    // Only the document's own keys: defaults were checked where they were read.
    for (const warning of unknownKeyWarnings(own)) log(warning);
    const documented = withDefaults(own, defaults);
    const attributes = withOverrides(documented, overrides);
    const at   = reader(attributes);
    const info = (at('Document Info') ?? {}) as Record<string, unknown>;
    const atInfo = reader(info);

    const rawVisible = parseInt(String(at('Revisions Visible') ?? 3), 10);
    // Non-numeric values (e.g. "all") would otherwise become NaN and silently
    // hide the revision table — fall back to the default instead.
    const revisionsVisible = Number.isNaN(rawVisible) ? 3 : rawVisible;

    const documentInfo: DocumentInfoEntry[] = Object.entries(info).map(([label, value]) => ({
        label,
        value: value != null ? `${value}` : '',
    }));

    const rawRevisions = (at('Revisions') ?? []) as unknown[];
    const revisions: RevisionEntry[] = (Array.isArray(rawRevisions) ? rawRevisions : [])
        .map(entry => {
            const r = reader(entry);
            return {
                revision: `${r('Revision') ?? ''}`,
                date:     `${r('Date')     ?? ''}`,
                author:   `${r('Author')   ?? ''}`,
                remarks:  `${r('Remarks')  ?? ''}`,
            };
        });

    // One rule, shared with the include path — see `resolveRevision`.
    const revision = resolveRevision(attributes);
    const date     = atInfo('Date')     ?? at('Date');
    const author   = atInfo('Author')   ?? at('Author');
    const status   = atInfo('Status')   ?? at('Status');

    const fileVariables = loadVariablesFile(at('Variables File'), path.dirname(markdownFile));

    // Two values: the output name marks an audience that is not the document's own.
    const documentAudience = readAudience(reader(documented)('Audience'));
    const audience = attributes === documented || !Object.keys(overrides).some(k => k.toLowerCase() === 'audience')
        ? documentAudience : readAudience(at('Audience'));

    // Theme selects the brand package (a simple name); resolved in index.ts.
    const themeRaw = at('Theme');
    const theme = themeRaw ? String(themeRaw) : null;

    // Style selects the per-document cover variant: a named style or an inline
    // { Color, Image, Position } object.
    const style = (() => {
        const raw = at('Style') as string | RawStyleObject | undefined;
        if (!raw) return null;
        if (typeof raw === 'string') return raw;

        const rawPos = raw.Position ?? raw.position ?? null;
        let position: number | null = null;
        if (rawPos != null) {
            const str = String(rawPos).trim().replace(/%$/, '');
            const val = parseFloat(str);
            if (!isNaN(val)) {
                // Accept percentage (>1) or fraction (0–1); convert to sharp crop offset
                // using the same convention as parseImageSpec: (100 - pct) / 100
                position = val > 1 ? (100 - val) / 100 : 1 - val;
            }
        }

        const rawOverlay = raw.Overlay ?? raw.overlay ?? null;
        let overlay: [number, number] | null = null;
        if (Array.isArray(rawOverlay) && rawOverlay.length === 2) {
            const [start, end] = rawOverlay.map(Number);
            if (!isNaN(start) && !isNaN(end)) overlay = [start, end];
        }

        return {
            name:     raw.Name  ?? raw.name  ?? null,
            color:    raw.Color ?? raw.color ?? null,
            image:    raw.Image ?? raw.image ?? null,
            position,
            overlay,
        } as StyleFrontmatter;
    })();

    return {
        title:  (at('Title') as string) ?? '',
        documentInfo,
        revisions,
        revisionsVisible,
        revision,
        status:   status   != null ? `${status}`   : null,
        author:   author   != null ? `${author}`   : null,
        date:     date     != null ? `${date}`     : null,
        header:   (at('Header') as string) ?? null,
        footer:   (at('Footer') as string) ?? null,
        lang:     (at('Lang')   as string) ?? 'en',
        mode: (() => {
            const raw = at('Mode') ?? '';
            const str = Array.isArray(raw) ? raw.join(',') : String(raw);
            return str.toLowerCase().replace(/\s+/g, '') || null;
        })(),
        theme,
        style,
        logo: (() => {
            const raw = at('Logo');
            const str = raw == null ? '' : String(raw).trim();
            return str || null;
        })(),
        coverLogo: parseCoverLogo(at('Cover Logo')),
        numberedHeadings: parseBool(at('Numbered Headings')),
        runningHeader:    parseBool(at('Running Header')),
        listOfTables:     parseBool(at('List of Tables')),
        listOfFigures:    parseBool(at('List of Figures')),
        codeLineNumbers:  parseBool(at('Code Line Numbers')),
        copyButtons:      parseOverride(at('Copy Buttons')) !== false,
        trademarkSymbols: parseBool(at('Trademark Symbols')),
        watermark:        parseWatermark(at('Watermark'), status != null ? `${status}` : null),
        classification:   parseClassification(at('Classification')),
        // The document's own `Variables` win: the file is the shared set, the
        // document is where one value is overridden.
        variables:        { ...fileVariables.values, ...parseVariables(at('Variables')) },
        variablesFile:    fileVariables.file,
        approvals:        parseApprovals(at('Approvals')),
        documentRegister: parseBool(at('Document Register')),
        attachSource:     parseSwitch('Attach Source', at('Attach Source')),
        pdfForms:         parseSwitch('PDF Forms', at('PDF Forms')),
        audience,
        documentAudience,
        outputPattern:    readOutputPattern(at('Output Pattern')),
        tocDepth:         parseTocDepth(at('TOC Depth')),
        pdfVariant:       parsePdfVariant(at('PDF Variant')),
        pageSize:         parsePageSize(at('Page Size')),
        margins:          parseMargins(at('Margins')),
        orientation:      parseOrientation(at('Orientation')),
        coverPage:        parseOverride(at('Cover Page')) !== false,
        footerLogo:       parseOverride(at('Footer Logo')),
        coverSlogan:      parseOverride(at('Cover Slogan')),
        coverAddress:     parseOverrideLines(at('Cover Address')),
        coverFooterLogo:  parseOverride(at('Cover Footer Logo')),
        // Both spellings, because the rest of the vocabulary is British-agnostic
        // and a silently-ignored colour key is a miserable thing to debug.
        coverTitleColor:  (() => {
            const raw = at('Cover Title Color', 'Cover Title Colour');
            const str = raw == null ? '' : String(raw).trim();
            return str || null;
        })(),
        reviewDate:       parseReviewDate(at('Review Date'), yaml),
        uncontrolledCopy: parseUncontrolledCopy(at('Uncontrolled Copy')),
        keywords:         parseKeywords(at('Keywords')),
        subject:          parseSubject(at('Subject')),
    };
}

// ── YAML scalars (scaffold and source write-back) ─────────────────────────────

/**
 * A YAML double-quoted scalar.
 *
 * Only `\` and `"` need escaping inside one; every other character — a colon, a
 * comma, a brace, a leading dash — is ordinary text once it is quoted, which is
 * the whole point. An empty value stays `""` rather than becoming YAML's null.
 *
 * Exported for testing.
 */
export function yamlQuote(value: string): string {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * YAML's reserved words, which must be quoted to stay strings.
 *
 * `Status: No` is a status, not the boolean false — and a document whose author
 * is called `Yes` is silly but not impossible.
 */
const YAML_KEYWORDS = /^(?:true|false|null|yes|no|on|off|~)$/i;

/**
 * A scalar written bare when that is safe, and quoted when it is not.
 *
 * {@link yamlQuote} always quotes, which is right where it is used — an author
 * carried over into an appended revisions row — and wrong for the `--init`
 * scaffold, which people read as documentation. Quoting all of it would turn
 * every line of an example into `Title: "Document Title"` for the benefit of the
 * rare value that needs it.
 *
 * `flow` tightens the rules for a value inside an inline `{…}` mapping, where
 * `,` and `}` end the scalar as well.
 */
export function yamlScalar(value: string, { flow = false } = {}): string {
    const unsafe =
        value === '' ||
        value !== value.trim() ||                       // leading/trailing space is lost bare
        /^[-?:,[\]{}#&*!|>'"%@`]/.test(value) ||        // a YAML indicator opens the value
        /:\s/.test(value) || value.endsWith(':') ||     // reads as a nested mapping
        /\s#/.test(value) ||                            // starts a comment
        YAML_KEYWORDS.test(value) ||
        /^[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(value) ||  // number-like
        (flow && /[,{}[\]]/.test(value));
    return unsafe ? yamlQuote(value) : value;
}

// ── Cover logo spec parser ─────────────────────────────────────────────────

function normalizeColor(value: string): string {
    return value.trim().replace(/;$/, '');
}

function parseCoverLogo(raw: unknown): CoverLogoSpec | null {
    if (!raw) return null;

    // Plain string: Cover Logo: path/to/logo.png
    if (typeof raw === 'string') return { path: raw, background: null };

    // Array of single-key objects:
    //   Cover Logo:
    //     - Path: ...
    //     - Background: '#454545'
    if (Array.isArray(raw)) {
        const merged = Object.assign({}, ...raw) as Record<string, string>;
        const path = merged.Path ?? merged.path ?? null;
        if (!path) return null;
        const bg = merged.Background ?? merged.background ?? null;
        return {
            path,
            background: bg ? normalizeColor(bg) : null,
        };
    }

    return null;
}
