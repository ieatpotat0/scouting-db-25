# FRC Scouting Dashboard

Minimal FRC scouting dashboard built for projectors and alliance selection meetings. Defaults to **Dark Mode** and pulls official competition data via The Blue Alliance, Statbotics, and FIRST Robotics YouTube APIs alongside scouted `.txt` match reports in a local SQLite database.

Pre-loaded with an anonymized **2026 REBUILT** demo dataset (`Teams 111–147`) and driven by `game_config.json` so any season's scoring fields can be swapped in without code changes.

## Screenshots

| Dashboard (Dark Default · Overview & Hover Definitions) | Team Breakdown (Charts, Pit Notes & Video Links) |
|---|---|
| ![Dashboard](docs/screenshots/01_dashboard.png) | ![Team Breakdown](docs/screenshots/02_team_breakdown.png) |

| 3v3 Matchup & Phase Breakdown | Alliance Partner Finder (Any Captain) |
|---|---|
| ![3v3 Matchup](docs/screenshots/03_matchup_3v3.png) | ![Partner Finder](docs/screenshots/04_partner_finder.png) |

| In-App YouTube Match Video & Official Breakdown | Live Pick List & Strike Filter |
|---|---|
| ![Match Video](docs/screenshots/05_match_video.png) | ![Dark Pick List](docs/screenshots/06_dark_picklist.png) |

## Views & Interactions

- **Dashboard**: Clean **Overview** table (`Rank`, `OPR/EPA`, `Matches`, `Total`, `Auto`, `Teleop`, `Endgame`, `Fuel`, `Tower`) with sticky headers, smooth row-reorder animations, phase tabs (`Auto`, `Teleop`, `Tower & Roles`, `All`), and stat modes (`Avg`, `Med`, `Last 3`, `Max`, `Min`, `Total`).
  - **Hover Definitions**: Hover any column header, stat button, or shaded cell to see its definition and event-relative percentile.
  - **Event-Relative Shading**: Calm 3-band percentile color coding on key score columns only — **Green** (top 30%), **Yellow** (middle 40%), **Red** (bottom 30%) relative to the current competition.
  - **Right-Click Menu & Quick Jump**: Right-click any team or match row for instant actions, or press `Cmd/Ctrl+K` to jump to any team, match video (`Q12`), or action.
- **Team Breakdown**: Inline score sparkline, clickable per-match phase bars, `‹` / `›` team stepping (`[` / `]`), pit notes, tags, and tiers.
- **Compare**: Multi-graph side-by-side comparison (`Compare Teams`), plus `Matchup & Synergy` for 3v3 alliance breakdowns and `1st Pick / 2nd Pick` partner rankings.
- **Matches**: Official match log with Day 1 cutoff predictions, in-place expandable scouted cards, 1-click `Prep`, embedded in-app YouTube playback (`▶ Watch`) with `‹ Prev` / `Next ›` match stepping (`←` / `→`), direct YouTube links (`YT ↗`), and a raw `.txt` / export preview viewer.
- **Sync & Data**: Sync any live or past competition by event key, TBA/Statbotics URL, or 1-click **Past TBA Events** presets (`2026casnv`, `2025casj`, `2025gal`, `2024casj`), plus drag-and-drop `.txt`/`.csv`/`.json` uploads.
- **Pick List (`L`) & Settings (`C`)**: Docked drag-and-drop pick list with inline editable notes, `Strike` + `Hide struck teams` with **Undo** toasts, Dark/Light toggle (`T`), 5 accent colors, `Compact / Standard / Big Text` density, outlier exclusion, and custom fit weights.

## Quick Start

```bash
# macOS / Linux
./start.sh

# Windows
start.bat
```

Or run manually:

```bash
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python app.py               # Use --host 0.0.0.0 to share on pit LAN
```

Open `http://127.0.0.1:5000`. Optionally set `TBA_API_KEY` (or enter it in **Sync & Data**) for direct TBA API v3 access; syncing also works keyless via public TBA + Statbotics.

## Shortcuts

`Cmd/Ctrl+K` Quick Jump · `1` / `2` / `3` Views · `L` Pick List · `C` Settings · `P` Big Text · `T` Dark/Light · `M` Highlighted Team · `/` Search · `↑`/`↓` + `Enter` Open Row · `[`/`]` Prev/Next Team · `←`/`→` Prev/Next Match Video · `Esc` Close

## Adapting for a New Season

Edit `game_config.json` (or switch schemas under `configs/` inside **Sync & Data**) to update scoring fields, point weights, presets, and charts. Sample `.txt` datasets live in `test_data_rebuilt_2026/` (REBUILT 2026) and `test_data/` (Reefscape 2025).

## Tests

```bash
.venv/bin/python -m unittest discover -s tests -v
```
