# Adding Custom PNG Frames

Drop `.png` images into the matching folders below to replace the colored placeholder shape:

- `assets/idle/` — standing still animation (e.g., `idle_1.png`, `idle_2.png`)
- `assets/walk/` — walking animation (e.g., `walk_1.png`, `walk_2.png`, `walk_3.png`)
- `assets/drag/` — optional, shown while dragging or air-grabbing (falls back to `idle/` if empty)
- `assets/fall/` — optional, shown while falling (falls back to `idle/` if empty)
- `assets/wave/` — optional, shown when waving back (falls back to `idle/` if empty)
- `assets/surprise/` — optional, shown when surprised by a swipe (falls back to `idle/` if empty)
- `assets/tray.png` — optional custom tray icon (16×16 or 32×32 PNG)

## Tips
- Use a **transparent background** for your PNGs.
- Keep frames around **116×116 px** (or smaller/larger with the same aspect ratio—they scale to fit).
- Draw your pet facing **right**; the app automatically flips it horizontally when walking left.
- Frames play in alphabetical/numeric order (`walk_1.png`, `walk_2.png`, ..., `walk_10.png`).
- After adding or editing images while the pet is running, right-click the **tray icon** and click **Reload Sprites**.
