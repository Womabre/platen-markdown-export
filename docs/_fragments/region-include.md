# Fragment: include by region

## (a) README

Goes under **Includes**, directly after the `#L` fragments bullet:

  - **`#region=` takes a named region** — `[!include](src/client.ts#region=setup)` takes the lines between `#region setup` and its `#endregion`, so an excerpt stays right when lines are added above it. The markers are the ones editors fold on, behind any comment opening: `//#region setup`, `# region setup`, `-- #region setup`, `/* #region setup */`, `<!-- #region setup -->`, `#pragma region setup`, and Visual Basic's `#Region "setup"` with `#End Region`. The marker lines are left out, those of nested regions too, and the indentation all lines share is dropped. The name is matched exactly and may hold spaces: `#region=Read properties`. It works wherever a line range does: with a language title, on a data file (the header line is kept), and on a markdown file, where the region is spliced inline and only the `<!-- #region … -->` form counts, outside code blocks. A name the file does not have is a warning that lists the regions it has, and nothing is included; so are a region that is empty or never closed. When two regions share a name the first is taken, with a warning.

In the first bullet of **Document register**, "Excerpts (`#L…`)" becomes "Excerpts (`#L…`, `#region=…`)".

## (b) CHANGELOG

### Added

- **Include by region.** `[!include](client.ts#region=setup)` takes the lines
  between `#region setup` and its `#endregion`, in any comment style editors
  fold on (`//`, `#`, `--`, `/* */`, `<!-- -->`, `#pragma region`, Visual
  Basic's `#Region "setup"`). Marker lines are left out, those of nested regions
  too, and shared indentation is dropped. It works wherever a `#L` range does,
  with a language title as well. A region that does not exist is a warning that
  names the regions the file has, and nothing of the file is included.
