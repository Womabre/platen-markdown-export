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

/**
 * The environment for launching Windows PowerShell 5.1 (`powershell`).
 *
 * PowerShell 7 exports a `PSModulePath` that lists its own modules first, and
 * every child inherits it, through this CLI too. Windows PowerShell then loads
 * PowerShell 7's `Microsoft.PowerShell.Archive`, which calls a .NET overload
 * that 5.1 does not have, and `Expand-Archive` dies with 'Cannot find an
 * overload for "ExtractToDirectory"'. Without the variable, Windows PowerShell
 * builds its own default path.
 *
 * Matched case-insensitively: a spread copy of `process.env` is a plain object
 * and loses the case-insensitive lookup Windows gives the original.
 */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return Object.fromEntries(
        Object.entries(env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    );
}
