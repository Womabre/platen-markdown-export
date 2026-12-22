// ── Regions of an included file ───────────────────────────────────────────────
//
// `[!include](file.ts#region=setup)` takes the lines between `#region setup` and
// its `#endregion`. A line range names lines by number and is wrong after the
// next edit above it; a region moves with the code. The markers are the ones
// editors already fold on (the VS Code convention), so most files that are
// organised this way need no new syntax.

/**
 * What may stand in front of `#region` on a marker line: the opening of a
 * comment, in the spellings of the languages an include is likely to quote. The
 * second `#` form (`# #region`) is how shell and YAML files write it.
 */
const COMMENT_OPEN = String.raw`(?:\/{2,}|-{2,}|\/\*+|\(\*|;+|%+|'|::|[Rr][Ee][Mm]\b|#(?=\s*#))?`;

// `# region` and `#region`: the space is how Python and PowerShell files have
// it. The capitalised form is Visual Basic's, and only without the space, or a
// comment that opens with the word (`# Region of interest`) would be a marker.
const OPEN_RE  = new RegExp(String.raw`^${COMMENT_OPEN}\s*#(?:pragma\s+region|\s*region|Region)(?![\w-])(.*)$`);
const CLOSE_RE = new RegExp(String.raw`^${COMMENT_OPEN}\s*#(?:pragma\s+endregion|\s*endregion|End\s?Region)(?![\w-])`);

const HTML_OPEN_RE  = /^<!--+\s*#region(?![\w-])(.*?)--+>/;
const HTML_CLOSE_RE = /^<!--+\s*#endregion(?![\w-]).*?--+>/;

type Marker = { kind: 'open'; name: string } | { kind: 'close' } | null;

/** The name on an opening marker: no comment closer, no quotes (Visual Basic), single spaces. */
function regionName(rest: string): string {
    return rest
        .replace(/(?:\*+\/|\*\))\s*$/, '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Reads one line as a region marker, or null.
 *
 * In a Markdown file only the HTML comment counts. `# region setup` is a
 * heading there, and the other spellings are text a reader sees.
 */
function readMarker(line: string, markdown: boolean): Marker {
    // Nearly every line stops here.
    if (!/region/i.test(line)) return null;
    // Trimmed for the indentation, and for the `\r` a CRLF file split on `\n` keeps.
    const text = line.trim();
    if (HTML_CLOSE_RE.test(text)) return { kind: 'close' };
    const html = HTML_OPEN_RE.exec(text);
    if (html) return { kind: 'open', name: regionName(html[1]!) };
    if (markdown) return null;
    if (CLOSE_RE.test(text)) return { kind: 'close' };
    const open = OPEN_RE.exec(text);
    return open ? { kind: 'open', name: regionName(open[1]!) } : null;
}

/** Drops the leading whitespace every non-blank line shares. A line of only whitespace becomes empty. */
function dropCommonIndent(lines: string[]): string[] {
    let common: string | null = null;
    for (const line of lines) {
        if (line.trim() === '') continue;
        const indent = /^[ \t]*/.exec(line)![0];
        if (common === null) { common = indent; continue; }
        let shared = 0;
        while (shared < common.length && common[shared] === indent[shared]) shared++;
        common = common.slice(0, shared);
    }
    const width = common?.length ?? 0;
    return lines.map(line => line.trim() === '' ? line.replace(/^[ \t]+/, '') : line.slice(width));
}

export interface RegionOptions {
    /** The text is Markdown: only `<!-- #region -->` is a marker. */
    markdown?: boolean;
    /** Lines that cannot be markers, by index: the fenced code of a Markdown file. */
    fenced?: boolean[];
    /** Drop the indentation the lines share. Off for a data file, where a leading tab is an empty field. */
    dedent?: boolean;
}

/** The lines of a region, or the reason there are none. `note` is a warning beside a result. */
export type RegionResult = { text: string; note?: string } | { problem: string };

const quoteNames = (names: string[]): string => names.map(n => `"${n}"`).join(', ');

/**
 * The lines between `#region <name>` and its `#endregion`.
 *
 * Regions nest: an `#endregion` closes the innermost open one, whatever name it
 * repeats, which is how editors pair them. Every marker line inside the excerpt
 * is dropped with it, so no reader sees one. Of two regions with one name the
 * first is taken, with a note, since the author may have meant the other.
 */
export function extractRegion(text: string, wanted: string, options: RegionOptions = {}): RegionResult {
    const { markdown = false, fenced = [], dedent = true } = options;
    const name  = regionName(wanted);
    const lines = text.split('\n');

    const markerLines = new Set<number>();
    const names = new Set<string>();
    const open: Array<{ name: string; line: number }> = [];
    const found: Array<{ from: number; to: number }> = [];

    lines.forEach((line, i) => {
        const marker = fenced[i] ? null : readMarker(line, markdown);
        if (!marker) return;
        markerLines.add(i);
        if (marker.kind === 'open') {
            open.push({ name: marker.name, line: i });
            if (marker.name) names.add(marker.name);
            return;
        }
        const closed = open.pop();
        if (closed && closed.name === name) found.push({ from: closed.line + 1, to: i });
    });

    if (!name || !names.has(name)) {
        const has = names.size ? `it has ${quoteNames([...names])}` : 'it has no named regions';
        return { problem: name ? `no region "${name}", ${has}` : `the directive names no region, ${has}` };
    }
    // Inner regions close first, so `found` is not in reading order.
    found.sort((a, b) => a.from - b.from);
    const region = found[0];
    if (!region) return { problem: `region "${name}" is never closed (no #endregion)` };

    const picked: string[] = [];
    for (let i = region.from; i < region.to; i++) if (!markerLines.has(i)) picked.push(lines[i]!);
    if (picked.every(line => line.trim() === '')) return { problem: `region "${name}" is empty` };

    return {
        text: (dedent ? dropCommonIndent(picked) : picked).join('\n'),
        ...(found.length > 1 ? { note: `${found.length} regions named "${name}", taking the first` } : {}),
    };
}
