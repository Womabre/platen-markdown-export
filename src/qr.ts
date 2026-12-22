/**
 * ```` ```qr ```` fences: the fence's text as a QR code, drawn as inline SVG so
 * it stays sharp at any print size and needs no browser, network or image file.
 * The text is only ever encoded, never opened.
 *
 * The code is made while the Markdown is rendered, so `--dry-run` and `--lint`
 * raise the same warnings an export does.
 */

import qrcode from 'qrcode-generator';
import type MarkdownIt from 'markdown-it';
import { escHtml } from './frontmatter';
import { log } from './logger';

/** What version 40 holds in byte mode at error correction M. */
export const QR_MAX_BYTES = 2331;

/** The blank margin around a code, in modules, that a scanner needs to find it. */
const QUIET_ZONE = 4;

const DEFAULT_SIZE = '30mm';
const MM_PER_UNIT: Record<string, number> = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, px: 25.4 / 96 };
const MIN_MM = 10;
const MAX_MM = 200;

/** The printed side, quiet zone included: `qr size=45mm` in the fence's info string. */
function sizeOf(options: string[]): string {
    let size = DEFAULT_SIZE;
    for (const option of options) {
        const m = /^size=(\d+(?:\.\d+)?)(mm|cm|in|pt|px)$/i.exec(option);
        const mm = m ? Number(m[1]) * MM_PER_UNIT[m[2]!.toLowerCase()]! : NaN;
        if (mm >= MIN_MM && mm <= MAX_MM) {
            size = `${m![1]}${m![2]!.toLowerCase()}`;
        } else {
            log(`WARNING: Ignoring "${option}" on a \`\`\`qr fence. `
                + `The one option is size=<${MIN_MM}mm to ${MAX_MM}mm>, in mm, cm, in, pt or px`);
        }
    }
    return size;
}

/** One path over the dark modules, a rectangle per horizontal run. */
function modulePath(qr: ReturnType<typeof qrcode>): string {
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row++) {
        for (let col = 0; col < count; col++) {
            if (!qr.isDark(row, col)) continue;
            let end = col + 1;
            while (end < count && qr.isDark(row, end)) end++;
            d += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h${end - col}v1h${col - end}z`;
            col = end;
        }
    }
    return d;
}

/** The figure for one fence, or nothing (with a warning) when there is no code to draw. */
export function renderQr(content: string, info: string): string {
    const payload = content.trim();
    if (!payload) {
        log('WARNING: Empty ```qr fence, nothing drawn');
        return '';
    }
    const bytes = Buffer.from(payload, 'utf8');
    if (bytes.length > QR_MAX_BYTES) {
        log(`WARNING: A \`\`\`qr fence holds ${bytes.length} bytes, more than the ${QR_MAX_BYTES} a QR code takes; nothing drawn`);
        return '';
    }
    const size = sizeOf(info.trim().split(/\s+/).slice(1));

    const qr = qrcode(0, 'M');
    // The library takes one byte per character, so hand it the UTF-8 bytes as
    // characters; given the text itself it would drop all but the low byte.
    qr.addData(bytes.toString('latin1'), 'Byte');
    qr.make();

    const side = qr.getModuleCount() + 2 * QUIET_ZONE;
    const label = payload.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
    // Colours as `style`, so a pass that recolours the icons of an admonition
    // by their `fill` attribute leaves a code inside one black on white.
    return '<div class="diagram-figure qr-figure">'
        + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="${size}" height="${size}"`
        + ` style="width:${size};height:${size};max-width:100%" shape-rendering="crispEdges"`
        + ` role="img" aria-label="QR code: ${escHtml(label)}">`
        + `<rect width="${side}" height="${side}" style="fill:white"/>`
        + `<path style="fill:black" d="${modulePath(qr)}"/>`
        + '</svg></div>\n';
}

/** Takes over ```` ```qr ```` fences; every other fence renders as before. */
export function registerQrFence(md: MarkdownIt.MarkdownIt): void {
    const fence = md.renderer.rules.fence!;
    md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const { info, content } = tokens[idx]!;
        return /^qr(\s|$)/.test(info.trim())
            ? renderQr(content, info)
            : fence(tokens, idx, options, env, self);
    };
}

/** The layout of the figure, for a document that has one. */
export function buildQrCss(html: string): string {
    if (!html.includes('<div class="diagram-figure qr-figure">')) return '';
    return `<style>
/* ── QR codes (\`\`\`qr) ─────────────────────────────────── */
.qr-figure { display: block; margin: 1em auto 0.5em; text-align: center; break-inside: avoid; page-break-inside: avoid; }
.qr-figure > svg { display: block; margin: 0 auto; }
</style>`;
}
