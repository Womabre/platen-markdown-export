/**
 * The environment for a child process that is not this CLI's Node.js.
 *
 * The VS Code extension runs this CLI on VS Code's own Electron binary with
 * `ELECTRON_RUN_AS_NODE=1`, and children inherit it. Any Electron app started
 * from here would then run as bare Node.js instead: draw.io would fail to
 * export, and an editor that is the default PDF or HTML handler would not open
 * the file. Children that ARE this CLI's Node.js (Playwright's installer, run
 * through `process.execPath`) keep the variable, since they need it.
 */
export function nonNodeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const rest = { ...env };
    delete rest.ELECTRON_RUN_AS_NODE;
    return rest;
}
