# Fragment: profiles

## README

### Options table

| `--profile <name>`             | Use a named set of settings from the project config: theme, style, mode, audience, output pattern and frontmatter. See [Profiles](#profiles) |

### Section (after "Templates and frontmatter defaults")

## Profiles

A document that goes out in several forms needs the same handful of flags every time. Give each form a name in the `platen-markdown-export.json` beside or above the document:

```json
{
  "profiles": {
    "customer": {
      "theme": "acme",
      "style": "Navy",
      "mode": "pdf",
      "audience": "customer",
      "outputPattern": "{title} - Rev {revision}"
    },
    "internal": {
      "mode": "html",
      "audience": "internal",
      "frontmatter": { "Classification": "Internal", "Variables": { "Contact": "Service desk" } }
    }
  }
}
```

```sh
platen-markdown-export --profile customer spec.md
platen-markdown-export --profile internal --mode pdf spec.md   # a flag still wins
```

| Setting | Does what |
|---|---|
| `theme`, `style`, `mode`, `audience` | Replace `Theme`, `Style`, `Mode` and `Audience` of the document |
| `outputPattern` | Names the output; see [Naming the output](#naming-the-output) |
| `frontmatter` | Any other frontmatter keys. `Variables` and `Document Info` are merged per name, every other key replaces the document's |

Highest first: a flag on the command line, the profile, the document, `frontmatterDefaults`. So a default fills in what the document leaves out, and a profile replaces what it says.

- The nearest config file that defines the profile supplies all of it; the user config comes last. Names are read in any casing.
- An unknown profile exits 2 and lists the ones there are. So does a profile with a value that cannot be used. An unknown setting is a warning.
- **A profile never reaches the document.** `--release` and the date stamp write what the document says about itself and nothing else. For the same reason `Status`, `Date`, `Version`, `Revision` and `Revisions` cannot be set by a profile, nor `Export On Save`.
- An audience set by a profile is added to the default output name when it is not the document's own (`spec_Rev2_internal.html`). A profile that sets both `audience` and `outputPattern` names its output itself, so give two such profiles two patterns, or put `{audience}` or `{profile}` in it.
- `--inspect --profile <name>` prints the frontmatter as that export would read it.

## docs/FRONTMATTER.md

No new key. Paragraph after the one about `frontmatterDefaults`:

A profile in that same file, chosen with `--profile <name>`, replaces keys the
document does set, for that one export; see [Profiles](../README.md#profiles).

## CHANGELOG (Added)

- **Profiles.** `"profiles"` in a `platen-markdown-export.json` holds named sets
  of settings (`theme`, `style`, `mode`, `audience`, `outputPattern` and
  `frontmatter`), and `--profile <name>` exports with one. A profile wins over
  the document's frontmatter and an explicit flag wins over the profile. An
  unknown profile exits 2 and lists the known ones. Nothing of a profile is
  written into the document, on a release either, and it cannot set the
  document's status, date or revisions.
