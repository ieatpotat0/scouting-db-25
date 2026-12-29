"""FRC scouting dashboard server with TBA/Statbotics sync and in-app match video."""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import secrets
import urllib.parse
from pathlib import Path
from typing import Any

from flask import Flask, Response, jsonify, redirect, render_template, request, send_file

import analytics
import database as db
import frc_api

app = Flask(__name__)
app.json.sort_keys = False
app.secret_key = os.environ.get("SECRET_KEY") or secrets.token_hex(16)
app.config["MAX_CONTENT_LENGTH"] = 25 * 1024 * 1024  # 25 MB upload limit
app.config["DB_PATH"] = db.DEFAULT_DB_PATH
app.config["CONFIG_PATH"] = db.CONFIG_PATH
app.config["UPLOAD_FOLDER"] = db.UPLOAD_FOLDER


def _current_db_path() -> Path:
    return Path(app.config["DB_PATH"])


def _current_config_path() -> Path:
    return Path(app.config["CONFIG_PATH"])


def _current_upload_folder() -> Path:
    return Path(app.config["UPLOAD_FOLDER"])


def _load_active_config() -> dict[str, Any]:
    return db.load_game_config(_current_config_path())


def _parse_bool_arg(name: str, default: bool = False) -> bool:
    raw = request.args.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _active_tba_key(db_path: Path | None = None) -> str:
    path = db_path or _current_db_path()
    saved = db.get_setting("tba_api_key", "", db_path=path).strip()
    return saved or os.environ.get("TBA_API_KEY", "").strip()


def _get_my_team(db_path: Path) -> int | None:
    """Return configured team highlight number or None if unset."""
    raw = db.get_setting("my_team_number", "", db_path=db_path).strip()
    if raw.isdigit():
        val = int(raw)
        if val > 0:
            return val
    return None


def _enriched_official_teams(db_path: Path) -> dict[int, dict[str, Any]]:
    """Fetch official event teams and attach DPR and CCWM from cached matches."""
    official_teams = db.fetch_official_teams(db_path=db_path)
    if not official_teams:
        return {}
    matches = db.fetch_official_matches(db_path=db_path)
    ratings = frc_api.compute_power_ratings_from_matches(matches)
    for tnum, team in official_teams.items():
        pr = ratings.get(tnum)
        if pr:
            if team.get("opr") is None:
                team["opr"] = pr["opr"]
            team["dpr"] = pr["dpr"]
            team["ccwm"] = round(float(team["opr"]) - pr["dpr"], 2) if team.get("opr") is not None else pr["ccwm"]
        else:
            team.setdefault("dpr", None)
            team.setdefault("ccwm", None)
    return official_teams


def _merge_official_into_overview(
    overview: dict[str, Any],
    official_teams: dict[int, dict[str, Any]],
) -> None:
    """Attach official rank, record, OPR, DPR, CCWM, EPA, and nickname to team summaries."""
    for team in overview.get("teams", []):
        off = official_teams.get(team["teamnum"])
        team["official"] = off
        if off and not team.get("nickname") and off.get("nickname"):
            team["nickname"] = off["nickname"]


def _qual_match_lookup(db_path: Path) -> dict[str, dict[str, Any]]:
    """Map qual match number to compact official match metadata."""
    lookup: dict[str, dict[str, Any]] = {}
    for m in db.fetch_official_matches(db_path=db_path):
        if m["comp_level"] == "qm":
            lookup[str(m["match_number"])] = {
                "matchKey": m["match_key"],
                "label": m["label"],
                "redTeams": m["red_teams"],
                "blueTeams": m["blue_teams"],
                "redScore": m["red_score"],
                "blueScore": m["blue_score"],
                "winner": m["winner"],
                "hasVideo": bool(m["has_video"] or m["video_key"]),
                "videoKey": m["video_key"],
            }
    return lookup


def _resolve_record_raw_text(record: dict[str, Any], cfg: dict[str, Any]) -> tuple[str, str]:
    """Return raw and canonical text for a scouting record."""
    canonical = db.format_record_as_txt(record, cfg)
    raw = (record.get("raw_text") or "").strip()
    if not raw and record.get("source_file"):
        candidate = _current_upload_folder() / record["source_file"]
        if candidate.is_file():
            try:
                raw = candidate.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff").strip()
            except Exception:
                raw = ""
    if raw:
        raw = raw + "\n"
    else:
        raw = canonical
    return raw, canonical


def bootstrap_storage() -> None:
    """Initialize SQLite schema and auto-seed Reefscape uploads if empty."""
    db_path = _current_db_path()
    db.init_db(db_path)
    db.ensure_default_pick_lists(db_path)
    cfg = _load_active_config()
    existing = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    if not existing and _current_upload_folder().exists():
        if cfg["seasonId"].startswith("reefscape"):
            db.import_uploads_folder(cfg, folder=_current_upload_folder(), db_path=db_path)


# Page route

@app.route("/")
def index():
    return render_template("index.html")


# Bootstrap and overview APIs

@app.route("/api/bootstrap")
def api_bootstrap():
    exclude_outliers = _parse_bool_arg("exclude_outliers", False)
    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    all_records_count = len(db.fetch_records(season_id=None, db_path=db_path))
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    official_teams = _enriched_official_teams(db_path)
    _merge_official_into_overview(overview, official_teams)
    data_health = analytics.compute_data_health(records, cfg)
    pick_lists = db.fetch_pick_lists(db_path)
    event_summary = db.fetch_event_summary(db_path=db_path)

    return jsonify({
        "config": cfg,
        "templates": db.list_config_templates(),
        "overview": overview,
        "dataHealth": data_health,
        "pickLists": pick_lists,
        "teamMeta": {str(k): v for k, v in team_meta.items()},
        "allRecordsCount": all_records_count,
        "event": event_summary,
        "officialTeams": {str(k): v for k, v in official_teams.items()},
        "qualMatchMap": _qual_match_lookup(db_path),
        "myTeam": _get_my_team(db_path),
        "hasTbaKey": bool(_active_tba_key(db_path)),
    })


@app.route("/api/overview")
def api_overview():
    exclude_outliers = _parse_bool_arg("exclude_outliers", False)
    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    official_teams = _enriched_official_teams(db_path)
    _merge_official_into_overview(overview, official_teams)
    data_health = analytics.compute_data_health(records, cfg)
    return jsonify({
        "overview": overview,
        "teamMeta": {str(k): v for k, v in team_meta.items()},
        "dataHealth": data_health,
        "pickLists": db.fetch_pick_lists(db_path),
        "event": db.fetch_event_summary(db_path=db_path),
        "officialTeams": {str(k): v for k, v in official_teams.items()},
        "qualMatchMap": _qual_match_lookup(db_path),
        "myTeam": _get_my_team(db_path),
    })


# Config

@app.route("/api/config", methods=["GET"])
def api_get_config():
    return jsonify({
        "config": _load_active_config(),
        "templates": db.list_config_templates(),
    })


@app.route("/api/config", methods=["PUT"])
def api_update_config():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be valid JSON."}), 400
    try:
        saved = db.save_game_config(payload, _current_config_path())
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"config": saved, "message": "Season configuration saved."})


@app.route("/api/config/apply_template", methods=["POST"])
def api_apply_template():
    body = request.get_json(silent=True) or {}
    template_id = str(body.get("templateId") or "").strip()
    if not template_id or "/" in template_id or "\\" in template_id or ".." in template_id:
        return jsonify({"error": "Invalid template identifier."}), 400
    target = db.CONFIGS_DIR / f"{template_id}.json"
    if not target.exists():
        return jsonify({"error": f"Template '{template_id}' not found."}), 404
    try:
        cfg = json.loads(target.read_text(encoding="utf-8"))
        saved = db.save_game_config(cfg, _current_config_path())
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"config": saved, "message": f"Switched active season config to {saved['seasonName']}."})


# Teams & matchup

@app.route("/api/teams/<int:teamnum>")
def api_team_detail(teamnum: int):
    exclude_outliers = _parse_bool_arg("exclude_outliers", False)
    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    team = next((t for t in overview["teams"] if t["teamnum"] == teamnum), None)
    if team is None:
        return jsonify({"error": f"No scouting records found for Team {teamnum}."}), 404
    return jsonify({
        "team": team,
        "eventAverages": overview["eventAverages"],
        "catalog": overview["catalog"],
    })


@app.route("/api/teams/<int:teamnum>/meta", methods=["PUT"])
def api_update_team_meta(teamnum: int):
    body = request.get_json(silent=True) or {}
    tags = body.get("tags", [])
    if isinstance(tags, str):
        tags = [t.strip() for t in tags.split(",") if t.strip()]
    saved = db.upsert_team_meta(
        teamnum=teamnum,
        nickname=body.get("nickname", ""),
        tier=body.get("tier", ""),
        tags=tags,
        pit_notes=body.get("pitNotes", ""),
        db_path=_current_db_path(),
    )
    return jsonify({"meta": saved})


@app.route("/api/matchup", methods=["POST"])
def api_matchup():
    body = request.get_json(silent=True) or {}
    exclude_outliers = bool(body.get("excludeOutliers", False))
    try:
        red = [int(t) for t in body.get("red", []) if str(t).strip()]
        blue = [int(t) for t in body.get("blue", []) if str(t).strip()]
    except (TypeError, ValueError):
        return jsonify({"error": "Team numbers must be integers."}), 400

    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    result = analytics.compute_matchup(red[:3], blue[:3], overview, cfg)
    return jsonify(result)


@app.route("/api/strategy/matchup", methods=["POST"])
def api_strategy_matchup():
    body = request.get_json(silent=True) or {}
    exclude_outliers = bool(body.get("excludeOutliers", False))
    db_path = _current_db_path()
    match_key = str(body.get("matchKey") or "").strip()
    match_meta = None

    if match_key:
        m = db.fetch_official_match_by_key(match_key, db_path=db_path)
        if m:
            red = [int(t) for t in m["red_teams"][:3]]
            blue = [int(t) for t in m["blue_teams"][:3]]
            match_meta = {
                "matchKey": m["match_key"],
                "label": m["label"],
                "redScore": m["red_score"],
                "blueScore": m["blue_score"],
                "winner": m["winner"],
                "status": m["status"],
                "hasVideo": bool(m["has_video"] or m["video_key"]),
            }
        else:
            return jsonify({"error": f"Match '{match_key}' not found."}), 404
    else:
        try:
            red = [int(t) for t in body.get("red", []) if str(t).strip()][:3]
            blue = [int(t) for t in body.get("blue", []) if str(t).strip()][:3]
        except (TypeError, ValueError):
            return jsonify({"error": "Team numbers must be integers."}), 400

    my_team_raw = body.get("myTeam")
    if my_team_raw is not None and str(my_team_raw).isdigit():
        my_team = int(my_team_raw)
    else:
        my_team = _get_my_team(db_path)

    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    official_teams = _enriched_official_teams(db_path)
    _merge_official_into_overview(overview, official_teams)

    result = analytics.compute_strategy_matchup(
        red, blue, overview, cfg, official_teams=official_teams, my_team=my_team
    )
    result["matchMeta"] = match_meta
    return jsonify(result)


@app.route("/api/strategy/synergy")
def api_strategy_synergy():
    db_path = _current_db_path()
    exclude_outliers = _parse_bool_arg("exclude_outliers", False)
    mode = (request.args.get("mode") or "first").strip().lower()
    if mode not in ("first", "second"):
        mode = "first"

    team_arg = request.args.get("team", "").strip()
    if team_arg.isdigit():
        my_team = int(team_arg)
    else:
        my_team = _get_my_team(db_path)

    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    official_teams = _enriched_official_teams(db_path)
    _merge_official_into_overview(overview, official_teams)
    pick_lists = db.fetch_pick_lists(db_path)

    result = analytics.compute_partner_synergy(
        my_team=my_team,
        overview=overview,
        config=cfg,
        official_teams=official_teams,
        pick_lists=pick_lists,
        mode=mode,
    )
    return jsonify(result)


@app.route("/api/settings/my_team", methods=["POST"])
def api_set_my_team():
    body = request.get_json(silent=True) or {}
    raw = body.get("myTeam")
    if raw is None or str(raw).strip() == "":
        db.set_setting("my_team_number", "", db_path=_current_db_path())
        return jsonify({"myTeam": None, "message": "Cleared highlighted team."})
    try:
        mt = int(str(raw).strip())
        if mt <= 0 or mt > 99999:
            raise ValueError
    except (TypeError, ValueError):
        return jsonify({"error": "Enter a valid FRC team number (1–99999)."}), 400
    db.set_setting("my_team_number", str(mt), db_path=_current_db_path())
    return jsonify({"myTeam": mt, "message": f"Highlighted team set to {mt}."})


# Records & uploads

@app.route("/api/records")
def api_records():
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path())
    scored = [analytics.score_record(r, cfg) for r in records]
    return jsonify({
        "records": scored,
        "seasonId": cfg["seasonId"],
    })


@app.route("/api/records/<int:record_id>/raw")
def api_record_raw(record_id: int):
    cfg = _load_active_config()
    record = db.fetch_record_by_id(record_id, db_path=_current_db_path())
    if record is None:
        return jsonify({"error": "Record not found."}), 404
    raw_text, canonical_text = _resolve_record_raw_text(record, cfg)
    return jsonify({
        "id": record["id"],
        "filename": record["source_file"] or f"{record['matchnum']}_{record['teamnum']}.txt",
        "matchnum": record["matchnum"],
        "teamnum": record["teamnum"],
        "color": record["color"],
        "scoutername": record["scoutername"],
        "rawText": raw_text,
        "canonicalText": canonical_text,
    })


@app.route("/api/records/<int:record_id>/outlier", methods=["POST"])
def api_toggle_outlier(record_id: int):
    body = request.get_json(silent=True) or {}
    is_outlier = bool(body.get("isOutlier", True))
    reason = str(body.get("reason") or "")
    ok = db.set_record_outlier(record_id, is_outlier, reason, db_path=_current_db_path())
    if not ok:
        return jsonify({"error": "Record not found."}), 404
    return jsonify({"id": record_id, "isOutlier": is_outlier, "reason": reason})


@app.route("/api/records/<int:record_id>", methods=["DELETE"])
def api_delete_record(record_id: int):
    ok = db.delete_record(record_id, db_path=_current_db_path())
    if not ok:
        return jsonify({"error": "Record not found."}), 404
    return jsonify({"deleted": record_id})


@app.route("/api/upload", methods=["POST"])
@app.route("/upload-scouting", methods=["POST"])
def api_upload():
    cfg = _load_active_config()
    db_path = _current_db_path()
    upload_folder = _current_upload_folder()
    upload_folder.mkdir(parents=True, exist_ok=True)

    raw_text = request.form.get("raw_text", "").strip()
    if request.is_json:
        body = request.get_json(silent=True) or {}
        raw_text = str(body.get("rawText") or "").strip()

    total_inserted = 0
    total_updated = 0
    all_errors: list[str] = []
    file_results: list[dict[str, Any]] = []

    if raw_text:
        res = db.import_content(raw_text, cfg, filename="pasted_input.txt", db_path=db_path)
        total_inserted += res["inserted"]
        total_updated += res["updated"]
        all_errors.extend(res["errors"])
        file_results.append({
            "filename": "Pasted text",
            "inserted": res["inserted"],
            "updated": res["updated"],
            "errors": res["errors"],
        })

    files = request.files.getlist("files")
    for f in files:
        if not f or not f.filename:
            continue
        ext = Path(f.filename).suffix.lower()
        if ext not in db.ALLOWED_EXTENSIONS:
            msg = f"{f.filename}: unsupported extension (use .txt, .csv, or .json)."
            all_errors.append(msg)
            file_results.append({"filename": f.filename, "inserted": 0, "updated": 0, "errors": [msg]})
            continue

        safe_name = db.safe_upload_filename(f.filename)
        content_bytes = f.read()
        try:
            content = content_bytes.decode("utf-8", errors="replace")
        except Exception as exc:
            all_errors.append(f"{f.filename}: {exc}")
            continue

        # Save a copy on disk for durability
        save_path = upload_folder / safe_name
        save_path.write_text(content, encoding="utf-8")

        res = db.import_content(content, cfg, filename=safe_name, db_path=db_path)
        total_inserted += res["inserted"]
        total_updated += res["updated"]
        all_errors.extend(res["errors"])
        file_results.append({
            "filename": f.filename,
            "inserted": res["inserted"],
            "updated": res["updated"],
            "errors": res["errors"],
        })

    if not raw_text and not files:
        return jsonify({"error": "No files or pasted data provided."}), 400

    status_code = 200 if (total_inserted + total_updated > 0 or not all_errors) else 400
    return jsonify({
        "inserted": total_inserted,
        "updated": total_updated,
        "errors": all_errors,
        "files": file_results,
        "message": f"Imported {total_inserted} new and updated {total_updated} scouting record(s).",
    }), status_code


@app.route("/api/reload_uploads", methods=["POST"])
def api_reload_uploads():
    cfg = _load_active_config()
    summary = db.import_uploads_folder(cfg, folder=_current_upload_folder(), db_path=_current_db_path())
    return jsonify({
        **summary,
        "message": f"Scanned {summary['files']} file(s): {summary['inserted']} inserted, {summary['updated']} updated.",
    })


@app.route("/api/admin/clear_records", methods=["POST"])
def api_clear_records():
    body = request.get_json(silent=True) or {}
    if body.get("confirm") != "CLEAR":
        return jsonify({"error": "Confirmation token 'CLEAR' is required."}), 400
    cfg = _load_active_config()
    scope = body.get("scope", "season")
    deleted = db.clear_records(
        season_id=cfg["seasonId"] if scope == "season" else None,
        db_path=_current_db_path(),
    )
    return jsonify({"deleted": deleted, "message": f"Removed {deleted} record(s)."})


# Pick lists

@app.route("/api/pick_lists", methods=["GET"])
def api_get_pick_lists():
    return jsonify({"pickLists": db.fetch_pick_lists(_current_db_path())})


@app.route("/api/pick_lists", methods=["POST"])
def api_create_pick_list():
    body = request.get_json(silent=True) or {}
    created = db.create_pick_list(
        name=body.get("name", "New Pick List"),
        description=body.get("description", ""),
        db_path=_current_db_path(),
    )
    return jsonify({"pickList": created}), 201


@app.route("/api/pick_lists/<int:list_id>", methods=["PUT"])
def api_update_pick_list(list_id: int):
    body = request.get_json(silent=True) or {}
    updated = db.update_pick_list(
        list_id=list_id,
        name=body.get("name"),
        description=body.get("description"),
        items=body.get("items"),
        db_path=_current_db_path(),
    )
    if updated is None:
        return jsonify({"error": "Pick list not found."}), 404
    return jsonify({"pickList": updated})


@app.route("/api/pick_lists/<int:list_id>", methods=["DELETE"])
def api_delete_pick_list(list_id: int):
    ok = db.delete_pick_list(list_id, db_path=_current_db_path())
    if not ok:
        return jsonify({"error": "Pick list not found."}), 404
    return jsonify({"deleted": list_id})


@app.route("/api/pick_lists/<int:list_id>/seed", methods=["POST"])
def api_seed_pick_list(list_id: int):
    body = request.get_json(silent=True) or {}
    metric_key = str(body.get("metric") or "")
    exclude_outliers = bool(body.get("excludeOutliers", False))
    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    key = metric_key or cfg.get("primaryMetric", "total_points")

    def sort_val(t: dict[str, Any]) -> float:
        if key in t["stats"]:
            return float(t["stats"][key]["mean"])
        if key in t["rates"]:
            return float(t["rates"][key]["percent"])
        return float(t["primaryMean"])

    ordered = sorted(
        (t for t in overview["teams"] if t.get("tier") != "DNP"),
        key=lambda t: (-sort_val(t), t["teamnum"]),
    )
    items = [{"teamnum": t["teamnum"], "picked": False, "note": ""} for t in ordered]
    updated = db.update_pick_list(list_id=list_id, items=items, db_path=db_path)
    if updated is None:
        return jsonify({"error": "Pick list not found."}), 404
    return jsonify({"pickList": updated})


# Official frc event, video & predictions

@app.route("/api/event/status")
def api_event_status():
    db_path = _current_db_path()
    return jsonify({
        "event": db.fetch_event_summary(db_path=db_path),
        "myTeam": _get_my_team(db_path),
        "hasTbaKey": bool(_active_tba_key(db_path)),
    })


@app.route("/api/event/sync", methods=["POST"])
def api_event_sync():
    body = request.get_json(silent=True) or {}
    event_key = str(body.get("eventKey") or "").strip()
    if not event_key:
        return jsonify({"error": "Provide an FRC event key (for example: 2026casnv)."}), 400

    db_path = _current_db_path()
    if "myTeam" in body:
        my_team_raw = body.get("myTeam")
        if my_team_raw is None or str(my_team_raw).strip() == "":
            db.set_setting("my_team_number", "", db_path=db_path)
        else:
            try:
                mt = int(str(my_team_raw).strip())
                if mt > 0:
                    db.set_setting("my_team_number", str(mt), db_path=db_path)
            except ValueError:
                pass

    tba_key_input = str(body.get("tbaApiKey") or "").strip()
    if tba_key_input:
        db.set_setting("tba_api_key", tba_key_input, db_path=db_path)
    effective_key = tba_key_input or _active_tba_key(db_path)

    try:
        bundle = frc_api.sync_event_data(event_key, tba_api_key=effective_key)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": f"Could not fetch event '{event_key}': {exc}"}), 502

    db.save_event_bundle(bundle, db_path=db_path)

    # Prefetch priority match videos and breakdowns
    prefetch = bool(body.get("prefetchVideos", True))
    prefetched = 0
    if prefetch:
        cfg = _load_active_config()
        scouted_matches = {r["matchnum"] for r in db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)}
        my_team_int = _get_my_team(db_path)

        all_m = db.fetch_official_matches(event_key=bundle["event"]["event_key"], db_path=db_path)
        priority: list[str] = []
        seen: set[str] = set()

        def _add_if_needed(m: dict[str, Any]) -> None:
            mk = m["match_key"]
            if mk in seen or m.get("video_key") or not m.get("has_video"):
                return
            seen.add(mk)
            priority.append(mk)

        if my_team_int:
            for m in all_m:
                if my_team_int in m["red_teams"] or my_team_int in m["blue_teams"]:
                    _add_if_needed(m)
        for m in all_m:
            if m["comp_level"] == "qm" and m["match_number"] in scouted_matches:
                _add_if_needed(m)
        for m in all_m:
            if m["comp_level"] == "f" or (m["comp_level"] == "qm" and m["match_number"] <= 6):
                _add_if_needed(m)

        limit = int(body.get("prefetchLimit", 24) or 24)
        to_fetch = priority[: max(0, min(limit, 40))]
        if to_fetch:
            fetched_map = frc_api.prefetch_match_videos(to_fetch, tba_api_key=effective_key, max_workers=8)
            for mk, detail in fetched_map.items():
                db.update_match_video_and_breakdown(mk, detail, db_path=db_path)
                if detail.get("video_key"):
                    prefetched += 1

    summary = db.fetch_event_summary(event_key=bundle["event"]["event_key"], db_path=db_path)
    return jsonify({
        "event": summary,
        "prefetchedVideos": prefetched,
        "message": (
            f"Synced {summary['name']} ({summary['eventKey']}): "
            f"{summary['teamCount']} teams, {summary['matchCount']} matches"
            + (f", {summary['cachedVideos']} videos ready." if summary["cachedVideos"] else ".")
        ),
    })


@app.route("/api/event/clear", methods=["POST"])
def api_event_clear():
    db.clear_active_event(db_path=_current_db_path())
    return jsonify({"cleared": True, "message": "Cleared synced event data."})


@app.route("/api/event/matches")
def api_event_matches():
    db_path = _current_db_path()
    event = db.fetch_event_summary(db_path=db_path)
    if not event:
        return jsonify({
            "event": None,
            "matches": [],
            "maxQualMatch": 0,
            "day1Cutoff": 0,
            "predAccuracy": {"correct": 0, "total": 0, "percent": None},
            "day2Accuracy": {"correct": 0, "total": 0, "percent": None},
            "myTeamSummary": None,
        })

    try:
        day1_cutoff = max(0, int(request.args.get("day1_cutoff", "0") or 0))
    except ValueError:
        day1_cutoff = 0

    cfg = _load_active_config()
    primary_key = cfg.get("primaryMetric", "total_points")
    official_teams = db.fetch_official_teams(event_key=event["eventKey"], db_path=db_path)
    official_matches = db.fetch_official_matches(event_key=event["eventKey"], db_path=db_path)
    raw_records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    scored_records = [analytics.score_record(r, cfg) for r in raw_records]

    scout_by_match: dict[int, list[dict[str, Any]]] = {}
    for rec in scored_records:
        scout_by_match.setdefault(int(rec["matchnum"]), []).append(rec)

    team_scout_scores: dict[int, list[float]] = {}
    for rec in scored_records:
        if rec["is_outlier"]:
            continue
        if day1_cutoff > 0 and int(rec["matchnum"]) > day1_cutoff:
            continue
        team_scout_scores.setdefault(int(rec["teamnum"]), []).append(float(rec["computed"].get(primary_key, 0.0)))
    team_scout_avg = {tn: round(sum(vals) / len(vals), 1) for tn, vals in team_scout_scores.items() if vals}

    qual_nums = [int(m["match_number"]) for m in official_matches if m["comp_level"] == "qm"]
    max_qual_match = max(qual_nums) if qual_nums else 0

    d1_oprs: dict[int, float] = {}
    d1_default = 35.0
    d1_sigma = 42.0
    if day1_cutoff > 0:
        d1_oprs = frc_api.compute_oprs_from_matches(official_matches, max_qual_match=day1_cutoff)
        if d1_oprs:
            d1_default = sum(d1_oprs.values()) / len(d1_oprs)
            d1_completed = [
                m for m in official_matches
                if m["comp_level"] == "qm" and m["match_number"] <= day1_cutoff and m["red_score"] is not None
            ]
            d1_sigma = frc_api._calibrate_residual_sigma(d1_completed, d1_oprs, d1_default)

    my_team = _get_my_team(db_path)

    enriched: list[dict[str, Any]] = []
    pred_correct_all = 0
    pred_total_all = 0
    pred_correct_d2 = 0
    pred_total_d2 = 0
    upcoming_count = 0
    completed_qual_count = 0

    my_remaining: list[dict[str, Any]] = []
    my_proj_wins = 0.0
    my_proj_losses = 0.0
    my_d1_wins = 0
    my_d1_losses = 0
    my_d1_ties = 0

    for m in official_matches:
        is_qm = m["comp_level"] == "qm"
        after_cutoff = day1_cutoff > 0 and ((not is_qm) or int(m["match_number"]) > day1_cutoff)
        sim_upcoming = after_cutoff
        effective_status = "upcoming" if (sim_upcoming or m["status"] != "completed") else "completed"
        if effective_status == "upcoming":
            upcoming_count += 1
        elif is_qm:
            completed_qual_count += 1

        pred_red = m["pred_red_score"]
        pred_blue = m["pred_blue_score"]
        pred_rprob = m["pred_red_win_prob"]
        pred_src = m["pred_source"]

        if sim_upcoming and d1_oprs:
            pred_red, pred_blue, pred_rprob = frc_api.predict_match_from_ratings(
                m["red_teams"], m["blue_teams"], d1_oprs, d1_default, d1_sigma
            )
            pred_src = f"Day 1 OPR (M1–M{day1_cutoff})"

        pred_correct = None
        if m["status"] == "completed" and m["winner"] in ("red", "blue") and pred_rprob is not None:
            pred_winner = "red" if pred_rprob >= 50.0 else "blue"
            pred_correct = pred_winner == m["winner"]
            if is_qm:
                pred_total_all += 1
                if pred_correct:
                    pred_correct_all += 1
                if sim_upcoming:
                    pred_total_d2 += 1
                    if pred_correct:
                        pred_correct_d2 += 1

        m_scouts = scout_by_match.get(int(m["match_number"]), []) if is_qm else []
        red_set = set(m["red_teams"])
        blue_set = set(m["blue_teams"])
        scout_items = []
        scout_red_sum = 0.0
        scout_blue_sum = 0.0
        scout_red_n = 0
        scout_blue_n = 0
        scouted_team_nums = []

        for sr in m_scouts:
            tn = int(sr["teamnum"])
            pts = round(float(sr["computed"].get(primary_key, 0.0)), 1)
            side = "red" if tn in red_set else ("blue" if tn in blue_set else sr["color"])
            if side == "red":
                scout_red_sum += pts
                scout_red_n += 1
            elif side == "blue":
                scout_blue_sum += pts
                scout_blue_n += 1
            scouted_team_nums.append(tn)
            scout_items.append({
                "id": sr["id"],
                "teamnum": tn,
                "side": side,
                "scoutername": sr["scoutername"],
                "total": pts,
                "phasePoints": sr["phasePoints"],
                "notes": sr["notes"],
                "sourceFile": sr["source_file"],
            })

        r_scout_vals = [team_scout_avg[t] for t in m["red_teams"] if t in team_scout_avg]
        b_scout_vals = [team_scout_avg[t] for t in m["blue_teams"] if t in team_scout_avg]
        scout_pred_coverage = len(r_scout_vals) + len(b_scout_vals)
        scout_pred_red = round(sum(r_scout_vals), 1) if r_scout_vals else None
        scout_pred_blue = round(sum(b_scout_vals), 1) if b_scout_vals else None

        in_red = bool(my_team and my_team in red_set)
        in_blue = bool(my_team and my_team in blue_set)
        if is_qm and (in_red or in_blue):
            if effective_status == "completed" and m["red_score"] is not None and m["blue_score"] is not None:
                if (in_red and m["winner"] == "red") or (in_blue and m["winner"] == "blue"):
                    my_d1_wins += 1
                elif m["winner"] == "tie":
                    my_d1_ties += 1
                else:
                    my_d1_losses += 1
            elif effective_status == "upcoming":
                my_prob = (pred_rprob if in_red else (100.0 - pred_rprob)) if pred_rprob is not None else 50.0
                if my_prob >= 50.0:
                    my_proj_wins += 1
                else:
                    my_proj_losses += 1
                my_remaining.append({
                    "matchKey": m["match_key"],
                    "label": m["label"],
                    "matchNumber": m["match_number"],
                    "side": "red" if in_red else "blue",
                    "partners": [t for t in (m["red_teams"] if in_red else m["blue_teams"]) if t != my_team],
                    "opponents": m["blue_teams"] if in_red else m["red_teams"],
                    "winProb": round(my_prob, 1),
                    "predRedScore": pred_red,
                    "predBlueScore": pred_blue,
                })

        enriched.append({
            "matchKey": m["match_key"],
            "compLevel": m["comp_level"],
            "setNumber": m["set_number"],
            "matchNumber": m["match_number"],
            "label": m["label"],
            "redTeams": m["red_teams"],
            "blueTeams": m["blue_teams"],
            "redScore": None if sim_upcoming else m["red_score"],
            "blueScore": None if sim_upcoming else m["blue_score"],
            "actualRedScore": m["red_score"],
            "actualBlueScore": m["blue_score"],
            "winner": "" if sim_upcoming else m["winner"],
            "actualWinner": m["winner"],
            "status": effective_status,
            "simulatedUpcoming": sim_upcoming,
            "hasVideo": bool(m["has_video"] or m["video_key"]),
            "videoKey": m["video_key"],
            "predRedScore": pred_red,
            "predBlueScore": pred_blue,
            "predRedWinProb": pred_rprob,
            "predSource": pred_src,
            "predCorrect": pred_correct,
            "scoutedCount": len(scout_items),
            "scoutedTeams": scouted_team_nums,
            "scoutedRedSum": round(scout_red_sum, 1) if scout_red_n else None,
            "scoutedBlueSum": round(scout_blue_sum, 1) if scout_blue_n else None,
            "scoutedRedCount": scout_red_n,
            "scoutedBlueCount": scout_blue_n,
            "scoutedRecords": scout_items,
            "scoutPredRed": scout_pred_red,
            "scoutPredBlue": scout_pred_blue,
            "scoutPredCoverage": scout_pred_coverage,
        })

    my_summary = None
    if my_team:
        off_my = official_teams.get(my_team)
        my_summary = {
            "teamnum": my_team,
            "nickname": off_my["nickname"] if off_my else "",
            "officialRank": off_my["officialRank"] if off_my else None,
            "record": f"{my_d1_wins}-{my_d1_losses}-{my_d1_ties}" if day1_cutoff > 0 else (off_my["record"] if off_my else ""),
            "opr": d1_oprs.get(my_team) if (day1_cutoff > 0 and my_team in d1_oprs) else (off_my["opr"] if off_my else None),
            "remainingCount": len(my_remaining),
            "projectedWins": int(my_proj_wins),
            "projectedLosses": int(my_proj_losses),
            "remainingMatches": my_remaining,
        }

    # Top OPR leaders (either Day 1 OPRs when simulating Day 1 night, or full event OPRs)
    if day1_cutoff > 0 and d1_oprs:
        opr_leaders = [
            {
                "teamnum": tn,
                "nickname": official_teams.get(tn, {}).get("nickname", ""),
                "opr": val,
                "rank": official_teams.get(tn, {}).get("officialRank"),
            }
            for tn, val in sorted(d1_oprs.items(), key=lambda kv: -kv[1])[:8]
        ]
    else:
        opr_leaders = [
            {
                "teamnum": t["teamnum"],
                "nickname": t["nickname"],
                "opr": t["epaTotal"] if t["epaTotal"] is not None else t["opr"],
                "rank": t["officialRank"],
            }
            for t in sorted(
                (tm for tm in official_teams.values() if (tm["epaTotal"] is not None or tm["opr"] is not None)),
                key=lambda tm: -(tm["epaTotal"] if tm["epaTotal"] is not None else (tm["opr"] or 0)),
            )[:8]
        ]

    return jsonify({
        "event": event,
        "myTeam": my_team,
        "maxQualMatch": max_qual_match,
        "day1Cutoff": day1_cutoff,
        "completedQualCount": completed_qual_count,
        "upcomingCount": upcoming_count,
        "predAccuracy": {
            "correct": pred_correct_all,
            "total": pred_total_all,
            "percent": round(100.0 * pred_correct_all / pred_total_all, 1) if pred_total_all else None,
        },
        "day2Accuracy": {
            "correct": pred_correct_d2,
            "total": pred_total_d2,
            "percent": round(100.0 * pred_correct_d2 / pred_total_d2, 1) if pred_total_d2 else None,
        },
        "myTeamSummary": my_summary,
        "oprLeaders": opr_leaders,
        "matches": enriched,
    })


@app.route("/api/event/match/<match_key>/detail")
def api_event_match_detail(match_key: str):
    db_path = _current_db_path()
    match = db.fetch_official_match_by_key(match_key, db_path=db_path)
    if match is None:
        return jsonify({"error": f"Match '{match_key}' not found in synced event."}), 404

    fetch_warning = ""
    is_demo_event = str(match.get("event_key") or "").lower().endswith("demo")
    needs_fetch = (not is_demo_event) and (
        (not match["video_key"] and match["has_video"])
        or (not match["breakdown"] and match["status"] == "completed")
    )
    if needs_fetch:
        try:
            detail = frc_api.fetch_match_video_and_breakdown(match_key, tba_api_key=_active_tba_key(db_path))
            db.update_match_video_and_breakdown(match_key, detail, db_path=db_path)
            match = db.fetch_official_match_by_key(match_key, db_path=db_path) or match
        except Exception as exc:
            fetch_warning = f"TBA unavailable for live video lookup ({exc}). Showing cached data."

    cfg = _load_active_config()
    primary_key = cfg.get("primaryMetric", "total_points")
    official_teams = db.fetch_official_teams(event_key=match["event_key"], db_path=db_path)

    scouted_entries = []
    if match["comp_level"] == "qm":
        red_set = set(match["red_teams"])
        blue_set = set(match["blue_teams"])
        all_recs = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
        for r in all_recs:
            if int(r["matchnum"]) != int(match["match_number"]):
                continue
            sr = analytics.score_record(r, cfg)
            side = "red" if sr["teamnum"] in red_set else ("blue" if sr["teamnum"] in blue_set else sr["color"])
            scouted_entries.append({
                "id": sr["id"],
                "teamnum": sr["teamnum"],
                "side": side,
                "scoutername": sr["scoutername"],
                "total": round(float(sr["computed"].get(primary_key, 0.0)), 1),
                "phasePoints": sr["phasePoints"],
                "values": sr["values"],
                "notes": sr["notes"],
                "sourceFile": sr["source_file"],
            })

    team_info = {}
    for tn in match["red_teams"] + match["blue_teams"]:
        ot = official_teams.get(tn)
        team_info[str(tn)] = {
            "teamnum": tn,
            "nickname": ot["nickname"] if ot else "",
            "officialRank": ot["officialRank"] if ot else None,
            "record": ot["record"] if ot else "",
            "opr": ot["opr"] if ot else None,
            "epaTotal": ot["epaTotal"] if ot else None,
        }

    # Normalize breakdown rows whether sourced from TBA API v3 dict or Public TBA table rows
    breakdown_rows: list[dict[str, str]] = []
    bd = match.get("breakdown") or {}
    if isinstance(bd.get("rows"), list):
        breakdown_rows = bd["rows"]
    elif isinstance(bd.get("red"), dict) and isinstance(bd.get("blue"), dict):
        rb, bb = bd["red"], bd["blue"]
        for k in sorted(set(rb.keys()) | set(bb.keys())):
            rv, bv = rb.get(k), bb.get(k)
            if isinstance(rv, (dict, list)) or isinstance(bv, (dict, list)):
                continue
            breakdown_rows.append({"label": k, "red": str(rv if rv is not None else "—"), "blue": str(bv if bv is not None else "—")})

    video_key = match["video_key"] or ""
    event = db.fetch_event_summary(event_key=match["event_key"], db_path=db_path)
    return jsonify({
        "match": {
            "matchKey": match["match_key"],
            "eventKey": match["event_key"],
            "eventName": event["name"] if event else match["event_key"],
            "label": match["label"],
            "compLevel": match["comp_level"],
            "matchNumber": match["match_number"],
            "redTeams": match["red_teams"],
            "blueTeams": match["blue_teams"],
            "redScore": match["red_score"],
            "blueScore": match["blue_score"],
            "redAuto": match["red_auto"],
            "blueAuto": match["blue_auto"],
            "redTeleop": match["red_teleop"],
            "blueTeleop": match["blue_teleop"],
            "redEndgame": match["red_endgame"],
            "blueEndgame": match["blue_endgame"],
            "winner": match["winner"],
            "status": match["status"],
            "predRedScore": match["pred_red_score"],
            "predBlueScore": match["pred_blue_score"],
            "predRedWinProb": match["pred_red_win_prob"],
            "predSource": match["pred_source"],
            "hasVideo": bool(match["has_video"] or video_key),
            "videoKey": video_key,
            "youtubeUrl": f"https://www.youtube.com/watch?v={video_key}" if video_key else "",
            "embedUrl": f"https://www.youtube.com/embed/{video_key}?rel=0&modestbranding=1" if video_key else "",
            "tbaUrl": "" if is_demo_event else f"https://www.thebluealliance.com/match/{match['match_key']}",
        },
        "teamInfo": team_info,
        "breakdownRows": breakdown_rows,
        "scoutedRecords": scouted_entries,
        "fetchWarning": fetch_warning,
    })


@app.route("/api/event/match/<match_key>/youtube")
def api_event_match_youtube(match_key: str):
    """Resolve and redirect directly to the official FIRST Robotics YouTube video for a match."""
    db_path = _current_db_path()
    match = db.fetch_official_match_by_key(match_key, db_path=db_path)
    if match is None:
        return jsonify({"error": f"Match '{match_key}' not found in synced event."}), 404

    video_key = (match.get("video_key") or "").strip()
    is_demo_event = str(match.get("event_key") or "").lower().endswith("demo")
    if not video_key and not is_demo_event and match.get("has_video"):
        try:
            detail = frc_api.fetch_match_video_and_breakdown(match_key, tba_api_key=_active_tba_key(db_path))
            db.update_match_video_and_breakdown(match_key, detail, db_path=db_path)
            video_key = (detail.get("video_key") or "").strip()
        except Exception:
            video_key = ""

    if video_key:
        return redirect(f"https://www.youtube.com/watch?v={video_key}", code=302)
    q = urllib.parse.quote(f"{match['event_key']} {match['label']}")
    return redirect(f"https://www.youtube.com/@FIRSTRoboticsCompetition/search?query={q}", code=302)


# Exports & in-app raw preview

def _build_teams_csv(exclude_outliers: bool = False) -> tuple[str, str]:
    cfg = _load_active_config()
    db_path = _current_db_path()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    team_meta = db.fetch_all_team_meta(db_path)
    overview = analytics.compute_overview(records, cfg, team_meta=team_meta, exclude_outliers=exclude_outliers)
    official_teams = db.fetch_official_teams(db_path=db_path)
    _merge_official_into_overview(overview, official_teams)

    output = io.StringIO()
    writer = csv.writer(output)
    num_metrics = [m for m in overview["catalog"] if m["kind"] == "numeric"]
    bool_metrics = [m for m in overview["catalog"] if m["kind"] == "bool"]
    header = ["rank", "team", "nickname", "official_rank", "opr", "tier", "matches", "consistency", "trend_delta"]
    header += [f"{m['key']}_avg" for m in num_metrics]
    header += [f"{m['key']}_pct" for m in bool_metrics]
    header += ["tags", "pit_notes"]
    writer.writerow(header)

    for t in overview["teams"]:
        off = t.get("official") or {}
        row = [
            t["eventRank"],
            t["teamnum"],
            t["nickname"],
            off.get("officialRank", ""),
            off.get("opr", ""),
            t["tier"],
            t["activeMatches"],
            t["consistency"],
            t["trendDelta"],
        ]
        row += [t["stats"][m["key"]]["mean"] for m in num_metrics]
        row += [t["rates"][m["key"]]["percent"] for m in bool_metrics]
        row += [", ".join(t["tags"]), t["pitNotes"]]
        writer.writerow(row)

    return f"{cfg['seasonId']}_teams.csv", output.getvalue()


def _build_records_csv() -> tuple[str, str]:
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path())
    scored = [analytics.score_record(r, cfg) for r in records]
    field_keys = [f["key"] for f in cfg.get("fields", [])]
    comp_keys = [m["key"] for m in cfg.get("computedMetrics", [])]

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["matchnum", "teamnum", "color", "scouter", "is_outlier", "outlier_reason", *comp_keys, *field_keys, "notes"])
    for r in scored:
        writer.writerow([
            r["matchnum"],
            r["teamnum"],
            r["color"],
            r["scoutername"],
            int(r["is_outlier"]),
            r["outlier_reason"],
            *[r["computed"].get(k, "") for k in comp_keys],
            *[r["values"].get(k, "") for k in field_keys],
            r["notes"],
        ])

    return f"{cfg['seasonId']}_records.csv", output.getvalue()


def _build_records_txt() -> tuple[str, str]:
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path(), include_raw=True)
    blocks = []
    for r in records:
        raw_txt, _ = _resolve_record_raw_text(r, cfg)
        blocks.append(raw_txt.strip())
    content = "\n---\n".join(blocks) + ("\n" if blocks else "")
    return f"{cfg['seasonId']}_scouting_records.txt", content


def _build_pick_lists_txt() -> tuple[str, str]:
    db_path = _current_db_path()
    lists = db.fetch_pick_lists(db_path)
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=db_path)
    overview = analytics.compute_overview(records, cfg)
    official_teams = db.fetch_official_teams(db_path=db_path)
    by_team = {t["teamnum"]: t for t in overview["teams"]}

    lines = [f"{cfg['seasonName']} — Alliance Selection Pick Lists", "=" * 56, ""]
    for pl in lists:
        lines.append(pl["name"].upper())
        if pl["description"]:
            lines.append(pl["description"])
        lines.append("-" * 40)
        if not pl["items"]:
            lines.append("  (empty)")
        for idx, item in enumerate(pl["items"], start=1):
            t = by_team.get(item["teamnum"])
            off = official_teams.get(item["teamnum"])
            status = " [PICKED]" if item["picked"] else ""
            avg = f" | Avg {t['primaryMean']:.1f}" if t else ""
            opr = f" | OPR {off['opr']:.1f}" if (off and off.get("opr") is not None) else ""
            rk = f" | Rank #{off['officialRank']}" if (off and off.get("officialRank") is not None) else ""
            note = f" — {item['note']}" if item["note"] else ""
            lines.append(f"  {idx:>2}. Team {item['teamnum']}{status}{avg}{opr}{rk}{note}")
        lines.append("")

    return "pick_lists.txt", "\n".join(lines)


@app.route("/api/export/teams.csv")
def api_export_teams_csv():
    fname, content = _build_teams_csv(_parse_bool_arg("exclude_outliers", False))
    return Response(
        content,
        mimetype="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@app.route("/api/export/records.csv")
def api_export_records_csv():
    fname, content = _build_records_csv()
    return Response(
        content,
        mimetype="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@app.route("/api/export/records.txt")
def api_export_records_txt():
    fname, content = _build_records_txt()
    return Response(
        content,
        mimetype="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@app.route("/api/export/pick_lists.txt")
def api_export_pick_lists_txt():
    fname, content = _build_pick_lists_txt()
    return Response(
        content,
        mimetype="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@app.route("/api/export/preview/<kind>")
def api_export_preview(kind: str):
    builders = {
        "records_txt": (_build_records_txt, "/api/export/records.txt"),
        "pick_lists_txt": (_build_pick_lists_txt, "/api/export/pick_lists.txt"),
        "teams_csv": (lambda: _build_teams_csv(_parse_bool_arg("exclude_outliers", False)), "/api/export/teams.csv"),
        "records_csv": (_build_records_csv, "/api/export/records.csv"),
    }
    entry = builders.get(kind)
    if not entry:
        return jsonify({"error": f"Unknown export preview kind '{kind}'."}), 404
    builder, download_url = entry
    filename, content = builder()
    return jsonify({
        "kind": kind,
        "filename": filename,
        "downloadUrl": download_url,
        "lineCount": len(content.splitlines()),
        "content": content,
    })


@app.route("/api/export/pick_lists.json")
def api_export_pick_lists_json():
    lists = db.fetch_pick_lists(_current_db_path())
    return Response(
        json.dumps({"pickLists": lists}, indent=2),
        mimetype="application/json",
        headers={"Content-Disposition": 'attachment; filename="pick_lists.json"'},
    )


@app.route("/api/export/backup.db")
def api_export_backup_db():
    db_path = _current_db_path()
    if not db_path.exists():
        return jsonify({"error": "Database file not found."}), 404
    return send_file(str(db_path), as_attachment=True, download_name="scouting_backup.db")


# Legacy compatibility endpoints

@app.route("/teams")
def legacy_list_teams():
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path())
    teams = sorted({r["teamnum"] for r in records})
    return jsonify(teams)


@app.route("/api/raw_data")
def legacy_raw_data():
    cfg = _load_active_config()
    records = db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path())
    flat = []
    for r in records:
        row = {
            "id": r["id"],
            "matchnum": r["matchnum"],
            "teamnum": r["teamnum"],
            "color": r["color"],
            "scoutername": r["scoutername"],
            "notes": r["notes"],
            **r["data"],
        }
        flat.append(row)
    return jsonify(flat)


@app.route("/api/team_performance/<int:teamnum>")
def legacy_team_performance(teamnum: int):
    cfg = _load_active_config()
    records = [r for r in db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path()) if r["teamnum"] == teamnum]
    primary = cfg.get("primaryMetric", "total_points")
    results = []
    for r in records:
        s = analytics.score_record(r, cfg)
        results.append({
            "match": s["matchnum"],
            "score": s["computed"].get(primary, 0),
            "color": s["color"],
            "notes": s["notes"] or "No notes available",
            "scouter": s["scoutername"],
        })
    return jsonify(results)


@app.route("/api/category_performance/<int:teamnum>/<category>")
def legacy_category_performance(teamnum: int, category: str):
    cfg = _load_active_config()
    records = [r for r in db.fetch_records(season_id=cfg["seasonId"], db_path=_current_db_path()) if r["teamnum"] == teamnum]
    field_keys = {f["key"] for f in cfg.get("fields", [])}
    comp_keys = {m["key"] for m in cfg.get("computedMetrics", [])}
    if category == "climb":
        enum_key = cfg.get("primaryEnumField", "endgame")
        counts = {"Parked": 0, "Shallow": 0, "Deep": 0, "None": 0}
        for r in records:
            val = str(r["data"].get(enum_key) or "None")
            counts[val] = counts.get(val, 0) + 1
        return jsonify(counts)
    if category not in field_keys and category not in comp_keys:
        return jsonify({"error": "Invalid category"}), 400
    results = []
    for r in records:
        s = analytics.score_record(r, cfg)
        val = s["computed"][category] if category in s["computed"] else s["values"].get(category, 0)
        results.append({
            "match": s["matchnum"],
            "value": val,
            "color": s["color"],
            "notes": s["notes"] or "No notes",
            "scouter": s["scoutername"],
        })
    return jsonify(results)


def main() -> None:
    parser = argparse.ArgumentParser(description="FRC Scouting Dashboard")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"), help="Bind host (use 0.0.0.0 for LAN)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "5000")), help="Port to listen on")
    parser.add_argument("--debug", action="store_true", help="Enable Flask debug mode")
    args = parser.parse_args()

    bootstrap_storage()
    print("\n  FRC Scouting Dashboard")
    print(f"  Running at http://{args.host}:{args.port}")
    print(f"  Active config: {_load_active_config()['seasonName']}\n")
    app.run(host=args.host, port=args.port, debug=args.debug)


if __name__ == "__main__":
    main()
