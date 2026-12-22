# Fragment: release to git (F7)

## README

### Options table (after `--release-note`)

| `--tag`                        | With `--release`: commit the document as it was released, that file alone, and put an annotated tag `<name>-Rev<revision>` on the commit (spaces in the name become hyphens). Local only. See [Tagging a release in git](#tagging-a-release-in-git) |

### Section, after "Cutting a release is not." and its examples

#### Tagging a release in git

Add `--tag`, and the release can be found again:

```sh
platen-markdown-export --release --tag spec.md        # export, commit, tag spec-Rev3, move on to revision 4
platen-markdown-export --diff spec-Rev3 spec.md       # later: what changed since that release
```

Once every output is written, the document is committed on its own and that commit gets an annotated tag, `<name>-Rev<revision>`, with the `--release-note` in both messages. git allows no spaces in a tag, so each run of whitespace in the document's name becomes one hyphen: `Functional design.md` at revision 2 is tagged `Functional-design-Rev2`. The file keeps its name. The tagged copy is word for word the text the outputs were made from. Then the release is cut as usual, so the document in your folder is already the next revision; that change is left for you to commit with your next edits. It also holds the release note's `Remarks`, which are written when the release is cut and so are not in the tagged copy.

Only the document is committed. Other changes you had staged stay staged, the exported files are not added, and nothing is ever pushed. When the current commit already holds the released text, the tag goes on that commit and no new one is made. Your commit hooks and signing settings apply; if a hook puts anything else in the commit, the commit is taken back and nothing is tagged.

Everything that would stop the tag is checked before the export, and exits 2 with nothing written:

- the document is not in a git work tree, is ignored by git, or is a symbolic link,
- the tag already exists, because the revision was released before or because another document's name gives the same tag (`Functional design.md` and `Functional-design.md` do),
- a merge, rebase, cherry-pick, revert or bisect is in progress, or there are unresolved conflicts,
- git does not know your name and email address,
- there is nothing to release (`Status` is not `Released`, no `Revisions` row, no `Mode`), or `Revision` and the last `Revisions` row disagree,
- the name still makes no valid tag once its spaces are hyphens: it starts with `-` or `.`, or holds `..` or one of `~ ^ : ? * [ \`,
- `--tag` without `--release`, or with `--no-bump`, `--watch`, `--inspect` or more than one document.

If something fails after the export (a hook refuses the commit, signing fails), the run exits 1, the outputs stay, and the release is not cut: fix it and run the same command again. The same goes for `--strict`: with `--tag`, a run it refuses (exit 6) makes no commit and no tag, and the document stays at the revision it was.

`--dry-run` with `--release --tag` runs these checks and names the tag it would make.

## CHANGELOG

### Added

- **`--tag`: a release recorded in git.** With `--release`, the document is
  committed as it was released, that file alone, and the commit gets an
  annotated tag `<name>-Rev<revision>`, which `--diff` can then name. Spaces in
  the document's name become hyphens in the tag. Other staged changes stay staged, and nothing is pushed. A folder that is no git
  work tree, a tag that exists, a merge or rebase in progress, a missing git
  identity or a name git does not allow in a tag is refused with exit 2 before
  anything is exported. Commit hooks and signing apply as usual; a commit a
  hook added other files to is taken back. With `--strict`, a run that raised a
  warning is not committed, not tagged and not released.
