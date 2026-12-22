import { ExitError } from './errors';

// ── Output patterns: naming an export after its document ─────────────────────
//
// `{title}_{date}` instead of `<name>_Rev<revision>`. A pattern makes a file
// name, never a path: the output stays beside the input, and `--output` is for
// everything else. Its values come out of a document someone else may have
// written, so every one of them is made harmless before it is put in a name:
// a `Title` of `../../x` is a title, not a direction.

/** What a pattern may ask for. */
export const PATTERN_TOKENS = ['name', 'title', 'revision', 'status', 'date', 'audience', 'profile', 'lang'] as const;
export type PatternToken = typeof PATTERN_TOKENS[number];

/** One value per token, as the frontmatter holds it. Null, undefined and `''` are no value. */
export type PatternValues = Record<PatternToken, unknown>;

type Part = { text: string } | { token: PatternToken };

export interface OutputPattern {
    parts: Part[];
    /** Where it was set, for the messages: `--output-pattern`, `Output Pattern`. */
    from: string;
}

const KNOWN = PATTERN_TOKENS.map(t => `{${t}}`).join(', ');

/** Bytes one value may take, so a long title does not push the revision out of the name. */
const MAX_VALUE_BYTES = 120;
/** File systems stop at 255 bytes; the rest is for the extension, `_redline` and a temporary name. */
const MAX_NAME_BYTES = 200;

/**
 * Reads a pattern.
 *
 * @param from The flag or key it was given in, for the messages.
 * @throws ExitError 2 for an unknown token, a brace that belongs to none, a
 *         folder in the pattern, or a pattern with nothing in it.
 */
export function parseOutputPattern(raw: string, from = '--output-pattern'): OutputPattern {
    const refuse = (why: string): never => { throw new ExitError(`Error: ${from} "${raw}" ${why}\n`, 2); };

    // The mode decides the extension; one that is spelled out would double.
    const pattern = raw.trim().replace(/\.(?:pdf|html)$/i, '');
    if (!pattern) refuse('is empty');

    const parts = pattern.split(/(\{[^{}]*\})/).filter(Boolean).map((piece): Part => {
        if (!/^\{[^{}]*\}$/.test(piece)) {
            if (/[{}]/.test(piece)) refuse(`has a brace that belongs to no token. Known tokens: ${KNOWN}`);
            if (/[\\/]/.test(piece)) refuse('names a folder. The output is written beside the input; use --output for another place');
            return { text: piece };
        }
        const name = piece.slice(1, -1).trim().toLowerCase();
        const token = PATTERN_TOKENS.find(t => t === name);
        return token ? { token } : refuse(`has an unknown token ${piece}. Known tokens: ${KNOWN}`);
    });
    return { parts, from };
}

/** A frontmatter value as text. A date YAML read as a timestamp is written as the date. */
function plainText(value: unknown): string {
    if (value == null) return '';
    const text = value instanceof Date ? value.toString() : `${value as string}`;
    // The frontmatter reader keeps some dates as the text of a JavaScript Date.
    const isTimestamp = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT/.test(text);
    return isTimestamp ? new Date(text).toISOString().slice(0, 10) : text;
}

/**
 * Text as a part of a file name: no path separator, nothing a file system or a
 * shell-less Windows refuses, no control character, no invisible one that would
 * show the name in another order than it has.
 */
export function nameSafe(text: string): string {
    return text
        .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cs}\\/<>:"|?*]+/gu, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/^[\s.-]+|[\s.-]+$/g, '');
}

/** `text` cut to at most `max` bytes of UTF-8, between two characters. */
function shorten(text: string, max: number): string {
    let bytes = 0;
    let out = '';
    for (const char of text) {
        bytes += Buffer.byteLength(char);
        if (bytes > max) return out.replace(/[\s.-]+$/, '');
        out += char;
    }
    return out;
}

/** `CON`, `NUL.txt` and the like open a device on Windows, whatever the extension. */
const DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/**
 * The output name a pattern gives, without its extension.
 *
 * A token with no value is left out together with the text attached to it, back
 * to the separator before it: `{name}_Rev{revision}` of a document with no
 * revision is its name.
 *
 * @param mark Added as `_<mark>`: the audience of an export the pattern does not tell apart.
 * @throws ExitError 2 when nothing is left of the name, or it is too long for a file system.
 */
export function outputNameFrom(pattern: OutputPattern, values: PatternValues, mark: string | null = null): string {
    const pieces: string[] = [];
    let skipped = '';                    // the text dropped along with the last empty token
    pattern.parts.forEach((part, i) => {
        if ('text' in part) {
            let { text } = part;
            if (skipped) {
                // `({audience})` goes as a whole, and a name does not begin with a separator.
                if (/[([]$/.test(skipped)) text = text.replace(/^[)\]]/, '');
                if (!pieces.join('')) text = text.replace(/^[-_. ]+/, '');
            }
            pieces.push(text);
            return;
        }
        const value = shorten(nameSafe(plainText(values[part.token])), MAX_VALUE_BYTES);
        if (value) { pieces.push(value); skipped = ''; return; }
        skipped = ' ';
        const before = i > 0 ? pattern.parts[i - 1] : null;
        if (before && 'text' in before) {
            const text = pieces.pop() ?? '';
            const kept = text.replace(/[-_. ]*[^-_. ]*$/, '');
            skipped = text.slice(kept.length) || ' ';
            pieces.push(kept);
        }
    });

    const filled = nameSafe(pieces.join(''));
    const refuse = (why: string): never => {
        throw new ExitError(`Error: ${pattern.from} gives a file name that is ${why}\n`, 2);
    };
    if (!filled) refuse('empty for this document');
    const name = nameSafe(mark ? `${filled}_${mark}` : filled);
    if (Buffer.byteLength(name) > MAX_NAME_BYTES) refuse(`too long: ${Buffer.byteLength(name)} bytes, at most ${MAX_NAME_BYTES}`);
    return DEVICE_RE.test(name) ? `_${name}` : name;
}
