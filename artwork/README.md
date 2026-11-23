# GemForge App Icon Artwork

The production icon is generated from `app-icon-source.png` by
`scripts/make-icon.mjs`. Run `npm run icon` to regenerate the Windows ICO, its preview,
NSIS installer bitmaps, and the four Chrome extension PNGs.

## GemForge Dual-Polarity Fusion (3D)

GemForge intentionally replaces upstream CoS's monochrome folder/speech-bubble ribbon
silhouette with a completely distinct brand emblem so both apps remain unmistakable
side-by-side on the Windows taskbar, system tray, and Chrome toolbar:

- **Emblem:** Two interlocking 3D refractive crystalline blades — emerald-teal (Gemini
  Prime) and electric indigo-violet (ChatGPT / Swarm workers) — spiraling around a
  central 4-point Gemini star core inside a dark obsidian rounded squircle (`#0B0F22`).
- **True-colour deterministic pipeline:** `scripts/make-icon.mjs` decodes the checked-in
  non-interlaced 8-bit RGBA `app-icon-source.png` without runtime dependencies, preserves
  its full 3D colour channels with premultiplied area-resampling, and writes every size
  from `1024px` (`build/icon.png`) down to `16px` (`build/icon.ico` + extension icons).
- **In-app stroke mark:** `<g id="i-mark">` in `src/renderer/index.html` renders the
  matching interlocking arcs + 4-point star on the 24×24 vector grid.
