<!-- Fragment for the merge: (a) goes into README "Markdown features", (b) into CHANGELOG. -->

## (a) README

- **Work-instruction steps** — inside `::: steps`, each item of the ordered list is one step: a number badge, the text, and the step's first image beside the text. A step is never split across pages, unless it is taller than a page on its own. The image is the first one in the step's own paragraphs (markdown or a raw `<img>`); images in a nested list, table or quote stay where they are, and so does a second image. A `Figure:` caption under the image goes with it. Numbering follows the list's own start number; in a `--diff` redline a deleted step shows × and takes no number, so the other numbers are those of the new document. On a narrow screen the HTML export puts the image under the text. To put an admonition or another `:::` block inside a step, give the outer fence more colons (`:::: steps`).
- **Image callouts** — `{callouts="1:20%,35%; 2:60%,70%"}` on any image draws numbered markers over it, in the PDF and the HTML export: each entry is a number, then the position as percentages of the image from its left and top edge. A value that cannot be read warns (so `--strict` refuses the document) and the plain image is drawn. A raw tag takes the same value: `<img src="panel.png" callouts="1:20%,35%">`.

```markdown
::: steps
1. Switch off the main isolator and lock it.

   ![Isolator](isolator.jpg)

2. Check that the gauge shows zero.
3. Note the drain tap (1) and the earth strap (2).

   ![Panel](panel.png){callouts="1:20%,35%; 2:60%,70%"}

   Figure: The control panel
:::
```

## (b) CHANGELOG

### Added

- **Work-instruction steps.** `::: steps` around an ordered list lays each item
  out as a step: a number badge, the text, and the step's first image beside it,
  with its `Figure:` caption. A step is not split across pages, and the colours
  are the theme's own. A container without an ordered list warns.
- **Image callouts.** `{callouts="1:20%,35%; 2:60%,70%"}` on an image draws
  numbered markers at those percentages of the image, in PDF and HTML, inside
  steps or anywhere else. A malformed value warns and draws the plain image.
