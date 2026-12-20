"""SQLite storage and multi-format scouting record importer."""

from __future__ import annotations

import csv
import io
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from werkzeug.utils import secure_filename

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DEFAULT_DB_PATH = BASE_DIR / "scouting.db"
UPLOAD_FOLDER = BASE_DIR / "uploads"
CONFIG_PATH = BASE_DIR / "game_config.json"
CONFIGS_DIR = BASE_DIR / "configs"

ALLOWED_EXTENSIONS = {".txt", ".csv", ".json"}
VALID_TIERS = {"", "S", "A", "B", "C", "DNP"}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_db_connection(db_path: Path | str = DEFAULT_DB_PATH) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


# Config management

def validate_game_config(cfg: dict[str, Any]) -> tuple[bool, list[str]]:
    errors: list[str] = []
    if not isinstance(cfg, dict):
        return False, ["Config must be a JSON object."]

    for required in ("seasonId", "seasonName", "fields", "computedMetrics", "phases"):
        if required not in cfg:
            errors.append(f"Missing required key: '{required}'")

    fields = cfg.get("fields")
    if not isinstance(fields, list) or len(fields) == 0:
        errors.append("'fields' must be a non-empty list.")
        return False, errors

    field_keys: set[str] = set()
    valid_types = {"int", "float", "bool", "enum", "string"}
    for idx, field in enumerate(fields):
        if not isinstance(field, dict):
            errors.append(f"fields[{idx}] must be an object.")
            continue
        key = field.get("key")
        ftype = field.get("type")
        if not key or not isinstance(key, str):
            errors.append(f"fields[{idx}] is missing a string 'key'.")
            continue
        if key in field_keys:
            errors.append(f"Duplicate field key: '{key}'.")
        field_keys.add(key)
        if ftype not in valid_types:
            errors.append(f"Field '{key}' has invalid type '{ftype}'. Expected one of {sorted(valid_types)}.")
        if ftype == "enum" and not isinstance(field.get("enumValues"), list):
            errors.append(f"Enum field '{key}' must define an 'enumValues' array.")

    computed = cfg.get("computedMetrics", [])
    if not isinstance(computed, list):
        errors.append("'computedMetrics' must be a list.")
    else:
        valid_ops = {"phase_points", "sum", "weighted_sum", "sum_metrics"}
        metric_keys: set[str] = set()
        for idx, metric in enumerate(computed):
            if not isinstance(metric, dict):
                errors.append(f"computedMetrics[{idx}] must be an object.")
                continue
            mkey = metric.get("key")
            op = metric.get("op")
            if not mkey or not isinstance(mkey, str):
                errors.append(f"computedMetrics[{idx}] missing string 'key'.")
                continue
            if mkey in metric_keys or mkey in field_keys:
                errors.append(f"Duplicate metric/field key: '{mkey}'.")
            metric_keys.add(mkey)
            if op not in valid_ops:
                errors.append(f"Computed metric '{mkey}' has invalid op '{op}'.")

    return len(errors) == 0, errors


def load_game_config(config_path: Path = CONFIG_PATH) -> dict[str, Any]:
    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    ok, errors = validate_game_config(cfg)
    if not ok:
        raise ValueError(f"Invalid game config ({config_path}): {'; '.join(errors)}")
    return cfg


def save_game_config(cfg: dict[str, Any], config_path: Path = CONFIG_PATH) -> dict[str, Any]:
    ok, errors = validate_game_config(cfg)
    if not ok:
        raise ValueError("; ".join(errors))
    tmp_path = config_path.with_suffix(".json.tmp")
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_path, config_path)
    return cfg


def list_config_templates(configs_dir: Path = CONFIGS_DIR) -> list[dict[str, Any]]:
    if not configs_dir.exists():
        return []
    templates = []
    for path in sorted(configs_dir.glob("*.json")):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            templates.append({
                "id": path.stem,
                "filename": path.name,
                "seasonId": data.get("seasonId", path.stem),
                "seasonYear": data.get("seasonYear"),
                "seasonName": data.get("seasonName", path.stem),
                "eventName": data.get("eventName", ""),
                "description": data.get("description", ""),
            })
        except Exception:
            continue
    return templates


# Schema init

def init_db(db_path: Path | str = DEFAULT_DB_PATH) -> None:
    """Create persistent tables if they do not exist (never drops existing data)."""
    UPLOAD_FOLDER.mkdir(parents=True, exist_ok=True)
    with get_db_connection(db_path) as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS scouting_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                season_id TEXT NOT NULL,
                matchnum INTEGER NOT NULL,
                teamnum INTEGER NOT NULL,
                color TEXT NOT NULL DEFAULT 'unknown',
                scoutername TEXT NOT NULL DEFAULT 'Unknown',
                notes TEXT NOT NULL DEFAULT '',
                source_file TEXT NOT NULL DEFAULT '',
                data_json TEXT NOT NULL DEFAULT '{}',
                is_outlier INTEGER NOT NULL DEFAULT 0,
                outlier_reason TEXT NOT NULL DEFAULT '',
                imported_at TEXT NOT NULL,
                UNIQUE(season_id, matchnum, teamnum)
            )
        """)
        conn.execute("""
            CREATE INDEX IF NOT EXISTS idx_scouting_season_team
            ON scouting_records(season_id, teamnum, matchnum)
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS pick_lists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS pick_list_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                list_id INTEGER NOT NULL,
                teamnum INTEGER NOT NULL,
                rank_index INTEGER NOT NULL DEFAULT 0,
                picked INTEGER NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                FOREIGN KEY (list_id) REFERENCES pick_lists(id) ON DELETE CASCADE,
                UNIQUE(list_id, teamnum)
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS team_meta (
                teamnum INTEGER PRIMARY KEY,
                nickname TEXT NOT NULL DEFAULT '',
                tier TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                pit_notes TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS event_info (
                event_key TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                year INTEGER NOT NULL DEFAULT 2026,
                location TEXT NOT NULL DEFAULT '',
                start_date TEXT NOT NULL DEFAULT '',
                end_date TEXT NOT NULL DEFAULT '',
                sources_json TEXT NOT NULL DEFAULT '[]',
                synced_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS official_teams (
                event_key TEXT NOT NULL,
                teamnum INTEGER NOT NULL,
                nickname TEXT NOT NULL DEFAULT '',
                city TEXT NOT NULL DEFAULT '',
                state_prov TEXT NOT NULL DEFAULT '',
                country TEXT NOT NULL DEFAULT '',
                official_rank INTEGER,
                ranking_score REAL,
                wins INTEGER NOT NULL DEFAULT 0,
                losses INTEGER NOT NULL DEFAULT 0,
                ties INTEGER NOT NULL DEFAULT 0,
                matches_played INTEGER NOT NULL DEFAULT 0,
                opr REAL,
                auto_opr REAL,
                teleop_opr REAL,
                endgame_opr REAL,
                epa_total REAL,
                epa_auto REAL,
                epa_teleop REAL,
                epa_endgame REAL,
                extra_json TEXT NOT NULL DEFAULT '{}',
                PRIMARY KEY (event_key, teamnum)
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS official_matches (
                match_key TEXT PRIMARY KEY,
                event_key TEXT NOT NULL,
                comp_level TEXT NOT NULL,
                set_number INTEGER NOT NULL DEFAULT 1,
                match_number INTEGER NOT NULL,
                label TEXT NOT NULL DEFAULT '',
                sort_order INTEGER NOT NULL DEFAULT 0,
                red_teams_json TEXT NOT NULL DEFAULT '[]',
                blue_teams_json TEXT NOT NULL DEFAULT '[]',
                red_score INTEGER,
                blue_score INTEGER,
                red_auto INTEGER,
                blue_auto INTEGER,
                red_teleop INTEGER,
                blue_teleop INTEGER,
                red_endgame INTEGER,
                blue_endgame INTEGER,
                winner TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'upcoming',
                has_video INTEGER NOT NULL DEFAULT 0,
                video_key TEXT NOT NULL DEFAULT '',
                pred_red_score REAL,
                pred_blue_score REAL,
                pred_red_win_prob REAL,
                pred_source TEXT NOT NULL DEFAULT '',
                predicted_time INTEGER,
                breakdown_json TEXT NOT NULL DEFAULT '{}'
            )
        """)
        conn.execute("""
            CREATE INDEX IF NOT EXISTS idx_official_matches_event
            ON official_matches(event_key, sort_order)
        """)
        # Safe schema migration: add raw_text to existing scouting_records tables
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(scouting_records)").fetchall()}
        if "raw_text" not in cols:
            conn.execute("ALTER TABLE scouting_records ADD COLUMN raw_text TEXT NOT NULL DEFAULT ''")
        conn.commit()


# Multi-format parsing

def _normalize_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    return text in {"true", "1", "yes", "y", "on"}


def _normalize_number(value: Any, as_float: bool = False, default: int | float = 0) -> int | float:
    if value is None or value == "":
        return default
    try:
        num = float(str(value).strip())
        return round(num, 3) if as_float else int(round(num))
    except (ValueError, TypeError):
        return default


def _normalize_color(value: Any) -> str:
    text = str(value or "").strip().lower()
    if text.startswith("r"):
        return "red"
    if text.startswith("b"):
        return "blue"
    return "unknown"


def _normalize_enum(value: Any, field: dict[str, Any]) -> str:
    enum_vals = field.get("enumValues", [])
    default = field.get("default", enum_vals[-1] if enum_vals else "None")
    if value is None:
        return str(default)
    text = str(value).strip()
    if not text:
        return str(default)
    for candidate in enum_vals:
        if candidate.lower() == text.lower():
            return candidate
    return text


def normalize_record(raw: dict[str, Any], config: dict[str, Any], source_file: str = "") -> dict[str, Any]:
    """Normalize any raw dict (from .txt, .csv, or .json) against `config`."""
    aliases = {k.upper(): v for k, v in config.get("legacyKeyAliases", {}).items()}
    ignore = {k.upper() for k in config.get("ignoreKeys", [])}
    field_map = {f["key"].lower(): f for f in config.get("fields", [])}

    upper_raw: dict[str, Any] = {}
    canonical: dict[str, Any] = {}
    for k, v in raw.items():
        if k is None:
            continue
        clean_k = str(k).lstrip("\ufeff").strip()
        upper_k = clean_k.upper()
        if upper_k in ignore:
            continue
        target = aliases.get(upper_k, clean_k).lower()
        canonical[target] = v
        upper_raw[upper_k] = v

    match_raw = canonical.get("matchnum")
    team_raw = canonical.get("teamnum")
    if match_raw in (None, "") or team_raw in (None, ""):
        raise ValueError("Missing required MATCHNUM and/or TEAMNUM field.")

    try:
        matchnum = int(float(str(match_raw).strip()))
        teamnum = int(float(str(team_raw).strip()))
    except (ValueError, TypeError) as exc:
        raise ValueError(f"Invalid MATCHNUM ({match_raw!r}) or TEAMNUM ({team_raw!r}).") from exc

    if matchnum < 0 or teamnum <= 0:
        raise ValueError(f"Out-of-range match ({matchnum}) or team ({teamnum}).")

    color = _normalize_color(canonical.get("color", ""))
    scoutername = str(canonical.get("scoutername") or "Unknown").strip() or "Unknown"
    notes = str(canonical.get("notes") or "").strip()

    data: dict[str, Any] = {}
    for fkey, fdef in field_map.items():
        ftype = fdef.get("type", "int")
        default = fdef.get("default")
        val = canonical.get(fkey, None)
        if ftype == "bool":
            data[fkey] = _normalize_bool(default if val is None else val)
        elif ftype == "int":
            data[fkey] = int(_normalize_number(val, as_float=False, default=int(default or 0)))
        elif ftype == "float":
            data[fkey] = float(_normalize_number(val, as_float=True, default=float(default or 0.0)))
        elif ftype == "enum":
            data[fkey] = _normalize_enum(val, fdef)
        else:
            data[fkey] = str(default if val is None else val).strip()

    # Preserve unrecognized extra keys so switching configs later doesn't lose raw values
    reserved = {"matchnum", "teamnum", "color", "scoutername", "notes", "yourname", "match", "team", "scouter", "alliance"}
    for k, v in canonical.items():
        if k not in field_map and k not in reserved and v not in (None, ""):
            data[k] = v

    return {
        "season_id": config["seasonId"],
        "matchnum": matchnum,
        "teamnum": teamnum,
        "color": color,
        "scoutername": scoutername,
        "notes": notes,
        "source_file": source_file,
        "data": data,
    }


def parse_kv_text(text: str) -> list[dict[str, Any]]:
    """Parse one or more legacy KEY:VALUE blocks (separated by `---` lines)."""
    text = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"(?m)^-{3,}\s*$", text)
    parsed: list[dict[str, Any]] = []
    for block in blocks:
        record: dict[str, Any] = {}
        for line in block.split("\n"):
            stripped = line.strip()
            if not stripped or ":" not in stripped:
                continue
            key, value = stripped.split(":", 1)
            key = key.strip()
            if key:
                record[key] = value.strip()
        if record:
            parsed.append(record)
    return parsed


def parse_scouting_payload(content: str, filename: str = "paste.txt") -> list[dict[str, Any]]:
    """Auto-detect and parse .json, .csv, or legacy KEY:VALUE .txt text."""
    stripped = content.lstrip("\ufeff").strip()
    if not stripped:
        return []
    ext = Path(filename).suffix.lower()

    if ext == ".json" or stripped.startswith(("{", "[")):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, list):
                return [item for item in obj if isinstance(item, dict)]
            if isinstance(obj, dict):
                if isinstance(obj.get("records"), list):
                    return [item for item in obj["records"] if isinstance(item, dict)]
                return [obj]
        except json.JSONDecodeError:
            if ext == ".json":
                raise

    if ext == ".csv":
        reader = csv.DictReader(io.StringIO(stripped))
        return [dict(row) for row in reader if any(str(v or "").strip() for v in row.values())]

    # Heuristic: CSV pasted without extension (contains commas in header and no ':' on line 1)
    first_line = stripped.splitlines()[0]
    if "," in first_line and ":" not in first_line:
        reader = csv.DictReader(io.StringIO(stripped))
        return [dict(row) for row in reader if any(str(v or "").strip() for v in row.values())]

    return parse_kv_text(stripped)


# Record crud

def upsert_record(
    norm: dict[str, Any],
    db_path: Path | str = DEFAULT_DB_PATH,
    preserve_outlier: bool = True,
) -> str:
    """Insert or update a normalized record. Returns 'inserted' or 'updated'."""
    now = utc_now_iso()
    data_json = json.dumps(norm["data"], sort_keys=True)
    raw_text = str(norm.get("raw_text") or "")
    with get_db_connection(db_path) as conn:
        existing = conn.execute(
            "SELECT id FROM scouting_records WHERE season_id = ? AND matchnum = ? AND teamnum = ?",
            (norm["season_id"], norm["matchnum"], norm["teamnum"]),
        ).fetchone()
        if existing is None:
            conn.execute(
                """
                INSERT INTO scouting_records
                    (season_id, matchnum, teamnum, color, scoutername, notes, source_file, data_json, raw_text, imported_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    norm["season_id"],
                    norm["matchnum"],
                    norm["teamnum"],
                    norm["color"],
                    norm["scoutername"],
                    norm["notes"],
                    norm["source_file"],
                    data_json,
                    raw_text,
                    now,
                ),
            )
            conn.commit()
            return "inserted"

        if preserve_outlier:
            conn.execute(
                """
                UPDATE scouting_records
                SET color = ?, scoutername = ?, notes = ?, source_file = ?, data_json = ?, raw_text = ?, imported_at = ?
                WHERE id = ?
                """,
                (
                    norm["color"],
                    norm["scoutername"],
                    norm["notes"],
                    norm["source_file"],
                    data_json,
                    raw_text,
                    now,
                    existing["id"],
                ),
            )
        else:
            conn.execute(
                """
                UPDATE scouting_records
                SET color = ?, scoutername = ?, notes = ?, source_file = ?, data_json = ?, raw_text = ?,
                    is_outlier = 0, outlier_reason = '', imported_at = ?
                WHERE id = ?
                """,
                (
                    norm["color"],
                    norm["scoutername"],
                    norm["notes"],
                    norm["source_file"],
                    data_json,
                    raw_text,
                    now,
                    existing["id"],
                ),
            )
        conn.commit()
        return "updated"


def format_record_as_txt(record: dict[str, Any], config: dict[str, Any]) -> str:
    """Render a scouting record in canonical KEY:VALUE .txt export format."""
    lines = [
        f"YOURNAME: {record.get('scoutername', 'Unknown')}",
        f"TEAMNUM: {record.get('teamnum', '')}",
        f"MATCHNUM_TEAMNUM: {record.get('matchnum', '')}_{record.get('teamnum', '')}",
        f"MATCHNUM: {record.get('matchnum', '')}",
        f"COLOR: {str(record.get('color', 'unknown')).capitalize()}",
    ]
    data = record.get("data") or {}
    seen: set[str] = set()
    for fdef in config.get("fields", []):
        k = fdef["key"]
        seen.add(k)
        val = data.get(k, fdef.get("default", ""))
        if isinstance(val, bool):
            val = "true" if val else "false"
        lines.append(f"{k.upper()}: {val}")
    for k, val in sorted(data.items()):
        if k not in seen:
            if isinstance(val, bool):
                val = "true" if val else "false"
            lines.append(f"{k.upper()}: {val}")
    lines.append(f"NOTES: {record.get('notes', '')}")
    return "\n".join(lines) + "\n"


def import_content(
    content: str,
    config: dict[str, Any],
    filename: str = "paste.txt",
    db_path: Path | str = DEFAULT_DB_PATH,
) -> dict[str, Any]:
    raw_items = parse_scouting_payload(content, filename)
    inserted = 0
    updated = 0
    errors: list[str] = []
    if not raw_items:
        return {"inserted": 0, "updated": 0, "errors": [f"{filename}: no records found."]}

    for idx, raw in enumerate(raw_items, start=1):
        try:
            norm = normalize_record(raw, config, source_file=filename)
            if len(raw_items) == 1:
                norm["raw_text"] = content.lstrip("\ufeff").strip() + "\n"
            else:
                norm["raw_text"] = format_record_as_txt(norm, config)
            status = upsert_record(norm, db_path=db_path)
            if status == "inserted":
                inserted += 1
            else:
                updated += 1
        except Exception as exc:
            label = f"{filename} (row {idx})" if len(raw_items) > 1 else filename
            errors.append(f"{label}: {exc}")

    return {"inserted": inserted, "updated": updated, "errors": errors}


def import_uploads_folder(
    config: dict[str, Any],
    folder: Path = UPLOAD_FOLDER,
    db_path: Path | str = DEFAULT_DB_PATH,
) -> dict[str, Any]:
    summary = {"files": 0, "inserted": 0, "updated": 0, "errors": []}
    if not folder.exists():
        return summary
    for path in sorted(folder.iterdir()):
        if not path.is_file() or path.suffix.lower() not in ALLOWED_EXTENSIONS:
            continue
        summary["files"] += 1
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
            res = import_content(content, config, filename=path.name, db_path=db_path)
            summary["inserted"] += res["inserted"]
            summary["updated"] += res["updated"]
            summary["errors"].extend(res["errors"])
        except Exception as exc:
            summary["errors"].append(f"{path.name}: {exc}")
    return summary


def safe_upload_filename(filename: str) -> str:
    # Preserve readable names while stripping any path traversal components
    base = os.path.basename(filename or "")
    cleaned = secure_filename(base)
    if not cleaned:
        cleaned = f"upload_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}.txt"
    return cleaned


def fetch_records(
    season_id: str | None = None,
    db_path: Path | str = DEFAULT_DB_PATH,
    include_raw: bool = False,
) -> list[dict[str, Any]]:
    with get_db_connection(db_path) as conn:
        if season_id:
            rows = conn.execute(
                """
                SELECT * FROM scouting_records
                WHERE season_id = ?
                ORDER BY matchnum ASC, teamnum ASC
                """,
                (season_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM scouting_records ORDER BY matchnum ASC, teamnum ASC"
            ).fetchall()

    results = []
    for row in rows:
        try:
            data = json.loads(row["data_json"])
        except json.JSONDecodeError:
            data = {}
        item = {
            "id": row["id"],
            "season_id": row["season_id"],
            "matchnum": row["matchnum"],
            "teamnum": row["teamnum"],
            "color": row["color"],
            "scoutername": row["scoutername"],
            "notes": row["notes"],
            "source_file": row["source_file"],
            "data": data,
            "is_outlier": bool(row["is_outlier"]),
            "outlier_reason": row["outlier_reason"],
            "imported_at": row["imported_at"],
        }
        if include_raw:
            item["raw_text"] = row["raw_text"] if "raw_text" in row.keys() else ""
        results.append(item)
    return results


def set_record_outlier(
    record_id: int,
    is_outlier: bool,
    reason: str = "",
    db_path: Path | str = DEFAULT_DB_PATH,
) -> bool:
    with get_db_connection(db_path) as conn:
        cur = conn.execute(
            "UPDATE scouting_records SET is_outlier = ?, outlier_reason = ? WHERE id = ?",
            (1 if is_outlier else 0, (reason or "").strip()[:240], record_id),
        )
        conn.commit()
        return cur.rowcount > 0


def delete_record(record_id: int, db_path: Path | str = DEFAULT_DB_PATH) -> bool:
    with get_db_connection(db_path) as conn:
        cur = conn.execute("DELETE FROM scouting_records WHERE id = ?", (record_id,))
        conn.commit()
        return cur.rowcount > 0


def clear_records(season_id: str | None = None, db_path: Path | str = DEFAULT_DB_PATH) -> int:
    with get_db_connection(db_path) as conn:
        if season_id:
            cur = conn.execute("DELETE FROM scouting_records WHERE season_id = ?", (season_id,))
        else:
            cur = conn.execute("DELETE FROM scouting_records")
        conn.commit()
        return cur.rowcount


# Team meta

def fetch_all_team_meta(db_path: Path | str = DEFAULT_DB_PATH) -> dict[int, dict[str, Any]]:
    with get_db_connection(db_path) as conn:
        rows = conn.execute("SELECT * FROM team_meta").fetchall()
    meta: dict[int, dict[str, Any]] = {}
    for row in rows:
        try:
            tags = json.loads(row["tags_json"])
            if not isinstance(tags, list):
                tags = []
        except json.JSONDecodeError:
            tags = []
        meta[row["teamnum"]] = {
            "teamnum": row["teamnum"],
            "nickname": row["nickname"],
            "tier": row["tier"],
            "tags": [str(t).strip() for t in tags if str(t).strip()],
            "pitNotes": row["pit_notes"],
            "updatedAt": row["updated_at"],
        }
    return meta


def upsert_team_meta(
    teamnum: int,
    nickname: str = "",
    tier: str = "",
    tags: list[str] | None = None,
    pit_notes: str = "",
    db_path: Path | str = DEFAULT_DB_PATH,
) -> dict[str, Any]:
    clean_tier = (tier or "").strip().upper()
    if clean_tier not in VALID_TIERS:
        clean_tier = ""
    clean_tags = []
    seen = set()
    for tag in (tags or []):
        t = str(tag).strip()[:32]
        if t and t.lower() not in seen:
            clean_tags.append(t)
            seen.add(t.lower())

    now = utc_now_iso()
    with get_db_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO team_meta (teamnum, nickname, tier, tags_json, pit_notes, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(teamnum) DO UPDATE SET
                nickname = excluded.nickname,
                tier = excluded.tier,
                tags_json = excluded.tags_json,
                pit_notes = excluded.pit_notes,
                updated_at = excluded.updated_at
            """,
            (
                int(teamnum),
                (nickname or "").strip()[:80],
                clean_tier,
                json.dumps(clean_tags),
                (pit_notes or "").strip()[:2000],
                now,
            ),
        )
        conn.commit()
    return {
        "teamnum": int(teamnum),
        "nickname": (nickname or "").strip()[:80],
        "tier": clean_tier,
        "tags": clean_tags,
        "pitNotes": (pit_notes or "").strip()[:2000],
        "updatedAt": now,
    }


# Pick lists

def ensure_default_pick_lists(db_path: Path | str = DEFAULT_DB_PATH) -> None:
    with get_db_connection(db_path) as conn:
        count = conn.execute("SELECT COUNT(*) FROM pick_lists").fetchone()[0]
        if count == 0:
            now = utc_now_iso()
            defaults = [
                ("1st Pick List", "Primary alliance partners", 0),
                ("2nd Pick List", "Secondary / role partners", 1),
            ]
            for name, desc, order in defaults:
                conn.execute(
                    """
                    INSERT INTO pick_lists (name, description, sort_order, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (name, desc, order, now, now),
                )
            conn.commit()


def fetch_pick_lists(db_path: Path | str = DEFAULT_DB_PATH) -> list[dict[str, Any]]:
    ensure_default_pick_lists(db_path)
    with get_db_connection(db_path) as conn:
        lists = conn.execute(
            "SELECT * FROM pick_lists ORDER BY sort_order ASC, id ASC"
        ).fetchall()
        items = conn.execute(
            "SELECT * FROM pick_list_items ORDER BY list_id ASC, rank_index ASC, id ASC"
        ).fetchall()

    grouped: dict[int, list[dict[str, Any]]] = {}
    for item in items:
        grouped.setdefault(item["list_id"], []).append({
            "teamnum": item["teamnum"],
            "rank": item["rank_index"],
            "picked": bool(item["picked"]),
            "note": item["note"],
        })

    return [
        {
            "id": row["id"],
            "name": row["name"],
            "description": row["description"],
            "sortOrder": row["sort_order"],
            "updatedAt": row["updated_at"],
            "items": grouped.get(row["id"], []),
        }
        for row in lists
    ]


def create_pick_list(
    name: str,
    description: str = "",
    db_path: Path | str = DEFAULT_DB_PATH,
) -> dict[str, Any]:
    clean_name = (name or "New Pick List").strip()[:80] or "New Pick List"
    now = utc_now_iso()
    with get_db_connection(db_path) as conn:
        max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM pick_lists").fetchone()[0]
        cur = conn.execute(
            """
            INSERT INTO pick_lists (name, description, sort_order, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (clean_name, (description or "").strip()[:240], max_order + 1, now, now),
        )
        list_id = cur.lastrowid
        conn.commit()
    return {
        "id": list_id,
        "name": clean_name,
        "description": (description or "").strip()[:240],
        "sortOrder": max_order + 1,
        "updatedAt": now,
        "items": [],
    }


def update_pick_list(
    list_id: int,
    name: str | None = None,
    description: str | None = None,
    items: list[dict[str, Any]] | None = None,
    db_path: Path | str = DEFAULT_DB_PATH,
) -> dict[str, Any] | None:
    now = utc_now_iso()
    with get_db_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM pick_lists WHERE id = ?", (list_id,)).fetchone()
        if row is None:
            return None
        new_name = row["name"] if name is None else ((name or "").strip()[:80] or row["name"])
        new_desc = row["description"] if description is None else (description or "").strip()[:240]
        conn.execute(
            "UPDATE pick_lists SET name = ?, description = ?, updated_at = ? WHERE id = ?",
            (new_name, new_desc, now, list_id),
        )
        if items is not None:
            conn.execute("DELETE FROM pick_list_items WHERE list_id = ?", (list_id,))
            seen_teams: set[int] = set()
            rank = 0
            for entry in items:
                try:
                    teamnum = int(entry.get("teamnum"))
                except (TypeError, ValueError, AttributeError):
                    continue
                if teamnum <= 0 or teamnum in seen_teams:
                    continue
                seen_teams.add(teamnum)
                conn.execute(
                    """
                    INSERT INTO pick_list_items (list_id, teamnum, rank_index, picked, note)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (
                        list_id,
                        teamnum,
                        rank,
                        1 if entry.get("picked") else 0,
                        str(entry.get("note") or "").strip()[:240],
                    ),
                )
                rank += 1
        conn.commit()
    all_lists = fetch_pick_lists(db_path)
    return next((pl for pl in all_lists if pl["id"] == list_id), None)


def delete_pick_list(list_id: int, db_path: Path | str = DEFAULT_DB_PATH) -> bool:
    with get_db_connection(db_path) as conn:
        cur = conn.execute("DELETE FROM pick_lists WHERE id = ?", (list_id,))
        conn.commit()
        return cur.rowcount > 0


# Settings & raw record lookup

def get_setting(key: str, default: str = "", db_path: Path | str = DEFAULT_DB_PATH) -> str:
    with get_db_connection(db_path) as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default


def set_setting(key: str, value: str, db_path: Path | str = DEFAULT_DB_PATH) -> None:
    with get_db_connection(db_path) as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(value)),
        )
        conn.commit()


def fetch_record_by_id(record_id: int, db_path: Path | str = DEFAULT_DB_PATH) -> dict[str, Any] | None:
    with get_db_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM scouting_records WHERE id = ?", (record_id,)).fetchone()
    if row is None:
        return None
    try:
        data = json.loads(row["data_json"])
    except json.JSONDecodeError:
        data = {}
    return {
        "id": row["id"],
        "season_id": row["season_id"],
        "matchnum": row["matchnum"],
        "teamnum": row["teamnum"],
        "color": row["color"],
        "scoutername": row["scoutername"],
        "notes": row["notes"],
        "source_file": row["source_file"],
        "data": data,
        "raw_text": row["raw_text"] if "raw_text" in row.keys() else "",
        "is_outlier": bool(row["is_outlier"]),
        "outlier_reason": row["outlier_reason"],
        "imported_at": row["imported_at"],
    }


# Official event cache

def save_event_bundle(bundle: dict[str, Any], db_path: Path | str = DEFAULT_DB_PATH) -> dict[str, Any]:
    """Save synced official event metadata, teams, and matches into SQLite while preserving cached video keys."""
    ev = bundle["event"]
    event_key = ev["event_key"]
    now = utc_now_iso()

    with get_db_connection(db_path) as conn:
        # Preserve already-cached video keys and breakdowns across re-syncs
        existing_vids: dict[str, tuple[str, str, int | None, int | None, int | None, int | None, int | None, int | None]] = {}
        for r in conn.execute(
            """
            SELECT match_key, video_key, breakdown_json,
                   red_auto, blue_auto, red_teleop, blue_teleop, red_endgame, blue_endgame
            FROM official_matches WHERE event_key = ?
            """,
            (event_key,),
        ).fetchall():
            existing_vids[r["match_key"]] = (
                r["video_key"] or "",
                r["breakdown_json"] or "{}",
                r["red_auto"],
                r["blue_auto"],
                r["red_teleop"],
                r["blue_teleop"],
                r["red_endgame"],
                r["blue_endgame"],
            )

        conn.execute(
            """
            INSERT INTO event_info (event_key, name, year, location, start_date, end_date, sources_json, synced_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(event_key) DO UPDATE SET
                name = excluded.name,
                year = excluded.year,
                location = excluded.location,
                start_date = excluded.start_date,
                end_date = excluded.end_date,
                sources_json = excluded.sources_json,
                synced_at = excluded.synced_at
            """,
            (
                event_key,
                ev.get("name") or event_key,
                int(ev.get("year") or 2026),
                ev.get("location") or "",
                ev.get("start_date") or "",
                ev.get("end_date") or "",
                json.dumps(bundle.get("sources") or []),
                now,
            ),
        )

        conn.execute("DELETE FROM official_teams WHERE event_key = ?", (event_key,))
        for tnum, t in (bundle.get("teams") or {}).items():
            conn.execute(
                """
                INSERT INTO official_teams (
                    event_key, teamnum, nickname, city, state_prov, country,
                    official_rank, ranking_score, wins, losses, ties, matches_played,
                    opr, auto_opr, teleop_opr, endgame_opr,
                    epa_total, epa_auto, epa_teleop, epa_endgame, extra_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event_key,
                    int(tnum),
                    t.get("nickname") or "",
                    t.get("city") or "",
                    t.get("state_prov") or "",
                    t.get("country") or "",
                    t.get("official_rank"),
                    t.get("ranking_score"),
                    int(t.get("wins") or 0),
                    int(t.get("losses") or 0),
                    int(t.get("ties") or 0),
                    int(t.get("matches_played") or 0),
                    t.get("opr"),
                    t.get("auto_opr"),
                    t.get("teleop_opr"),
                    t.get("endgame_opr"),
                    t.get("epa_total"),
                    t.get("epa_auto"),
                    t.get("epa_teleop"),
                    t.get("epa_endgame"),
                    json.dumps(t.get("extra") or {}),
                ),
            )

        conn.execute("DELETE FROM official_matches WHERE event_key = ?", (event_key,))
        for m in (bundle.get("matches") or []):
            prev = existing_vids.get(m["match_key"])
            vid_key = m.get("video_key") or (prev[0] if prev else "")
            bd_json = json.dumps(m.get("breakdown") or {})
            if bd_json == "{}" and prev and prev[1] != "{}":
                bd_json = prev[1]

            def _pick(new_v, idx_prev):
                return new_v if new_v is not None else (prev[idx_prev] if prev else None)

            conn.execute(
                """
                INSERT INTO official_matches (
                    match_key, event_key, comp_level, set_number, match_number, label, sort_order,
                    red_teams_json, blue_teams_json, red_score, blue_score,
                    red_auto, blue_auto, red_teleop, blue_teleop, red_endgame, blue_endgame,
                    winner, status, has_video, video_key,
                    pred_red_score, pred_blue_score, pred_red_win_prob, pred_source,
                    predicted_time, breakdown_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    m["match_key"],
                    event_key,
                    m["comp_level"],
                    int(m.get("set_number") or 1),
                    int(m.get("match_number") or 0),
                    m.get("label") or m["match_key"],
                    int(m.get("sort_order") or 0),
                    json.dumps(m.get("red_teams") or []),
                    json.dumps(m.get("blue_teams") or []),
                    m.get("red_score"),
                    m.get("blue_score"),
                    _pick(m.get("red_auto"), 2),
                    _pick(m.get("blue_auto"), 3),
                    _pick(m.get("red_teleop"), 4),
                    _pick(m.get("blue_teleop"), 5),
                    _pick(m.get("red_endgame"), 6),
                    _pick(m.get("blue_endgame"), 7),
                    m.get("winner") or "",
                    m.get("status") or "upcoming",
                    1 if (m.get("has_video") or vid_key) else 0,
                    vid_key,
                    m.get("pred_red_score"),
                    m.get("pred_blue_score"),
                    m.get("pred_red_win_prob"),
                    m.get("pred_source") or "",
                    m.get("predicted_time"),
                    bd_json,
                ),
            )

        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('active_event_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (event_key,),
        )
        conn.commit()

    return fetch_event_summary(event_key, db_path=db_path) or {}


def update_match_video_and_breakdown(
    match_key: str,
    detail: dict[str, Any],
    db_path: Path | str = DEFAULT_DB_PATH,
) -> None:
    with get_db_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM official_matches WHERE match_key = ?", (match_key,)).fetchone()
        if row is None:
            return
        vid = detail.get("video_key") or row["video_key"] or ""
        bd = detail.get("breakdown") or {}
        bd_json = json.dumps(bd) if bd else row["breakdown_json"]
        conn.execute(
            """
            UPDATE official_matches
            SET video_key = ?, has_video = ?,
                red_auto = COALESCE(?, red_auto),
                blue_auto = COALESCE(?, blue_auto),
                red_teleop = COALESCE(?, red_teleop),
                blue_teleop = COALESCE(?, blue_teleop),
                red_endgame = COALESCE(?, red_endgame),
                blue_endgame = COALESCE(?, blue_endgame),
                breakdown_json = ?
            WHERE match_key = ?
            """,
            (
                vid,
                1 if (vid or row["has_video"]) else 0,
                detail.get("red_auto"),
                detail.get("blue_auto"),
                detail.get("red_teleop"),
                detail.get("blue_teleop"),
                detail.get("red_endgame"),
                detail.get("blue_endgame"),
                bd_json,
                match_key,
            ),
        )
        conn.commit()


def fetch_event_summary(event_key: str | None = None, db_path: Path | str = DEFAULT_DB_PATH) -> dict[str, Any] | None:
    key = event_key or get_setting("active_event_key", "", db_path=db_path)
    if not key:
        return None
    with get_db_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM event_info WHERE event_key = ?", (key,)).fetchone()
        if row is None:
            return None
        team_count = conn.execute("SELECT COUNT(*) FROM official_teams WHERE event_key = ?", (key,)).fetchone()[0]
        match_count = conn.execute("SELECT COUNT(*) FROM official_matches WHERE event_key = ?", (key,)).fetchone()[0]
        video_count = conn.execute(
            "SELECT COUNT(*) FROM official_matches WHERE event_key = ? AND (has_video = 1 OR video_key != '')",
            (key,),
        ).fetchone()[0]
        cached_videos = conn.execute(
            "SELECT COUNT(*) FROM official_matches WHERE event_key = ? AND video_key != ''",
            (key,),
        ).fetchone()[0]
        upcoming_count = conn.execute(
            "SELECT COUNT(*) FROM official_matches WHERE event_key = ? AND status = 'upcoming'",
            (key,),
        ).fetchone()[0]
    try:
        sources = json.loads(row["sources_json"])
    except json.JSONDecodeError:
        sources = []
    return {
        "eventKey": row["event_key"],
        "name": row["name"],
        "year": row["year"],
        "location": row["location"],
        "startDate": row["start_date"],
        "endDate": row["end_date"],
        "sources": sources,
        "syncedAt": row["synced_at"],
        "teamCount": team_count,
        "matchCount": match_count,
        "videoCount": video_count,
        "cachedVideos": cached_videos,
        "upcomingCount": upcoming_count,
    }


def fetch_official_teams(event_key: str | None = None, db_path: Path | str = DEFAULT_DB_PATH) -> dict[int, dict[str, Any]]:
    key = event_key or get_setting("active_event_key", "", db_path=db_path)
    if not key:
        return {}
    with get_db_connection(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM official_teams WHERE event_key = ? ORDER BY COALESCE(official_rank, 9999), teamnum",
            (key,),
        ).fetchall()
    out: dict[int, dict[str, Any]] = {}
    for r in rows:
        out[r["teamnum"]] = {
            "teamnum": r["teamnum"],
            "nickname": r["nickname"],
            "city": r["city"],
            "stateProv": r["state_prov"],
            "officialRank": r["official_rank"],
            "rankingScore": r["ranking_score"],
            "wins": r["wins"],
            "losses": r["losses"],
            "ties": r["ties"],
            "record": f"{r['wins']}-{r['losses']}-{r['ties']}" if (r["wins"] or r["losses"] or r["ties"]) else "",
            "matchesPlayed": r["matches_played"],
            "opr": r["opr"],
            "autoOpr": r["auto_opr"],
            "teleopOpr": r["teleop_opr"],
            "endgameOpr": r["endgame_opr"],
            "epaTotal": r["epa_total"],
            "epaAuto": r["epa_auto"],
            "epaTeleop": r["epa_teleop"],
            "epaEndgame": r["epa_endgame"],
        }
    return out


def fetch_official_matches(event_key: str | None = None, db_path: Path | str = DEFAULT_DB_PATH) -> list[dict[str, Any]]:
    key = event_key or get_setting("active_event_key", "", db_path=db_path)
    if not key:
        return []
    with get_db_connection(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM official_matches WHERE event_key = ? ORDER BY sort_order ASC",
            (key,),
        ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        try:
            red_teams = json.loads(r["red_teams_json"])
            blue_teams = json.loads(r["blue_teams_json"])
            breakdown = json.loads(r["breakdown_json"])
        except json.JSONDecodeError:
            red_teams, blue_teams, breakdown = [], [], {}
        out.append({
            "match_key": r["match_key"],
            "event_key": r["event_key"],
            "comp_level": r["comp_level"],
            "set_number": r["set_number"],
            "match_number": r["match_number"],
            "label": r["label"],
            "sort_order": r["sort_order"],
            "red_teams": red_teams,
            "blue_teams": blue_teams,
            "red_score": r["red_score"],
            "blue_score": r["blue_score"],
            "red_auto": r["red_auto"],
            "blue_auto": r["blue_auto"],
            "red_teleop": r["red_teleop"],
            "blue_teleop": r["blue_teleop"],
            "red_endgame": r["red_endgame"],
            "blue_endgame": r["blue_endgame"],
            "winner": r["winner"],
            "status": r["status"],
            "has_video": bool(r["has_video"]),
            "video_key": r["video_key"] or "",
            "pred_red_score": r["pred_red_score"],
            "pred_blue_score": r["pred_blue_score"],
            "pred_red_win_prob": r["pred_red_win_prob"],
            "pred_source": r["pred_source"] or "",
            "predicted_time": r["predicted_time"],
            "breakdown": breakdown,
        })
    return out


def fetch_official_match_by_key(match_key: str, db_path: Path | str = DEFAULT_DB_PATH) -> dict[str, Any] | None:
    with get_db_connection(db_path) as conn:
        r = conn.execute("SELECT * FROM official_matches WHERE match_key = ?", (match_key,)).fetchone()
    if r is None:
        return None
    matches = fetch_official_matches(event_key=r["event_key"], db_path=db_path)
    return next((m for m in matches if m["match_key"] == match_key), None)


def clear_active_event(db_path: Path | str = DEFAULT_DB_PATH) -> None:
    key = get_setting("active_event_key", "", db_path=db_path)
    with get_db_connection(db_path) as conn:
        if key:
            conn.execute("DELETE FROM official_matches WHERE event_key = ?", (key,))
            conn.execute("DELETE FROM official_teams WHERE event_key = ?", (key,))
            conn.execute("DELETE FROM event_info WHERE event_key = ?", (key,))
        conn.execute("DELETE FROM app_settings WHERE key = 'active_event_key'")
        conn.commit()

