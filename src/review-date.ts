import { formatDate } from './source-writeback';
import type { LintFinding, LintRule } from './lint';

// ── Review date ──────────────────────────────────────────────────────────────
//
// A controlled document says when it has to be looked at again (`Review Date`,
// read by `parseReviewDate` in frontmatter.ts). These are the three places an
// overdue one is caught: the export warning, the `review-overdue` lint finding
// and `--inspect`. Every function takes the clock, so nothing here depends on
// the day a test happens to run.

/**
 * Whether the review date lies before today, by the local calendar. The date
 * itself is still in time: a review due today is not overdue until tomorrow.
 */
export function isReviewOverdue(reviewDate: string | null, now: Date): boolean {
    // Both are YYYY-MM-DD, so text order is date order.
    return reviewDate !== null && reviewDate < formatDate(now);
}

function overdueMessage(reviewDate: string): string {
    return `Review Date ${reviewDate} has passed: this document is overdue for review`;
}

/** What an export warns, so `--strict` refuses an overdue document. */
export function reviewDateWarnings(reviewDate: string | null, now: Date): string[] {
    return isReviewOverdue(reviewDate, now) ? [`WARNING: ${overdueMessage(reviewDate!)}`] : [];
}

/** The `review-overdue` lint rule. It reads the frontmatter, not the rendered HTML. */
export function reviewLintFindings(reviewDate: string | null, now: Date, skip: ReadonlySet<LintRule>): LintFinding[] {
    if (skip.has('review-overdue') || !isReviewOverdue(reviewDate, now)) return [];
    return [{ rule: 'review-overdue', message: overdueMessage(reviewDate!) }];
}
