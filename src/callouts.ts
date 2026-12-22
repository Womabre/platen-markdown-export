/**
 * Numbered markers over an image: `![panel](panel.png){callouts="1:20%,35%; 2:60%,70%"}`,
 * each entry a number and a position as percentages of the image, from its top
 * left corner.
 *
 * The image is wrapped in a box of exactly its drawn size, and the markers are
 * positioned inside that box, so the same percentages hold in the PDF, in a
 * browser and at any width. The box has to be given its width here: a box that
 * shrink-wraps its image gets it wrong as soon as `max-height` scales the image
 * down, and every marker then lands beside what it points at.
 *
 * Runs after image inlining, when a local or fetched image is a data URI whose
 * pixel size can be read, and after the captions, which look for a bare image.
 */

import sharp from 'sharp';
import { attrOf, isTag, takeAttr, WHOLE_TAG } from './attributes';
import { contentBoxMm } from './css';
import { log } from './logger';
import type { PageGeometry } from './images';

export interface Callout { label: number; x: number; y: number }

const ENTRY_RE = /^\s*(\d{1,3})\s*:\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*$/;

/**
 * The entries of a `callouts` value, or null when any part of it is not one.
 * All or nothing: a diagram with one of its numbers silently missing reads as
 * complete. Only numbers come out, so nothing of the value's text can reach the
 * document.
 */
export function parseCallouts(value: string): Callout[] | null {
    const parts = value.split(';');
    if (parts.length > 1 && !parts[parts.length - 1]!.trim()) parts.pop();
    const callouts: Callout[] = [];
    for (const part of parts) {
        const m = ENTRY_RE.exec(part);
        if (!m) return null;
        const [label, x, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if (x > 100 || y > 100) return null;
        callouts.push({ label, x, y });
    }
    return callouts;
}

// Every tag is matched whole, so an `<img` written inside another tag's value is
// never taken for an image; comments and scripts are matched only to be passed
// over. The last group is an attribute block markdown-it-attrs could not read
// (an unclosed quote), which would otherwise be printed under the image.
const IMAGE_RE = new RegExp(
    String.raw`<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|(${WHOLE_TAG})([ \t]*\{[^{}<\n]*\bcallouts\s*=[^{}<\n]*\})?`,
    'gi',
);

/** An image and the markers it asks for. `callouts` is null when there are none to draw. */
interface Marked { tag: string; callouts: Callout[] | null }

/** Reads one image tag, warning about a value that cannot be drawn. Null: not a tag to change. */
function readImage(tag: string, leftover: string | undefined): Marked | null {
    const taken = takeAttr(tag, 'callouts');
    if (!taken && !leftover) return null;

    const callouts = taken ? parseCallouts(taken.value) : null;
    if (!callouts) {
        const name = attrOf(taken?.tag ?? tag, 'alt') || 'without alt text';
        log(`WARNING: Malformed callouts on image "${name}", drawing the plain image. `
            + `Expected {callouts="1:20%,35%; 2:60%,70%"}, got ${taken ? `"${taken.value}"` : leftover!.trim()}`);
    }
    return { tag: taken?.tag ?? tag, callouts };
}

/** The warnings alone, for `--dry-run`, which inlines no image. */
export function checkCallouts(html: string): void {
    for (const m of html.matchAll(IMAGE_RE))
        if (m[2] && isTag(m[2], 'img')) readImage(m[2], m[3]);
}

/** The pixel size of an inlined image as it is shown, or null when it cannot be read. */
async function naturalSize(src: string): Promise<{ width: number; height: number } | null> {
    const m = /^data:[^,]*?(;base64)?,/.exec(src);
    if (!m) return null;
    try {
        const data = src.slice(m[0].length);
        const buffer = m[1] ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data));
        const { width, height, orientation } = await sharp(buffer).metadata();
        if (!width || !height) return null;
        // EXIF orientations 5 to 8 turn the picture a quarter, and both WeasyPrint
        // and browsers show it turned.
        return (orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
    } catch {
        return null;
    }
}

/** A `width` the author gave the image, as CSS: `{width=200}`, `{width=50%}` or a `style`. */
function authorWidth(tag: string): string | null {
    const styled = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?(?:px|mm|cm|in|pt|em|%))/i.exec(attrOf(tag, 'style') ?? '');
    if (styled) return styled[1]!;
    const m = /^\s*(\d+(?:\.\d+)?)\s*(px|%)?\s*$/.exec(attrOf(tag, 'width') ?? '');
    return m ? `${m[1]}${m[2] ?? 'px'}` : null;
}

/** The width of the box, or null to let it follow the image. */
async function boxWidth(tag: string, maxHeightPx: number): Promise<string | null> {
    const given = authorWidth(tag);
    if (given && !given.endsWith('px')) return given;
    const size = await naturalSize(attrOf(tag, 'src') ?? '');
    if (!size) return given;
    const wanted = given ? parseFloat(given) : size.width;
    return `${Math.floor(Math.min(wanted, maxHeightPx * size.width / size.height))}px`;
}

async function markedImage(image: Marked, maxHeightPx: number): Promise<string> {
    if (!image.callouts) return image.tag;
    const width = await boxWidth(image.tag, maxHeightPx);
    const open = width
        ? `<span class="md-callouts md-callouts-sized" style="max-width:${width}">`
        : '<span class="md-callouts">';
    const markers = image.callouts
        .map(c => `<span class="md-callout" style="left:${c.x}%;top:${c.y}%">${c.label}</span>`)
        .join('');
    return `${open}${image.tag}${markers}</span>`;
}

/**
 * Draws the markers on every image that asks for them.
 *
 * @param geometry The document's page, whose height caps a tall image.
 */
export async function applyCallouts(html: string, geometry?: PageGeometry): Promise<string> {
    if (!/callouts/i.test(html)) return html;

    const box = contentBoxMm(geometry?.pageSize ?? null, geometry?.margins ?? null, geometry?.orientation ?? 'portrait');
    const maxHeightPx = box.heightMm * 96 / 25.4;

    // One at a time: a document marks a handful of images, and each size is read
    // from a full image held in memory.
    const drawn = new Map<string, string>();
    for (const m of html.matchAll(IMAGE_RE)) {
        if (!m[2] || !isTag(m[2], 'img')) continue;
        const image = readImage(m[2], m[3]);
        if (image) drawn.set(m[0], await markedImage(image, maxHeightPx));
    }
    return drawn.size ? html.replace(IMAGE_RE, match => drawn.get(match) ?? match) : html;
}
