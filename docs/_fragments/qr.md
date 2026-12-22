<!-- Fragment for the merge: (a) goes into README "Markdown features", (b) into CHANGELOG. -->

## (a) README

- **QR codes** — a ` ```qr ` fence draws its content (a URL or any short text) as a QR code, in the PDF and the HTML export. It is inline SVG, so it is sharp at any print size, and the content is only encoded, never opened or fetched. A `Figure:` caption under it is numbered with the other figures. The printed side is 30 mm, white margin included; ` ```qr size=50mm ` changes it (10 mm to 200 mm, in `mm`, `cm`, `in`, `pt` or `px`). The content is taken as written: `{{Variables}}` are not substituted inside a fence. A code holds up to 2331 bytes of UTF-8 text; more than that, or an empty fence, warns (so `--strict` refuses the document) and draws nothing. The longer the text, the finer the code, so print a long one larger.

````markdown
```qr
https://example.com/manuals/pump
```

Figure: Scan for the live instruction
````

## (b) CHANGELOG

### Added

- **QR codes.** A ` ```qr ` fence renders its content as a vector QR code in PDF
  and HTML, takes a `Figure:` caption, and has one option, `size=` (default
  30 mm). Nothing is fetched. Content too long for a QR code warns and renders
  nothing. The encoder is `qrcode-generator` 2.0.4 (MIT, no dependencies).
