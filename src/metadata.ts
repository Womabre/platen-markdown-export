import { attrOf, findTags, setAttr } from './attributes';
import { escHtml } from './frontmatter';

// ── Search metadata ──────────────────────────────────────────────────────────
//
// What a document management system indexes a file on (`Keywords` and
// `Subject`, read in frontmatter.ts). One `<meta>` tag each: the HTML export
// carries them as they are, and WeasyPrint writes `keywords` to the PDF's
// /Keywords and `description` to its /Subject.

export interface SearchMetadata {
    keywords?: string[];
    subject?: string | null;
}

function metaTag(name: string, value: string): string {
    // `name` goes in before the value does, so that it stands first in the tag
    // and a value holding the text "name=" is not read as the attribute.
    const empty = setAttr(setAttr('<meta>', 'content', ''), 'name', name);
    return setAttr(empty, 'content', escHtml(value));
}

/**
 * The tags to add to `html` for `meta`. Like the title and the author, they are
 * only ever added: an `.html` input that declares its own keeps it.
 */
export function searchMetaTags(html: string, meta: SearchMetadata): string[] {
    // The head only: a tag the body happens to show is not the document's own.
    const head = /<head\b[^>]*>[\s\S]*?<\/head\s*>/i.exec(html)?.[0] ?? '';
    const declared = new Set(findTags(head, 'meta').map(tag => attrOf(tag, 'name')?.toLowerCase()));
    return ([['keywords', meta.keywords?.join(', ')], ['description', meta.subject]] as const)
        .flatMap(([name, value]) => value && !declared.has(name) ? [metaTag(name, value)] : []);
}
