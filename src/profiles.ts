import * as os from 'os';
import { log } from './logger';
import { ExitError } from './errors';
import { notAnAudience, parseAudience } from './audience';
import { parseModes } from './cli';
import { unknownKeyWarnings } from './frontmatter-keys';
import { parseOutputPattern } from './output-pattern';
import { configFiles, readConfig } from './projectconfig';

// ── Profiles: a named set of settings for one kind of export ─────────────────
//
// `--profile customer` instead of five flags that have to be right every time.
// A profile stands between the document and the command line: it wins over the
// document, and a flag wins over it. That is the opposite of
// `frontmatterDefaults`, which only fill in what a document leaves out.
//
// It is turned into frontmatter, so nothing downstream has a second way to be
// configured. It never reaches the source document: a release re-reads that
// document's own text (source-writeback.ts).

/**
 * Keys a profile may not set, at the top level or in `Document Info`.
 *
 * They are the document's account of its own history. A copy for one reader that
 * says it is released, or revision 9, would be a second version of the truth,
 * and `--release` works on what the document says. `Export On Save` is read by
 * the VS Code extension from the document's text, before any profile.
 */
export const NOT_IN_A_PROFILE = ['Revisions', 'Revision', 'Version', 'Status', 'Date', 'Export On Save'] as const;

export interface Profile {
    /** The name as the config file spells it. */
    name: string;
    /** The config file it came from. */
    file: string;
    /** Frontmatter that replaces the document's own; see `withOverrides`. */
    overrides: Record<string, unknown>;
}

/** A profile's named settings: the frontmatter key each one stands for, and what it must be. */
const SETTINGS: Record<string, { key: string; is: (v: unknown) => boolean; expected: string }> = {
    theme:         { key: 'Theme',          is: isText, expected: 'the name of a theme' },
    style:         { key: 'Style',          is: v => isText(v) || isMapping(v), expected: 'the name of a style, or an object like the Style key takes' },
    mode:          { key: 'Mode',           is: isText, expected: 'pdf, html, debug or a comma-separated combination' },
    audience:      { key: 'Audience',       is: isText, expected: 'the name of an audience' },
    outputpattern: { key: 'Output Pattern', is: isText, expected: 'a pattern such as "{title}_{date}"' },
};

function isText(value: unknown): value is string {
    return typeof value === 'string' && value.trim() !== '';
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

const sameKey = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The profile called `name`, from the config files that apply to `fromDir`.
 *
 * Names are matched without regard to casing. The nearest file that defines the
 * profile supplies all of it: a profile put together from two files could not
 * be read in either.
 *
 * @throws ExitError 2 for a name no file defines, listing the ones that are
 *         defined, and for a profile with a value that cannot be used. It was
 *         asked for by name, so going on without part of it would export
 *         something else than was asked.
 */
export function resolveProfile(
    name: string,
    fromDir: string,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
    home: string = os.homedir(),
): Profile {
    const known = new Map<string, { name: string; file: string; raw: unknown }>();
    for (const file of configFiles(fromDir, platform, env, home)) {
        const { profiles } = readConfig(file);
        if (profiles === undefined) continue;
        if (!isMapping(profiles)) {
            log(`WARNING: ${file}: "profiles" should be an object of named profiles — ignoring it`);
            continue;
        }
        for (const [key, raw] of Object.entries(profiles))
            if (!known.has(key.toLowerCase())) known.set(key.toLowerCase(), { name: key, file, raw });
    }

    const found = known.get(name.trim().toLowerCase());
    if (!found) {
        const names = [...known.values()].map(p => p.name).sort().join(', ');
        throw new ExitError(`Error: --profile "${name}" is not defined. ${names
            ? `Known profiles: ${names}`
            : 'No profiles are defined for this document: add them under "profiles" in a platen-markdown-export.json beside or above it'}\n`, 2);
    }
    return { name: found.name, file: found.file, overrides: overridesOf(found) };
}

/** The frontmatter one profile stands for. */
function overridesOf({ name, file, raw }: { name: string; file: string; raw: unknown }): Record<string, unknown> {
    const at = `${file}: profile "${name}"`;
    const refuse = (why: string): never => { throw new ExitError(`Error: ${at}: ${why}\n`, 2); };
    if (!isMapping(raw)) return refuse('should be an object');

    const overrides: Record<string, unknown> = {};
    let frontmatter: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
        const setting = Object.hasOwn(SETTINGS, key.toLowerCase()) ? SETTINGS[key.toLowerCase()] : null;
        if (setting) {
            if (!setting.is(value)) refuse(`"${key}" should be ${setting.expected}`);
            overrides[setting.key] = value;
        } else if (sameKey(key, 'frontmatter')) {
            frontmatter = isMapping(value) ? value : refuse('"frontmatter" should be an object of frontmatter keys');
        } else {
            log(`WARNING: ${at}: unknown setting "${key}" — known are theme, style, mode, audience, outputPattern and frontmatter. Ignoring it.`);
        }
    }

    for (const warning of unknownKeyWarnings(frontmatter)) log(warning.replace(/^WARNING: /, () => `WARNING: ${at}: `));
    const allowed = (key: string, where = ''): boolean => {
        if (!NOT_IN_A_PROFILE.some(k => sameKey(k, key))) return true;
        log(`WARNING: ${at}: "${key}"${where} belongs to the document and cannot come from a profile. Ignoring it.`);
        return false;
    };
    for (const [key, value] of Object.entries(frontmatter)) {
        if (!allowed(key) || Object.keys(overrides).some(k => sameKey(k, key))) continue;
        overrides[key] = sameKey(key, 'Document Info') && isMapping(value)
            ? Object.fromEntries(Object.entries(value).filter(([label]) => allowed(label, ' in "Document Info"')))
            : value;
    }

    // Checked here, whichever way they were written, so the message names the
    // file. `null` takes a value of the document away and is no value to check.
    const valueOf = (key: string): unknown => Object.entries(overrides).find(([k]) => sameKey(k, key))?.[1];
    const mode = valueOf('Mode');
    if (mode != null) {
        const { modes, unknown } = parseModes(String(mode).toLowerCase().replace(/\s+/g, ''));
        if (unknown.length || !modes.length) refuse(`mode "${String(mode)}" should be ${SETTINGS.mode.expected}`);
    }
    const audience = valueOf('Audience');
    if (audience != null && parseAudience(String(audience)) === null) refuse(`audience ${notAnAudience(String(audience))}`);
    const pattern = valueOf('Output Pattern');
    if (pattern != null) parseOutputPattern(String(pattern), `${at}: outputPattern`);
    return overrides;
}
