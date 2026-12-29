# FRC Scouting Dashboard

Minimal FRC scouting dashboard built for projectors and alliance selection meetings. Defaults to **Dark Mode** and pulls official competition data via The Blue Alliance, Statbotics, and FIRST Robotics YouTube APIs alongside scouted `.txt` match reports in a local SQLite database.

Pre-loaded with an anonymized **2026 REBUILT** demo dataset (`Teams 111–147`) and driven by `game_config.json` so any season's scoring fields can be swapped in without code changes.

![FRC Scouting Dashboard Showcase](docs/media/showcase.gif)

<sub>[Watch full 720p showcase video with audio (MP4)](docs/media/showcase.mp4)</sub>

## Live Previews

| Dashboard (Hover Definitions, 3-Band Percentiles & FLIP Sort) | Team Breakdown (`⌘K` Quick Jump, Sparkline & Steppers) |
|---|---|
| ![Dashboard](docs/media/01_dashboard.gif) | ![Team Breakdown](docs/media/02_team_breakdown.gif) |

| 3v3 Matchup & Animated Phase Breakdown | Alliance Partner Finder (`1st Pick` / `2nd Pick` Fit) |
|---|---|
| ![3v3 Matchup](docs/media/03_matchup_3v3.gif) | ![Partner Finder](docs/media/04_partner_finder.gif) |

| In-App FIRST YouTube Match Video & Official Breakdown | Live Pick List, Strike & One-Click Undo |
|---|---|
| ![Match Video](docs/media/05_match_video.gif) | ![Pick List Workflow](docs/media/06_picklist_workflow.gif) |

## Views & Interactions

- **Dashboard**: Clean **Overview** table (`Rank`, `OPR/EPA`, `Matches`, `Total`, `Auto`, `Teleop`, `Endgame`, `Fuel`, `Tower`) with sticky headers, smooth FLIP row-reorder animations, phase tabs (`Auto`, `Teleop`, `Tower & Roles`, `All`), and stat modes (`Avg`, `Med`, `Last 3`, `Max`).
  - **Hover Definitions**: Hover any column header, stat pill, or shaded cell to see its definition and event-relative percentile.
  - **Event-Relative Shading**: Calm 3-band percentile color coding on key score columns only — **Green** (top 30%), **Yellow** (middle 40%), **Red** (bottom 30%) relative to the current competition.
  - **Right-Click Context Panel & Quick Jump**: Right-click any team row, match row, alliance badge, compare chip, or pick list item for an instant frosted panel (inline `S / A / B / C / DNP` tier picker, breakdown, compare, highlight, strike, match video/prep), or press `Cmd/Ctrl+K` to jump anywhere.
- **Team Breakdown**: Inline score sparkline, clickable per-match phase bars, `‹` / `›` team stepping (`[` / `]`), pit notes, tags, and tiers.
- **Compare**: Multi-graph side-by-side comparison (`Compare Teams`), plus `Matchup & Synergy` for 3v3 alliance breakdowns and `1st Pick / 2nd Pick` partner rankings.
- **Matches**: Official match log with Day 1 cutoff predictions, in-place expandable scouted cards, hover-revealed `Prep`, embedded in-app YouTube playback (`▶ Watch`) with `‹ Prev` / `Next ›` match stepping (`←` / `→`), and a unified `Exports` / raw `.txt` viewer.
- **Sync & Data**: Sync any live or past competition by event key, TBA/Statbotics URL, or 1-click **Past TBA Events** presets (`2026casnv`, `2025casj`, `2025gal`, `2024casj`), plus drag-and-drop `.txt`/`.csv`/`.json` uploads.
- **Pick List (`L`) & Settings (`C`)**: Docked drag-and-drop pick list with inline editable notes, `Strike` + `Hide struck teams` with **Undo** toasts, `⋯` list actions menu, Dark/Light toggle (`T`), 5 accent colors, `Compact / Standard / Big Text` density, outlier exclusion, and custom fit weights.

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
