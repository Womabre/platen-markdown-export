/**
 * The five CriticMarkup marks, as they are typed. A leaf module with no
 * imports, because two others need the same answer: `review-marks.ts`, which
 * renders the marks, and `redline.ts`, which must move one as a whole and
 * never cut it in half.
 */

export type ReviewMarkKind = 'comment' | 'highlight' | 'addition' | 'deletion' | 'substitution';

export interface ReviewDelimiters { kind: ReviewMarkKind; open: string; close: string }

export const REVIEW_DELIMITERS: readonly ReviewDelimiters[] = [
    { kind: 'comment',      open: '{>>', close: '<<}' },
    { kind: 'highlight',    open: '{==', close: '==}' },
    { kind: 'addition',     open: '{++', close: '++}' },
    { kind: 'deletion',     open: '{--', close: '--}' },
    { kind: 'substitution', open: '{~~', close: '~~}' },
];

const escapeRe = (s: string): string => s.replace(/[+{}]/g, '\\$&');

/**
 * One whole mark: from an opener to the first closer of its kind, with no
 * second opener of that kind in between. `{--}` and its like are not openers
 * (they occur in formulas and as an empty cell's dash).
 *
 * Good for "do not cut here". It does not know about code or escapes, which is
 * why rendering uses the scanner in `review-marks.ts` instead.
 */
export const REVIEW_MARK_SOURCE = `(?:${REVIEW_DELIMITERS
    .map(({ open, close }) => `${escapeRe(open)}(?!\\})(?:(?!${escapeRe(open)})[\\s\\S])*?${escapeRe(close)}`)
    .join('|')})`;

/** A cheap test: whether a text can hold a mark at all. */
export function mayHaveReviewMarks(text: string): boolean {
    return /\{(?:>>|==|\+\+|--|~~)/.test(text);
}
