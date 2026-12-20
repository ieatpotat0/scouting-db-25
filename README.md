# FRC Scouting Dashboard

FRC scouting dashboard built for projector analysis and alliance selection meetings. Pulls official competition data via The Blue Alliance, Statbotics, and FIRST Robotics YouTube APIs (pre-loaded before launch or synced live) alongside scouted `.txt` match reports in a local SQLite database.

Configured by default with an anonymized **2026 REBUILT** demo dataset and driven by `game_config.json` so any season's scoring fields can be swapped in without code changes.

## Screenshots

| Dashboard (Official API + REBUILT Scout Numbers) | Team Breakdown (Pit Notes, Charts & Outliers) |
|---|---|
| ![Dashboard](docs/screenshots/01_dashboard.png) | ![Team Breakdown](docs/screenshots/02_team_breakdown.png) |

| 3v3 Matchup & Phase Breakdown | Alliance Partner Finder (Any Captain) |
|---|---|
| ![3v3 Matchup](docs/screenshots/03_matchup_3v3.png) | ![Partner Finder](docs/screenshots/04_partner_finder.png) |

| In-App YouTube Match Video & Official Breakdown | Dark Mode + Live Pick List |
|---|---|
| ![Match Video](docs/screenshots/05_match_video.png) | ![Dark Pick List](docs/screenshots/06_dark_picklist.png) |

## Views

- **Dashboard**: Full-width numeric table with official `Rk`, `W-L`, `OPR/EPA`, and `CCWM` beside scouted averages (`Avg`, `Med`, `Last 3`, `Max`, `Min`, `Total`). Click any team for pit tier/notes, charts, video links, and outlier flagging.
- **Compare**: Multi-graph side-by-side comparison (`Compare Teams`), plus `Matchup & Synergy` for 3v3 alliance breakdowns and `1st Pick / 2nd Pick` partner rankings for any captain team.
- **Matches**: Official match log with Day 1 cutoff predictions, expandable scouted data, 1-click `Prep` into 3v3 matchup, embedded YouTube video playback, and a raw `.txt` / export preview viewer.
- **Pick List (`L`)**: Docked drag-and-drop list with `Auto-Rank`, inline pit notes, `Strike` toggles, `Hide struck teams` filter for live alliance selection, and `.txt` export.
- **Settings (`C`)**: Optional team highlight, 5 neutral accent colors, `Compact / Standard / Big Text` density, outlier exclusion, and custom fit weights.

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

`1` / `2` / `3` switch views · `L` Pick List · `C` Settings · `P` Big Text · `T` Dark/Light · `M` Highlighted Team · `/` Search · `Esc` Close

## Adapting for a New Season

Edit `game_config.json` (or pick a schema under `configs/` inside **Sync & Data**) to update scoring fields, point weights, presets, and charts. Sample datasets live in `test_data_rebuilt_2026/` (REBUILT 2026) and `test_data/` (Reefscape 2025).

## Tests

```bash
.venv/bin/python -m unittest discover -s tests -v
```
