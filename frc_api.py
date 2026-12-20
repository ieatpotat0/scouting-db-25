"""FRC API sync (TBA, Statbotics, public fallback) and pure-Python OPR/DPR/CCWM predictor."""

from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import ssl
from concurrent.futures import ThreadPoolExecutor
from html import unescape
from typing import Any

USER_AGENT = "FRC-Scouting-Dashboard/2.0 (https://github.com/ieatpotat0/scouting-db-25)"
TBA_API_BASE = "https://www.thebluealliance.com/api/v3"
TBA_WEB_BASE = "https://www.thebluealliance.com"
STATBOTICS_API_BASE = "https://api.statbotics.io/v3"

COMP_LEVEL_ORDER = {"qm": 0, "ef": 1, "qf": 2, "sf": 3, "f": 4}
COMP_LEVEL_LABELS = {"qm": "Quals", "ef": "Octos", "qf": "Quarters", "sf": "Playoff", "f": "Finals"}


def _build_ssl_context() -> ssl.SSLContext:
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


_SSL_CTX = _build_ssl_context()


def validate_event_key(event_key: str) -> str:
    raw = (event_key or "").strip()
    # Extract event key if user pasted a TBA, Statbotics, or FIRST Events URL
    m_url = re.search(r"(?:thebluealliance\.com|statbotics\.io)/event/([0-9]{4}[a-zA-Z0-9]{2,12})", raw)
    if m_url:
        raw = m_url.group(1)
    else:
        m_first = re.search(r"frc-events\.firstinspires\.org/([0-9]{4})/([a-zA-Z0-9]{2,12})", raw)
        if m_first:
            raw = f"{m_first.group(1)}{m_first.group(2)}"
    clean = re.sub(r"[\s_-]+", "", raw).lower()
    if not re.match(r"^[0-9]{4}[a-z0-9]{2,12}$", clean):
        raise ValueError(
            f"Invalid FRC event key '{event_key}'. Enter an event key (e.g. 2026casnv) or paste a TBA/Statbotics event URL."
        )
    return clean


def _http_get_text(url: str, headers: dict[str, str] | None = None, timeout: float = 12.0) -> str:
    hdrs = {"User-Agent": USER_AGENT, "Accept": "application/json, text/html;q=0.9"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CTX) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _http_get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 10.0) -> Any:
    return json.loads(_http_get_text(url, headers=headers, timeout=timeout))


def _team_key_to_int(key: Any) -> int | None:
    if isinstance(key, int):
        return key
    m = re.search(r"(\d+)", str(key or ""))
    return int(m.group(1)) if m else None


def _safe_float(val: Any) -> float | None:
    if val in (None, "", "None", "N/A"):
        return None
    try:
        return round(float(val), 2)
    except (TypeError, ValueError):
        return None


def _safe_int(val: Any) -> int | None:
    if val in (None, "", "None", "N/A"):
        return None
    try:
        n = int(float(val))
        return n if n >= 0 else None
    except (TypeError, ValueError):
        return None


def _match_sort_order(comp_level: str, set_number: int, match_number: int) -> int:
    lvl = COMP_LEVEL_ORDER.get(comp_level, 5)
    return lvl * 100000 + int(set_number or 1) * 1000 + int(match_number or 0)


def _format_match_label(comp_level: str, set_number: int, match_number: int) -> str:
    if comp_level == "qm":
        return f"Quals {match_number}"
    if comp_level == "f":
        return f"Finals {match_number}"
    if comp_level == "sf":
        return f"Match {set_number}" if match_number == 1 else f"Match {set_number}-{match_number}"
    prefix = COMP_LEVEL_LABELS.get(comp_level, comp_level.upper())
    return f"{prefix} {set_number}-{match_number}"


# Pure-python opr & prediction engine

def _solve_linear_system(matrix: list[list[float]], rhs: list[float]) -> list[float]:
    """Solve Ax = b via Gaussian elimination with partial pivoting (zero external deps)."""
    n = len(rhs)
    if n == 0:
        return []
    aug = [row[:] + [rhs[i]] for i, row in enumerate(matrix)]
    for col in range(n):
        pivot = max(range(col, n), key=lambda r: abs(aug[r][col]))
        if abs(aug[pivot][col]) < 1e-10:
            continue
        aug[col], aug[pivot] = aug[pivot], aug[col]
        div = aug[col][col]
        for j in range(col, n + 1):
            aug[col][j] /= div
        for r in range(n):
            if r != col and abs(aug[r][col]) > 1e-12:
                factor = aug[r][col]
                for j in range(col, n + 1):
                    aug[r][j] -= factor * aug[col][j]
    return [aug[i][n] for i in range(n)]


def compute_power_ratings_from_matches(
    matches: list[dict[str, Any]],
    max_qual_match: int | None = None,
    ridge: float = 0.25,
) -> dict[int, dict[str, float]]:
    """Compute ridge-regularized OPR, DPR, and CCWM from completed qual matches."""
    team_set: set[int] = set()
    rows: list[tuple[list[int], float, float]] = []

    for m in matches:
        if m.get("comp_level") != "qm":
            continue
        if max_qual_match is not None and int(m.get("match_number", 0)) > max_qual_match:
            continue
        rs = m.get("red_score")
        bs = m.get("blue_score")
        if rs is None or bs is None:
            continue
        red = [int(t) for t in m.get("red_teams", []) if t]
        blue = [int(t) for t in m.get("blue_teams", []) if t]
        if len(red) == 3:
            rows.append((red, float(rs), float(bs)))
            team_set.update(red)
        if len(blue) == 3:
            rows.append((blue, float(bs), float(rs)))
            team_set.update(blue)

    if not rows or not team_set:
        return {}

    teams = sorted(team_set)
    idx = {t: i for i, t in enumerate(teams)}
    n = len(teams)
    ata = [[0.0] * n for _ in range(n)]
    atb_opr = [0.0] * n
    atb_dpr = [0.0] * n

    for alliance, own_score, opp_score in rows:
        inds = [idx[t] for t in alliance]
        for i in inds:
            atb_opr[i] += own_score
            atb_dpr[i] += opp_score
            for j in inds:
                ata[i][j] += 1.0

    # Small ridge regularization keeps early-Day-1 underdetermined matrices stable
    mean_contrib = (sum(s for _, s, _ in rows) / len(rows)) / 3.0
    for i in range(n):
        ata[i][i] += ridge
        atb_opr[i] += ridge * mean_contrib
        atb_dpr[i] += ridge * mean_contrib

    sol_opr = _solve_linear_system(ata, atb_opr)
    sol_dpr = _solve_linear_system(ata, atb_dpr)
    out: dict[int, dict[str, float]] = {}
    for i, tnum in enumerate(teams):
        o = round(sol_opr[i], 2)
        d = round(sol_dpr[i], 2)
        out[tnum] = {"opr": o, "dpr": d, "ccwm": round(o - d, 2)}
    return out


def compute_oprs_from_matches(
    matches: list[dict[str, Any]],
    max_qual_match: int | None = None,
    ridge: float = 0.25,
) -> dict[int, float]:
    """Compute ridge-regularized OPR map from completed qualification matches."""
    ratings = compute_power_ratings_from_matches(matches, max_qual_match=max_qual_match, ridge=ridge)
    return {tnum: vals["opr"] for tnum, vals in ratings.items()}


def predict_match_from_ratings(
    red_teams: list[int],
    blue_teams: list[int],
    ratings: dict[int, float],
    default_rating: float = 35.0,
    sigma: float = 42.0,
) -> tuple[float, float, float]:
    """Return (pred_red_score, pred_blue_score, red_win_prob_0_to_100)."""
    red_sum = sum(ratings.get(int(t), default_rating) for t in red_teams)
    blue_sum = sum(ratings.get(int(t), default_rating) for t in blue_teams)
    diff = red_sum - blue_sum
    spread = max(12.0, sigma)
    prob = 0.5 * (1.0 + math.erf(diff / (math.sqrt(2.0) * spread)))
    return round(max(0.0, red_sum), 1), round(max(0.0, blue_sum), 1), round(max(1.0, min(99.0, prob * 100.0)), 1)


def _calibrate_residual_sigma(matches: list[dict[str, Any]], ratings: dict[int, float], default_rating: float) -> float:
    residuals: list[float] = []
    for m in matches:
        rs, bs = m.get("red_score"), m.get("blue_score")
        if rs is None or bs is None:
            continue
        pr = sum(ratings.get(int(t), default_rating) for t in m.get("red_teams", []))
        pb = sum(ratings.get(int(t), default_rating) for t in m.get("blue_teams", []))
        residuals.append((float(rs) - float(bs)) - (pr - pb))
    if len(residuals) < 5:
        avg_score = max(30.0, default_rating * 3.0)
        return max(18.0, avg_score * 0.28)
    sq = sum(r * r for r in residuals) / len(residuals)
    return max(15.0, math.sqrt(sq))


# Tier 1: tba official api v3

def _fetch_tba_api_v3(event_key: str, api_key: str) -> dict[str, Any]:
    headers = {"X-TBA-Auth-Key": api_key.strip()}
    event_raw = _http_get_json(f"{TBA_API_BASE}/event/{event_key}", headers=headers)
    teams_raw = _http_get_json(f"{TBA_API_BASE}/event/{event_key}/teams/simple", headers=headers)
    matches_raw = _http_get_json(f"{TBA_API_BASE}/event/{event_key}/matches", headers=headers)

    rankings_raw = {}
    oprs_raw = {}
    coprs_raw = {}
    preds_raw = {}
    for name, path in (
        ("rankings", f"{TBA_API_BASE}/event/{event_key}/rankings"),
        ("oprs", f"{TBA_API_BASE}/event/{event_key}/oprs"),
        ("coprs", f"{TBA_API_BASE}/event/{event_key}/coprs"),
        ("preds", f"{TBA_API_BASE}/event/{event_key}/predictions"),
    ):
        try:
            data = _http_get_json(path, headers=headers, timeout=8.0)
            if name == "rankings":
                rankings_raw = data or {}
            elif name == "oprs":
                oprs_raw = data or {}
            elif name == "coprs":
                coprs_raw = data or {}
            elif name == "preds":
                preds_raw = data or {}
        except Exception:
            pass

    event_info = {
        "event_key": event_key,
        "name": event_raw.get("name") or event_key,
        "year": int(event_raw.get("year") or event_key[:4]),
        "location": ", ".join(p for p in (event_raw.get("city"), event_raw.get("state_prov"), event_raw.get("country")) if p),
        "start_date": event_raw.get("start_date") or "",
        "end_date": event_raw.get("end_date") or "",
    }

    teams: dict[int, dict[str, Any]] = {}
    for t in teams_raw or []:
        tnum = _team_key_to_int(t.get("team_number") or t.get("key"))
        if not tnum:
            continue
        teams[tnum] = {
            "teamnum": tnum,
            "nickname": t.get("nickname") or "",
            "city": t.get("city") or "",
            "state_prov": t.get("state_prov") or "",
            "country": t.get("country") or "",
            "official_rank": None,
            "ranking_score": None,
            "wins": 0,
            "losses": 0,
            "ties": 0,
            "matches_played": 0,
            "opr": None,
            "auto_opr": None,
            "teleop_opr": None,
            "endgame_opr": None,
            "epa_total": None,
            "epa_auto": None,
            "epa_teleop": None,
            "epa_endgame": None,
            "extra": {},
        }

    for rk in (rankings_raw.get("rankings") or []):
        tnum = _team_key_to_int(rk.get("team_key"))
        if not tnum:
            continue
        rec = rk.get("record") or {}
        t = teams.setdefault(tnum, {"teamnum": tnum, "nickname": "", "extra": {}})
        t["official_rank"] = _safe_int(rk.get("rank"))
        sort_orders = rk.get("sort_orders") or []
        t["ranking_score"] = _safe_float(sort_orders[0]) if sort_orders else None
        t["wins"] = int(rec.get("wins") or 0)
        t["losses"] = int(rec.get("losses") or 0)
        t["ties"] = int(rec.get("ties") or 0)
        t["matches_played"] = int(rk.get("matches_played") or 0)

    for tk, val in (oprs_raw.get("oprs") or {}).items():
        tnum = _team_key_to_int(tk)
        if tnum in teams:
            teams[tnum]["opr"] = _safe_float(val)

    for comp_name, comp_map in (coprs_raw or {}).items():
        if not isinstance(comp_map, dict):
            continue
        low = comp_name.lower()
        for tk, val in comp_map.items():
            tnum = _team_key_to_int(tk)
            if tnum not in teams:
                continue
            fval = _safe_float(val)
            if "totalautopoints" in low or low == "auto":
                teams[tnum]["auto_opr"] = fval
            elif "totalteleoppoints" in low or low == "teleop":
                teams[tnum]["teleop_opr"] = fval
            elif "endgame" in low and "point" in low:
                teams[tnum]["endgame_opr"] = fval

    # Map TBA predictions if present
    pred_map: dict[str, dict[str, Any]] = {}
    for level_key in ("qual", "playoff"):
        bucket = (preds_raw.get("match_predictions") or {}).get(level_key) or {}
        for mk, p in bucket.items():
            if not isinstance(p, dict):
                continue
            r_sc = _safe_float((p.get("red") or {}).get("score"))
            b_sc = _safe_float((p.get("blue") or {}).get("score"))
            win_prob = _safe_float(p.get("prob"))
            win_side = p.get("winning_alliance")
            red_prob = None
            if win_prob is not None:
                pct = win_prob * 100.0 if win_prob <= 1.0 else win_prob
                red_prob = round(pct if win_side == "red" else (100.0 - pct), 1)
            pred_map[mk] = {"red": r_sc, "blue": b_sc, "red_prob": red_prob, "source": "TBA Predictions"}

    matches: list[dict[str, Any]] = []
    for m in matches_raw or []:
        comp = m.get("comp_level") or "qm"
        set_num = int(m.get("set_number") or 1)
        m_num = int(m.get("match_number") or 0)
        mk = m.get("key") or f"{event_key}_{comp}{m_num}"
        alliances = m.get("alliances") or {}
        red_a = alliances.get("red") or {}
        blue_a = alliances.get("blue") or {}
        red_teams = [t for t in (_team_key_to_int(k) for k in (red_a.get("team_keys") or [])) if t]
        blue_teams = [t for t in (_team_key_to_int(k) for k in (blue_a.get("team_keys") or [])) if t]
        red_score = _safe_int(red_a.get("score"))
        blue_score = _safe_int(blue_a.get("score"))
        completed = red_score is not None and blue_score is not None

        sb = m.get("score_breakdown") or {}
        rb = sb.get("red") or {}
        bb = sb.get("blue") or {}

        video_key = ""
        for v in (m.get("videos") or []):
            if v.get("type") == "youtube" and v.get("key"):
                video_key = str(v["key"]).strip()
                break

        pm = pred_map.get(mk, {})
        winner = m.get("winning_alliance") or ""
        if not winner and completed:
            winner = "red" if red_score > blue_score else ("blue" if blue_score > red_score else "tie")

        matches.append({
            "match_key": mk,
            "event_key": event_key,
            "comp_level": comp,
            "set_number": set_num,
            "match_number": m_num,
            "label": _format_match_label(comp, set_num, m_num),
            "sort_order": _match_sort_order(comp, set_num, m_num),
            "red_teams": red_teams,
            "blue_teams": blue_teams,
            "red_score": red_score,
            "blue_score": blue_score,
            "red_auto": _safe_int(rb.get("autoPoints") or rb.get("totalAutoPoints")),
            "blue_auto": _safe_int(bb.get("autoPoints") or bb.get("totalAutoPoints")),
            "red_teleop": _safe_int(rb.get("teleopPoints") or rb.get("totalTeleopPoints")),
            "blue_teleop": _safe_int(bb.get("teleopPoints") or bb.get("totalTeleopPoints")),
            "red_endgame": _safe_int(rb.get("endGameTowerPoints") or rb.get("endGameBargePoints") or rb.get("endGamePoints")),
            "blue_endgame": _safe_int(bb.get("endGameTowerPoints") or bb.get("endGameBargePoints") or bb.get("endGamePoints")),
            "winner": winner,
            "status": "completed" if completed else "upcoming",
            "has_video": bool(video_key),
            "video_key": video_key,
            "pred_red_score": pm.get("red"),
            "pred_blue_score": pm.get("blue"),
            "pred_red_win_prob": pm.get("red_prob"),
            "pred_source": pm.get("source", ""),
            "predicted_time": _safe_int(m.get("predicted_time") or m.get("time")),
            "breakdown": {"red": rb, "blue": bb} if sb else {},
        })

    matches.sort(key=lambda x: x["sort_order"])
    return {"event": event_info, "teams": teams, "matches": matches, "source": "TBA API v3"}


# Tier 2: statbotics api v3 (no key)

def _enrich_from_statbotics(event_key: str, teams: dict[int, dict[str, Any]], matches: list[dict[str, Any]]) -> bool:
    """Best-effort enrichment with Statbotics EPA + match predictions (skips if unavailable)."""
    enriched = False
    try:
        te_list = _http_get_json(f"{STATBOTICS_API_BASE}/team_events?event={event_key}&limit=100", timeout=4.5)
        if isinstance(te_list, list) and te_list:
            enriched = True
            for te in te_list:
                tnum = _team_key_to_int(te.get("team"))
                if not tnum:
                    continue
                t = teams.setdefault(tnum, {"teamnum": tnum, "nickname": te.get("team_name") or "", "extra": {}})
                if not t.get("nickname") and te.get("team_name"):
                    t["nickname"] = te["team_name"]
                epa = te.get("epa") or {}
                bd = epa.get("breakdown") or {}
                total_epa = _safe_float((epa.get("total_points") or {}).get("mean") if isinstance(epa.get("total_points"), dict) else bd.get("total_points"))
                t["epa_total"] = total_epa
                t["epa_auto"] = _safe_float(bd.get("auto_points"))
                t["epa_teleop"] = _safe_float(bd.get("teleop_points"))
                t["epa_endgame"] = _safe_float(bd.get("endgame_points"))
    except Exception:
        pass

    try:
        m_list = _http_get_json(f"{STATBOTICS_API_BASE}/matches?event={event_key}&limit=200", timeout=4.5)
        if isinstance(m_list, list) and m_list:
            enriched = True
            by_key = {m["match_key"]: m for m in matches}
            for sm in m_list:
                mk = sm.get("key")
                target = by_key.get(mk)
                if not target:
                    continue
                pred = sm.get("pred") or {}
                r_sc = _safe_float(pred.get("red_score"))
                b_sc = _safe_float(pred.get("blue_score"))
                r_prob = _safe_float(pred.get("red_win_prob"))
                if r_sc is not None and b_sc is not None:
                    target["pred_red_score"] = r_sc
                    target["pred_blue_score"] = b_sc
                    if r_prob is not None:
                        target["pred_red_win_prob"] = round(r_prob * 100.0 if r_prob <= 1.0 else r_prob, 1)
                    target["pred_source"] = "Statbotics EPA"
                if not target.get("video_key") and sm.get("video"):
                    target["video_key"] = str(sm["video"]).strip()
                    target["has_video"] = True
    except Exception:
        pass

    return enriched


# Tier 3: public tba fallback (no api key)

def _parse_public_tba_event(event_key: str) -> dict[str, Any]:
    """Parse official public TBA event page (teams, COPRs, rankings, and matches) with zero API key."""
    html = _http_get_text(f"{TBA_WEB_BASE}/event/{event_key}", timeout=15.0)

    # Event metadata
    title_m = re.search(r'<h1[^>]*id="event-name"[^>]*>(.*?)</h1>', html, re.S)
    name = unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", title_m.group(1))).strip()) if title_m else event_key
    loc_m = re.search(r'<span[^>]*id="event-location"[^>]*>(.*?)</span>', html, re.S)
    location = unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", loc_m.group(1))).strip()) if loc_m else ""
    year = int(event_key[:4]) if event_key[:4].isdigit() else 2026

    # 1. Teams from embedded team-list-csv
    teams: dict[int, dict[str, Any]] = {}
    tcsv_m = re.search(r'id="team-list-csv"[^>]*>(.*?)</textarea>', html, re.S)
    if tcsv_m:
        reader = csv.DictReader(io.StringIO(unescape(tcsv_m.group(1)).strip()))
        for row in reader:
            tnum = _safe_int(row.get("team_number"))
            if not tnum:
                continue
            teams[tnum] = {
                "teamnum": tnum,
                "nickname": (row.get("team_name") or "").strip(),
                "city": (row.get("city") or "").strip(),
                "state_prov": (row.get("state_prov") or "").strip(),
                "country": (row.get("country") or "").strip(),
                "official_rank": None,
                "ranking_score": None,
                "wins": 0,
                "losses": 0,
                "ties": 0,
                "matches_played": 0,
                "opr": None,
                "auto_opr": None,
                "teleop_opr": None,
                "endgame_opr": None,
                "epa_total": None,
                "epa_auto": None,
                "epa_teleop": None,
                "epa_endgame": None,
                "extra": {},
            }

    # 2. Component OPRs from embedded copr-csv
    copr_m = re.search(r'id="copr-csv"[^>]*>(.*?)</textarea>', html, re.S)
    if copr_m:
        reader = csv.DictReader(io.StringIO(unescape(copr_m.group(1)).strip()))
        for row in reader:
            tnum = _safe_int(row.get("team_number"))
            if not tnum:
                continue
            t = teams.setdefault(tnum, {"teamnum": tnum, "nickname": "", "extra": {}})
            t["opr"] = _safe_float(row.get("OPR") or row.get("totalPoints"))
            for col, val in row.items():
                if not col:
                    continue
                low = col.strip().lower()
                fval = _safe_float(val)
                if fval is None:
                    continue
                if low in ("totalautopoints", "autopoints"):
                    t["auto_opr"] = fval
                elif low in ("totalteleoppoints", "teleoppoints"):
                    t["teleop_opr"] = fval
                elif "endgame" in low and "point" in low:
                    t["endgame_opr"] = fval

    # 3. Rankings from rankingsTable
    rk_m = re.search(r'<table[^>]*id="rankingsTable"[^>]*>(.*?)</table>', html, re.S)
    if rk_m:
        rk_rows = re.findall(r"<tr[^>]*>(.*?)</tr>", rk_m.group(1), re.S)
        headers = []
        for idx_r, rr in enumerate(rk_rows):
            cells = [unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c))).strip()
                     for c in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", rr, re.S)]
            if idx_r == 0:
                headers = [h.lower() for h in cells]
                continue
            if len(cells) < 3:
                continue
            rank_val = _safe_int(cells[0])
            tnum = _safe_int(cells[1])
            if not tnum:
                continue
            t = teams.setdefault(tnum, {"teamnum": tnum, "nickname": "", "extra": {}})
            t["official_rank"] = rank_val
            t["ranking_score"] = _safe_float(cells[2])
            for h_idx, h_name in enumerate(headers):
                if h_idx >= len(cells):
                    continue
                if "record" in h_name:
                    m_rec = re.match(r"(\d+)-(\d+)-(\d+)", cells[h_idx])
                    if m_rec:
                        t["wins"], t["losses"], t["ties"] = int(m_rec.group(1)), int(m_rec.group(2)), int(m_rec.group(3))
                elif "played" in h_name:
                    t["matches_played"] = _safe_int(cells[h_idx]) or 0

    # 4. Matches from visible-lg rows (skip Practice pm* rows so official schedule stays clean)
    matches: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for row in re.findall(r'<tr[^>]*class="visible-lg"[^>]*>(.*?)</tr>', html, re.S):
        mk_m = re.search(r'/match/(' + re.escape(event_key) + r'_([a-z0-9]+))', row)
        if not mk_m:
            continue
        match_key, suffix = mk_m.group(1), mk_m.group(2)
        if match_key in seen_keys or suffix.startswith("pm"):
            continue
        seen_keys.add(match_key)

        m_qm = re.match(r"^qm(\d+)$", suffix)
        m_el = re.match(r"^(ef|qf|sf|f)(\d+)m(\d+)$", suffix)
        if m_qm:
            comp, set_num, match_num = "qm", 1, int(m_qm.group(1))
        elif m_el:
            comp, set_num, match_num = m_el.group(1), int(m_el.group(2)), int(m_el.group(3))
        else:
            continue

        lbl_m = re.search(r'<div class="match-name">.*?<a[^>]*>(.*?)</a>', row, re.S)
        label = unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", lbl_m.group(1))).strip()) if lbl_m else _format_match_label(comp, set_num, match_num)
        has_video = "glyphicon-play-circle" in row

        red_teams = [int(x) for x in re.findall(r'<td[^>]*class="red[^"]*"[^>]*>.*?data-team="frc(\d+)"', row, re.S)]
        blue_teams = [int(x) for x in re.findall(r'<td[^>]*class="blue[^"]*"[^>]*>.*?data-team="frc(\d+)"', row, re.S)]

        rs_m = re.search(r'<td[^>]*class="redScore[^"]*"[^>]*>(.*?)</td>', row, re.S)
        bs_m = re.search(r'<td[^>]*class="blueScore[^"]*"[^>]*>(.*?)</td>', row, re.S)
        rs_txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", rs_m.group(1))).strip() if rs_m else ""
        bs_txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", bs_m.group(1))).strip() if bs_m else ""
        red_score = _safe_int(rs_txt) if rs_txt.isdigit() else None
        blue_score = _safe_int(bs_txt) if bs_txt.isdigit() else None
        completed = red_score is not None and blue_score is not None
        winner = ""
        if completed:
            winner = "red" if red_score > blue_score else ("blue" if blue_score > red_score else "tie")

        for tn in red_teams + blue_teams:
            teams.setdefault(tn, {"teamnum": tn, "nickname": "", "extra": {}})

        matches.append({
            "match_key": match_key,
            "event_key": event_key,
            "comp_level": comp,
            "set_number": set_num,
            "match_number": match_num,
            "label": label,
            "sort_order": _match_sort_order(comp, set_num, match_num),
            "red_teams": red_teams,
            "blue_teams": blue_teams,
            "red_score": red_score,
            "blue_score": blue_score,
            "red_auto": None,
            "blue_auto": None,
            "red_teleop": None,
            "blue_teleop": None,
            "red_endgame": None,
            "blue_endgame": None,
            "winner": winner,
            "status": "completed" if completed else "upcoming",
            "has_video": has_video,
            "video_key": "",
            "pred_red_score": None,
            "pred_blue_score": None,
            "pred_red_win_prob": None,
            "pred_source": "",
            "predicted_time": None,
            "breakdown": {},
        })

    matches.sort(key=lambda x: x["sort_order"])
    return {
        "event": {
            "event_key": event_key,
            "name": name,
            "year": year,
            "location": location,
            "start_date": "",
            "end_date": "",
        },
        "teams": teams,
        "matches": matches,
        "source": "The Blue Alliance (Public)",
    }


def fetch_match_video_and_breakdown(match_key: str, tba_api_key: str = "") -> dict[str, Any]:
    """Resolve YouTube video ID and official score breakdown for a single match."""
    key = (tba_api_key or os.environ.get("TBA_API_KEY") or "").strip()
    if key:
        try:
            m = _http_get_json(f"{TBA_API_BASE}/match/{match_key}", headers={"X-TBA-Auth-Key": key}, timeout=10.0)
            vid = ""
            for v in (m.get("videos") or []):
                if v.get("type") == "youtube" and v.get("key"):
                    vid = str(v["key"]).strip()
                    break
            sb = m.get("score_breakdown") or {}
            rb = sb.get("red") or {}
            bb = sb.get("blue") or {}
            return {
                "video_key": vid,
                "red_auto": _safe_int(rb.get("autoPoints") or rb.get("totalAutoPoints")),
                "blue_auto": _safe_int(bb.get("autoPoints") or bb.get("totalAutoPoints")),
                "red_teleop": _safe_int(rb.get("teleopPoints") or rb.get("totalTeleopPoints")),
                "blue_teleop": _safe_int(bb.get("teleopPoints") or bb.get("totalTeleopPoints")),
                "red_endgame": _safe_int(rb.get("endGameTowerPoints") or rb.get("endGameBargePoints") or rb.get("endGamePoints")),
                "blue_endgame": _safe_int(bb.get("endGameTowerPoints") or bb.get("endGameBargePoints") or bb.get("endGamePoints")),
                "breakdown": {"red": rb, "blue": bb} if sb else {},
            }
        except Exception:
            pass

    # Keyless fallback: parse public TBA match page
    html = _http_get_text(f"{TBA_WEB_BASE}/match/{match_key}", timeout=12.0)
    vid = ""
    vm = re.search(r'(?:youtube(?:-nocookie)?\.com/embed/|youtube\.com/watch\?v=)([A-Za-z0-9_-]{11})', html)
    if vm:
        vid = vm.group(1)

    rows_out: list[dict[str, str]] = []
    red_auto = blue_auto = red_teleop = blue_teleop = red_endgame = blue_endgame = None
    tables = re.findall(r"<table[^>]*>(.*?)</table>", html, re.S)
    if len(tables) >= 2:
        for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", tables[1], re.S):
            cells = [unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c))).strip()
                     for c in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", tr, re.S)]
            if len(cells) == 3 and cells[1]:
                r_val, metric_lbl, b_val = cells[0], cells[1], cells[2]
                if r_val or b_val:
                    rows_out.append({"label": metric_lbl, "red": r_val, "blue": b_val})
                low = metric_lbl.lower()
                if low in ("total auto", "auto points"):
                    red_auto, blue_auto = _safe_int(r_val), _safe_int(b_val)
                elif low in ("total teleop", "teleop points"):
                    red_teleop, blue_teleop = _safe_int(r_val), _safe_int(b_val)
                elif ("endgame" in low or "barge" in low or "tower" in low) and "point" in low and "auto" not in low:
                    if red_endgame is None:
                        red_endgame, blue_endgame = _safe_int(r_val), _safe_int(b_val)

    return {
        "video_key": vid,
        "red_auto": red_auto,
        "blue_auto": blue_auto,
        "red_teleop": red_teleop,
        "blue_teleop": blue_teleop,
        "red_endgame": red_endgame,
        "blue_endgame": blue_endgame,
        "breakdown": {"rows": rows_out} if rows_out else {},
    }


def prefetch_match_videos(match_keys: list[str], tba_api_key: str = "", max_workers: int = 5) -> dict[str, dict[str, Any]]:
    """Concurrently fetch and return video keys + breakdowns for a small batch of matches."""
    results: dict[str, dict[str, Any]] = {}
    if not match_keys:
        return results

    def _one(mk: str) -> tuple[str, dict[str, Any] | None]:
        try:
            return mk, fetch_match_video_and_breakdown(mk, tba_api_key=tba_api_key)
        except Exception:
            return mk, None

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        for mk, res in pool.map(_one, match_keys):
            if res:
                results[mk] = res
    return results


# Unified sync entrypoint

def sync_event_data(event_key: str, tba_api_key: str = "") -> dict[str, Any]:
    """Fetch complete official event data, merge Statbotics EPA/preds if online, and fill OPR predictions."""
    clean_key = validate_event_key(event_key)
    key = (tba_api_key or os.environ.get("TBA_API_KEY") or "").strip()
    sources: list[str] = []

    bundle: dict[str, Any] | None = None
    if key:
        try:
            bundle = _fetch_tba_api_v3(clean_key, key)
            sources.append("TBA API v3")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                # Fall back to public TBA if key is invalid, while noting it
                bundle = None
            else:
                raise
        except Exception:
            bundle = None

    if bundle is None:
        bundle = _parse_public_tba_event(clean_key)
        sources.append(bundle["source"])

    teams = bundle["teams"]
    matches = bundle["matches"]

    if _enrich_from_statbotics(clean_key, teams, matches):
        sources.append("Statbotics API v3")

    # Fill missing OPRs via pure-Python least-squares from completed qual matches
    computed_oprs = compute_oprs_from_matches(matches)
    for tnum, opr_val in computed_oprs.items():
        if tnum in teams and teams[tnum].get("opr") is None:
            teams[tnum]["opr"] = opr_val

    # Build team rating map (prefer Statbotics EPA, then official/computed OPR)
    ratings: dict[int, float] = {}
    for tnum, t in teams.items():
        r = t.get("epa_total") if t.get("epa_total") is not None else t.get("opr")
        if r is not None:
            ratings[tnum] = float(r)

    if ratings:
        default_rating = sum(ratings.values()) / len(ratings)
        sigma = _calibrate_residual_sigma(matches, ratings, default_rating)
        used_builtin_pred = False
        for m in matches:
            if m.get("pred_red_score") is None or m.get("pred_blue_score") is None:
                pr, pb, rprob = predict_match_from_ratings(m["red_teams"], m["blue_teams"], ratings, default_rating, sigma)
                m["pred_red_score"] = pr
                m["pred_blue_score"] = pb
                m["pred_red_win_prob"] = rprob
                m["pred_source"] = "OPR Model"
                used_builtin_pred = True
        if used_builtin_pred:
            sources.append("OPR Predictor")

    bundle["sources"] = sources
    return bundle
