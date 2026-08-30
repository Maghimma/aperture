# Aperture

A log of shooting target cards.

- **Weapon toggle** at the top: All / Air rifle / Air pistol / Firearms. Air rifle
  splits again into open sight and peep sight.
- **Range-day calendar** — weekends only. Tap a day to mark went / missed. Any day
  you logged a card on is ticked automatically.
- **Photo wall** grouped by day, newest first.
- **Card types** — 7 black, 6 black, small card. Picking one fills in its shot count
  and total, and draws the matching bull pattern on cards with no photo.
- Only the date and the weapon are required. Photo, card type, shots, points and
  possible score are all optional — totals and the accuracy chart quietly use
  whichever cards have the numbers.

## Running it

It is a plain static site — no build step, no server, no API keys.

```bash
cd ~/downrange
python3 -m http.server 5173
# then open http://localhost:5173
```

Opening `index.html` directly by double-clicking also works, but a local server is
better: some browsers restrict storage on `file://` pages.

## Deploying

```bash
cd ~/downrange
vercel --prod
```

## Where the data lives

Every card, and every card photo, is stored in this browser on this device
(IndexedDB). Nothing is uploaded anywhere and there is no account.

The trade-off: clearing browser data erases the log, and the log does not follow
you between your laptop and your phone. **Data → Download backup** writes a single
JSON file with all cards and photos; **Restore** reads it back on any device. Take
one occasionally.

## Files

| File | What it is |
|---|---|
| `index.html` | Page shell and layout |
| `style.css` | All styling, light and dark |
| `app.js` | Storage, gallery, stats, chart, forms |
| `manifest.webmanifest` | Lets iOS/Android add it to the home screen |
| `icon-*.png`, `apple-touch-icon.png`, `favicon.png` | App icons |
