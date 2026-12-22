import { findTags, hasClass } from './attributes';
import { documentLabels } from './labels';

/**
 * Appendices: a heading marked `{.appendix}` is lettered ("Appendix A. …")
 * instead of numbered, and its sub-headings take the letter (`A.1`, `A.1.2`).
 *
 * This module only decides which label a heading gets. `numberHeadings`
 * (html.ts) asks it from inside its own single pass over the headings, before
 * the table of contents is rebuilt from their text, so letters and numbers have
 * the same guarantee: the body and the TOC cannot disagree.
 */

/** The class an author puts on a heading. */
const APPENDIX_CLASS = 'appendix';

/** A, B, … Z, AA, AB, … for 1, 2, … */
function letterFor(n: number): string {
    let letters = '';
    for (; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
    return letters;
}

interface OpenAppendix {
    /** The level of the marked heading; the appendix ends at the next heading this high. */
    level: number;
    letter: string;
    /** One counter per level below it. */
    counters: number[];
}

/** Walks the headings of one document, in order, and labels those that belong to an appendix. */
export class AppendixLabels {
    private readonly word: string;
    private count = 0;
    /** Innermost last: an appendix may be marked inside another one. */
    private readonly open: OpenAppendix[] = [];

    constructor(lang: string) {
        this.word = documentLabels(lang).appendix;
    }

    /**
     * The label of the next heading: "Appendix A." for a marked one, "A.1" for
     * one below it, null for a heading outside every appendix.
     *
     * The full stop is the one captions have ("Table 1. …"); without it "Appendix
     * A Drawings" does not show where the title starts.
     */
    next(level: number, tag: string): { label: string; marked: boolean } | null {
        while (this.open.length && this.open[this.open.length - 1].level >= level) this.open.pop();

        if (hasClass(tag, APPENDIX_CLASS)) {
            const letter = letterFor(++this.count);
            this.open.push({ level, letter, counters: [] });
            return { label: `${this.word} ${letter}.`, marked: true };
        }

        const appendix = this.open[this.open.length - 1];
        if (!appendix) return null;
        const depth = level - appendix.level;
        appendix.counters.length = depth;
        // A skipped level counts as 0, as it does in the ordinary numbering.
        const numbers = Array.from(appendix.counters, n => n ?? 0);
        numbers[depth - 1]++;
        appendix.counters = numbers;
        return { label: [appendix.letter, ...numbers].join('.'), marked: false };
    }
}

/** Whether any heading of the document is marked as an appendix. */
export function hasAppendices(html: string): boolean {
    return findTags(html, 'h[1-6]').some(tag => hasClass(tag, APPENDIX_CLASS));
}
