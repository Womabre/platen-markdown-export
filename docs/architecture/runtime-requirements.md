# Runtime requirements (not npm-managed)

The external programs an export needs and how `bootstrap.ts` finds or installs them. Reached from [`CLAUDE.md`](../../CLAUDE.md). Domain terms are in [`GLOSSARY.md`](../../GLOSSARY.md).

## WeasyPrint

The PDF engine, an external binary. `findWeasyprint` (`bootstrap.ts`) looks at known install paths, not on PATH. PDF modes fail with exit code 4 when it is missing.

- **Windows install is pinned and checksummed.** `installWeasyprintWindows` downloads WeasyPrint's standalone `weasyprint-windows.zip` release asset (a PyInstaller build with Pango, Cairo, GDK-Pixbuf and GObject bundled, so no Python or GTK runtime is needed) from a pinned version, and `verifyChecksum` checks its SHA-256 before extraction (`WEASYPRINT_WINDOWS_ASSET`). Never fetch the `/releases/latest/download/` alias: its bytes cannot be verified before they are extracted and run.
- **Windows PowerShell is launched without `PSModulePath`** (`windowsPowerShellEnv`, `childenv.ts`). Inherited from PowerShell 7 it makes 5.1 load 7's Archive module, and `Expand-Archive` fails.
- **macOS install needs Homebrew.** `installWeasyprintMac` runs `brew install weasyprint`, and falls back to pip only when that fails with Homebrew present. With no Homebrew it stops with `HOMEBREW_REQUIRED_MESSAGE`: pip installs only the Python half, and the Pango and Cairo libraries come from Homebrew. The extension checks for Homebrew first (`needsHomebrewFirst`, `vscode-extension/src/core.ts`) and offers Homebrew's installer in a terminal.
- It falls back to `installWeasyprintWindowsViaPip` (Python, pip and a separately installed GTK runtime) only when that download fails.
- `runBootstrap` smoke-tests the resolved binary with `weasyprint --version` (`verifyWeasyprintRuns`), so a broken native-library load surfaces at `--setup` and not in the middle of an export.

## Playwright Chromium

Only for rendering Mermaid diagrams, headless.

- `playwright` is an **optionalDependency**, and `mermaid.ts` loads it lazily with `await import`. An install without it is a supported state.
- `isModuleNotFound` tells a missing **package** from a missing **browser**, because the two need different commands to fix.
- `--omit=optional` is not a way to opt out. It is not package-scoped, and sharp ships its platform binaries as optional dependencies, so it breaks image handling.

## draw.io desktop app

Only for rendering `.drawio` diagram references. `findDrawioCli` (`drawio.ts`) looks at PATH and the known install folders; on Windows those are Program Files, Program Files (x86) (where the arm64 installer goes) and `%LOCALAPPDATA%\Programs`, and when none holds draw.io it reads the path from draw.io's uninstall entry in the registry. A non-zero winget exit is not proof draw.io is missing: winget fails with "No available upgrade found" when it is already installed, so `ensureDrawio` looks again before reporting a failed install. `ensureDrawio` (`bootstrap.ts`) installs it through winget, Homebrew cask or snap, alongside WeasyPrint and Chromium.

## Node.js under the VS Code extension

The extension runs the CLI on VS Code's own Electron binary with `ELECTRON_RUN_AS_NODE=1` (`nodeRuntime`, `vscode-extension/src/core.ts`), so no Node.js install is needed. A `nodePath` the user set wins, and a VS Code older than 1.90 (Node below `CLI_MIN_NODE`) falls back to `node` on PATH. The variable is inherited by everything the CLI starts, so every child that is not the CLI's own Node.js (draw.io, the default-app opener) is launched with `nonNodeChildEnv()` (`childenv.ts`), which removes it. The extension probes VS Code's binary once per session (`probeHostRuntime`) and falls back to `node` on PATH when it does not run as Node.js, as in an editor built with Electron's RunAsNode fuse off.

## Web fonts

Optional and currently unused: every shipped theme has an empty `fonts[]` and relies on system font stacks or a style-level `fontImport`.

The capability is `resolveFonts` in `theme.ts`. A `fonts[]` entry carries either a literal `url`, fetched and base64-embedded into the PDF, or an `env` naming an environment variable that holds the URL, for a font behind a licensed link that must not be committed. Adding a font to a theme therefore needs a manifest entry and an `@font-face` in the theme's CSS for the HTML export, and no code change.
