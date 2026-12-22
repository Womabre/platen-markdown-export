import { cssString, resolvePaperSize, rightMarginMm, DEFAULT_PAGE_MARGIN } from './css';
import type { PageGeometry } from './images';
import { documentLabels } from './labels';
import { log } from './logger';
import { formatDate } from './source-writeback';
import { getActiveTheme } from './theme';

// ── Uncontrolled copy ────────────────────────────────────────────────────────
//
// The line a printed page carries to say it may be out of date: a phrase and
// the day it was exported (`Uncontrolled Copy`, read by `parseUncontrolledCopy`
// in frontmatter.ts). PDF only.
//
// It runs vertically up the right margin. The top and bottom margin boxes are
// all spoken for (header, classification, date and revision, footer logo, page
// number), and a line along the side needs only its own height in margin, so it
// cannot push any of them around.

/** Wider than any line on any paper size this prints on; see the margins below. */
const BOX_WIDTH_MM = 250;
/** One line of 8 pt text. */
const MIN_MARGIN_MM = 4;
/** The width of an average character of 8 pt text, for judging whether a line fits. */
const CHAR_MM = 1.4;

/** A document's text as the inside of a CSS string literal within a `<style>` block. */
function cssText(value: string): string {
    // A form feed ends a CSS string as a newline does, and `</style>` would end
    // the whole block, whatever quotes it stands in.
    return cssString(value.replace(/[\u0000-\u001f\u007f]+/g, ' ')).replace(/</g, '\\3c ');
}

/**
 * The `<style>` block that prints the line, or '' when the document asks for none.
 *
 * `value` is true for the standard phrase of `lang`, or the document's own
 * phrase. The cover has no margin to print in, so it is left out.
 */
export function buildUncontrolledCopyCss(
    value: true | string | null,
    lang: string,
    { pageSize, margins, orientation }: PageGeometry,
    now: Date,
): string {
    if (value === null) return '';
    const labels = documentLabels(lang);
    const phrase = value === true ? labels.uncontrolledCopy : value;
    const line  = `${phrase} - ${labels.exportedOn} ${formatDate(now)}`;
    const paper = resolvePaperSize(pageSize);
    if (line.length * CHAR_MM > (orientation === 'landscape' ? paper.widthMm : paper.heightMm))
        log(`WARNING: Uncontrolled Copy: the line is ${line.length} characters and may run off the page; shorten the phrase`);

    const margin = rightMarginMm(margins ?? DEFAULT_PAGE_MARGIN);
    if (margin < MIN_MARGIN_MM)
        log(`WARNING: Uncontrolled Copy: the right margin (${margin} mm) is too narrow to print the line; use at least ${MIN_MARGIN_MM} mm`);

    // WeasyPrint lays a line that is wider than its box out from the box's left
    // edge, which after the turn pushes it up and off the page. So the box is
    // made wider than the line and hung centred on the margin.
    const offset = Number(((margin - BOX_WIDTH_MM) / 2).toFixed(2));
    return `<style>
@page {
    @right-middle {
        content: "${cssText(line)}";
        white-space: nowrap; text-align: center; transform: rotate(-90deg);
        width: ${BOX_WIDTH_MM}mm; margin-left: ${offset}mm; margin-right: ${offset}mm;
        font-family: ${getActiveTheme().fontBody}; font-size: 8pt; color: gray;
    }
}
@page cover { @right-middle { content: none; } }
</style>`;
}
