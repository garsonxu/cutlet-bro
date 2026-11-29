# Third-Party Notices

This extension (`cutlet-bro`) is licensed under the MIT License — see [`LICENSE`](LICENSE).
The following third-party material is redistributed **inside the packaged `.vsix`** under its
own terms, which the extension's MIT license does not override.

## VS Code Codicons

- **Files in this package:** `media/codicon.ttf`, `media/codicon.css`
- **Copyright:** Copyright (c) Microsoft Corporation
- **Upstream:** [`@vscode/codicons`](https://github.com/microsoft/vscode-codicons) v0.0.45
- **License — dual, by material type:**
  - `codicon.ttf` (the icon artwork / font) — **[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)**
    (upstream `LICENSE`)
  - `codicon.css` (the stylesheet) — **MIT** (upstream `LICENSE-CODE`; the file carries its own
    MIT header)
- **Modifications:** none. Both files are byte-for-byte copies of the upstream `dist/` files,
  copied by `npm run sync-codicons`.

CC BY 4.0 requires attribution, a link to the license, and an indication of whether the material
was modified. This file provides all three for recipients of the `.vsix` and for readers of the source tree.

> Microsoft's license does not grant rights to use Microsoft's name, logos, or trademarks.
> Only generic UI glyphs from the set are used here.
