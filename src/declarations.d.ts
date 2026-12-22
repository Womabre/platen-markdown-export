// Type stubs for packages that ship without bundled declarations.

declare module 'markdown-it-attrs' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-footnote' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-abbr' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-container' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginWithOptions;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-mark' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-sub' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-sup' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-deflist' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

declare module 'markdown-it-ins' {
    import type MarkdownIt from 'markdown-it';
    const plugin: MarkdownIt.PluginSimple;
    export default plugin;
    export = plugin;
}

/** The part of `sax` that workbook.ts uses. The package ships no types. */
declare module 'sax' {
    interface SAXParser {
        onerror: (err: Error) => void;
        ondoctype: (doctype: string) => void;
        onattribute: (attribute: { name: string; value: string }) => void;
        onopentag: (tag: { name: string; attributes: Record<string, string> }) => void;
        onclosetag: (name: string) => void;
        ontext: (text: string) => void;
        oncdata: (text: string) => void;
        write(chunk: string): SAXParser;
        close(): SAXParser;
    }
    export function parser(strict: boolean): SAXParser;
}
