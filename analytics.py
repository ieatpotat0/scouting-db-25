"""Pure-Python, config-driven FRC scouting analytics engine."""

from __future__ import annotations

import math
from statistics import mean, median, stdev
from typing import Any


def _field_points(fdef: dict[str, Any], value: Any) -> float:
    ftype = fdef.get("type", "int")
    if ftype == "bool":
        return float(fdef.get("points", 0)) if value else 0.0
    if ftype in ("int", "float"):
        try:
            return float(value or 0) * float(fdef.get("points", 0))
        except (TypeError, ValueError):
            return 0.0
    if ftype == "enum":
        pmap = fdef.get("pointsMap", {})
        return float(pmap.get(str(value), 0))
    return 0.0


def score_record(record: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
    """Compute all declarative raw & derived metrics for a single match record."""
    data = record.get("data", {})
    fields = config.get("fields", [])
    field_map = {f["key"]: f for f in fields}

    values: dict[str, Any] = {}
    phase_points: dict[str, float] = {}
    for ph in config.get("phases", []):
        phase_points[ph["key"]] = 0.0

    for fdef in fields:
        key = fdef["key"]
        ftype = fdef.get("type", "int")
        default = fdef.get("default")
        val = data.get(key, default)
        if ftype == "bool":
            val = bool(val)
        elif ftype in ("int", "float"):
            try:
                val = float(val) if ftype == "float" else int(round(float(val or 0)))
            except (TypeError, ValueError):
                val = 0
        elif ftype == "enum":
            val = str(val if val is not None else default or "None")
        values[key] = val

        ph = fdef.get("phase")
        if ph in phase_points:
            phase_points[ph] += _field_points(fdef, val)

    computed: dict[str, float] = {}
    for mdef in config.get("computedMetrics", []):
        mkey = mdef["key"]
        op = mdef.get("op")
        if op == "phase_points":
            computed[mkey] = round(phase_points.get(mdef.get("phase", ""), 0.0), 3)
        elif op == "sum":
            total = 0.0
            for fk in mdef.get("fields", []):
                fv = values.get(fk, 0)
                if isinstance(fv, bool):
                    total += 1.0 if fv else 0.0
                else:
                    try:
                        total += float(fv or 0)
                    except (TypeError, ValueError):
                        pass
            computed[mkey] = round(total, 3)
        elif op == "weighted_sum":
            total = 0.0
            weights = mdef.get("weights", {})
            for fk, w in weights.items():
                fv = values.get(fk, 0)
                if isinstance(fv, bool):
                    total += float(w) if fv else 0.0
                else:
                    try:
                        total += float(fv or 0) * float(w)
                    except (TypeError, ValueError):
                        pass
            computed[mkey] = round(total, 3)
        elif op == "sum_metrics":
            total = 0.0
            for mk in mdef.get("metrics", []):
                total += float(computed.get(mk, 0.0))
            computed[mkey] = round(total, 3)
        else:
            computed[mkey] = 0.0

    # Ensure primary fields exist even if config omits them
    return {
        "id": record["id"],
        "matchnum": record["matchnum"],
        "teamnum": record["teamnum"],
        "color": record["color"],
        "scoutername": record["scoutername"],
        "notes": record["notes"],
        "source_file": record["source_file"],
        "is_outlier": bool(record.get("is_outlier")),
        "outlier_reason": record.get("outlier_reason", ""),
        "imported_at": record.get("imported_at", ""),
        "values": values,
        "computed": computed,
        "phasePoints": {k: round(v, 3) for k, v in phase_points.items()},
    }


def _quantile(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (len(sorted_vals) - 1) * q
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def _summarize_numeric(vals: list[float]) -> dict[str, Any]:
    if not vals:
        return {
            "mean": 0.0,
            "median": 0.0,
            "trimmedMean": 0.0,
            "stdDev": 0.0,
            "min": 0.0,
            "max": 0.0,
            "q1": 0.0,
            "q3": 0.0,
            "iqr": 0.0,
            "last3Mean": 0.0,
            "trendDelta": 0.0,
            "sum": 0.0,
            "values": [],
            "percentile": 50,
        }
    s = sorted(vals)
    avg = mean(vals)
    med = median(vals)
    trimmed = mean(s[1:-1]) if len(s) >= 4 else avg
    sd = stdev(vals) if len(vals) >= 2 else 0.0
    q1 = _quantile(s, 0.25)
    q3 = _quantile(s, 0.75)

    # Trend: last 3 matches vs overall mean (or last match vs earlier when n == 2 or 3)
    if len(vals) >= 4:
        recent = mean(vals[-3:])
    elif len(vals) >= 2:
        recent = vals[-1]
    else:
        recent = avg
    trend = recent - avg if len(vals) >= 2 else 0.0

    return {
        "mean": round(avg, 2),
        "median": round(med, 2),
        "trimmedMean": round(trimmed, 2),
        "stdDev": round(sd, 2),
        "min": round(s[0], 2),
        "max": round(s[-1], 2),
        "q1": round(q1, 2),
        "q3": round(q3, 2),
        "iqr": round(q3 - q1, 2),
        "last3Mean": round(recent, 2),
        "trendDelta": round(trend, 2),
        "sum": round(sum(vals), 2),
        "values": [round(v, 2) for v in vals],
        "percentile": 50,
    }


def _assign_percentiles(values_by_team: dict[int, float]) -> dict[int, int]:
    """Compute mid-rank percentile (0..100) across teams."""
    n = len(values_by_team)
    if n == 0:
        return {}
    if n == 1:
        team = next(iter(values_by_team))
        return {team: 100}

    sorted_vals = sorted(values_by_team.values())
    pct_map: dict[int, int] = {}
    for team, val in values_by_team.items():
        below = sum(1 for x in sorted_vals if x < val)
        equal = sum(1 for x in sorted_vals if x == val)
        rank = (below + 0.5 * (equal - 1)) / (n - 1)
        pct_map[team] = int(round(rank * 100))
    return pct_map


def build_metrics_catalog(config: dict[str, Any]) -> list[dict[str, Any]]:
    """Unified list of all numeric, boolean, and enum metrics for UI pickers/tables."""
    catalog: list[dict[str, Any]] = []
    for m in config.get("computedMetrics", []):
        catalog.append({
            "key": m["key"],
            "label": m["label"],
            "shortLabel": m.get("shortLabel", m["label"]),
            "category": m.get("category", "Computed"),
            "kind": "numeric",
            "source": "computed",
        })
    for f in config.get("fields", []):
        ftype = f.get("type", "int")
        if ftype in ("int", "float"):
            kind = "numeric"
        elif ftype == "bool":
            kind = "bool"
        elif ftype == "enum":
            kind = "enum"
        else:
            continue
        catalog.append({
            "key": f["key"],
            "label": f["label"],
            "shortLabel": f.get("shortLabel", f["label"]),
            "category": f.get("phase", "Fields").capitalize(),
            "kind": kind,
            "source": "field",
            "points": f.get("points", 0),
            "enumValues": f.get("enumValues"),
            "noneValue": f.get("noneValue", "None"),
            "showInTable": f.get("showInTable", True),
        })
    return catalog


def compute_overview(
    records: list[dict[str, Any]],
    config: dict[str, Any],
    team_meta: dict[int, dict[str, Any]] | None = None,
    exclude_outliers: bool = False,
) -> dict[str, Any]:
    """Compute complete event KPIs, team summaries, percentiles, and catalog."""
    team_meta = team_meta or {}
    catalog = build_metrics_catalog(config)
    primary_metric = config.get("primaryMetric", "total_points")
    primary_enum = config.get("primaryEnumField", "endgame")
    phase_defs = config.get("phases", [])

    scored_all = [score_record(r, config) for r in records]
    by_team_all: dict[int, list[dict[str, Any]]] = {}
    for rec in scored_all:
        by_team_all.setdefault(rec["teamnum"], []).append(rec)

    numeric_keys = [m["key"] for m in catalog if m["kind"] == "numeric"]
    bool_keys = [m["key"] for m in catalog if m["kind"] == "bool"]
    enum_defs = {f["key"]: f for f in config.get("fields", []) if f.get("type") == "enum"}

    team_summaries: list[dict[str, Any]] = []
    for teamnum in sorted(by_team_all.keys()):
        all_rows = sorted(by_team_all[teamnum], key=lambda r: (r["matchnum"], r["id"]))
        active_rows = [r for r in all_rows if not r["is_outlier"]] if exclude_outliers else all_rows
        if not active_rows:
            active_rows = all_rows  # Avoid division-by-zero if every match of a team is flagged

        stats: dict[str, Any] = {}
        for nk in numeric_keys:
            vals = [
                float(r["computed"][nk]) if nk in r["computed"] else float(r["values"].get(nk, 0) or 0)
                for r in active_rows
            ]
            stats[nk] = _summarize_numeric(vals)

        rates: dict[str, Any] = {}
        for bk in bool_keys:
            hits = sum(1 for r in active_rows if bool(r["values"].get(bk, False)))
            total = len(active_rows)
            rates[bk] = {
                "count": hits,
                "total": total,
                "rate": round(hits / total, 4) if total else 0.0,
                "percent": round((hits / total) * 100, 1) if total else 0.0,
                "percentile": 50,
            }

        enums: dict[str, Any] = {}
        for ek, edef in enum_defs.items():
            evals = edef.get("enumValues", [])
            none_val = edef.get("noneValue", "None")
            counts = {ev: 0 for ev in evals}
            for r in active_rows:
                val = str(r["values"].get(ek, none_val))
                counts[val] = counts.get(val, 0) + 1
            total = len(active_rows)
            success_count = sum(c for k, c in counts.items() if k != none_val)
            top_val = max(counts.items(), key=lambda kv: (kv[1], kv[0] != none_val))[0] if counts else none_val
            enums[ek] = {
                "counts": counts,
                "rates": {k: round((v / total) * 100, 1) if total else 0.0 for k, v in counts.items()},
                "successRate": round((success_count / total) * 100, 1) if total else 0.0,
                "topValue": top_val,
                "total": total,
            }

        # Phase average points
        phase_avg: dict[str, float] = {}
        phase_total_sum = 0.0
        for ph in phase_defs:
            pk = ph["key"]
            pv = mean([r["phasePoints"].get(pk, 0.0) for r in active_rows]) if active_rows else 0.0
            phase_avg[pk] = round(pv, 2)
            phase_total_sum += max(0.0, pv)
        phase_share = {
            ph["key"]: round((phase_avg[ph["key"]] / phase_total_sum) * 100, 1) if phase_total_sum > 0 else 0.0
            for ph in phase_defs
        }

        primary_stats = stats.get(primary_metric, _summarize_numeric([]))
        p_mean = primary_stats["mean"]
        p_std = primary_stats["stdDev"]
        if len(active_rows) >= 2 and p_mean > 0:
            cv = p_std / p_mean
            consistency = max(0, min(100, int(round(100 - cv * 85))))
        elif len(active_rows) == 1:
            consistency = 50  # Insufficient sample
        else:
            consistency = 0

        zero_matches = sum(
            1 for r in active_rows
            if float(r["computed"].get(primary_metric, r["values"].get(primary_metric, 0)) or 0) <= 0
        )

        # Latest non-empty note snippet
        latest_note = ""
        for r in reversed(all_rows):
            if r["notes"].strip():
                latest_note = r["notes"].strip()
                break

        meta = team_meta.get(teamnum, {
            "nickname": "",
            "tier": "",
            "tags": [],
            "pitNotes": "",
        })

        team_summaries.append({
            "teamnum": teamnum,
            "nickname": meta.get("nickname", ""),
            "tier": meta.get("tier", ""),
            "tags": meta.get("tags", []),
            "pitNotes": meta.get("pitNotes", ""),
            "matches": len(all_rows),
            "activeMatches": len(active_rows),
            "outliers": sum(1 for r in all_rows if r["is_outlier"]),
            "zeroMatches": zero_matches,
            "primaryMean": p_mean,
            "primaryMedian": primary_stats["median"],
            "primaryTrimmed": primary_stats["trimmedMean"],
            "primaryStdDev": p_std,
            "primaryMin": primary_stats["min"],
            "primaryMax": primary_stats["max"],
            "trendDelta": primary_stats["trendDelta"],
            "consistency": consistency,
            "phaseAvg": phase_avg,
            "phaseShare": phase_share,
            "stats": stats,
            "rates": rates,
            "enums": enums,
            "latestNote": latest_note,
            "matchesWithNotes": sum(1 for r in all_rows if r["notes"].strip()),
            "matchHistory": all_rows,
        })

    # Assign event-wide percentiles for every numeric & boolean metric
    for nk in numeric_keys:
        p_map = _assign_percentiles({t["teamnum"]: t["stats"][nk]["mean"] for t in team_summaries})
        for t in team_summaries:
            t["stats"][nk]["percentile"] = p_map.get(t["teamnum"], 50)

    for bk in bool_keys:
        p_map = _assign_percentiles({t["teamnum"]: t["rates"][bk]["rate"] for t in team_summaries})
        for t in team_summaries:
            t["rates"][bk]["percentile"] = p_map.get(t["teamnum"], 50)

    # Sort descending by primary metric mean and assign event rank
    team_summaries.sort(key=lambda t: (-t["primaryMean"], -t["primaryMedian"], t["teamnum"]))
    for rank, t in enumerate(team_summaries, start=1):
        t["eventRank"] = rank

    # Event-level KPIs
    active_all = [r for r in scored_all if not r["is_outlier"]] if exclude_outliers else scored_all
    unique_matches = len({r["matchnum"] for r in scored_all})
    all_primary_vals = [
        float(r["computed"].get(primary_metric, r["values"].get(primary_metric, 0)) or 0)
        for r in active_all
    ]
    top_match = None
    if active_all:
        best = max(
            active_all,
            key=lambda r: float(r["computed"].get(primary_metric, r["values"].get(primary_metric, 0)) or 0),
        )
        top_match = {
            "teamnum": best["teamnum"],
            "matchnum": best["matchnum"],
            "score": round(float(best["computed"].get(primary_metric, 0)), 2),
        }

    event_averages = {}
    for nk in numeric_keys:
        vals = [t["stats"][nk]["mean"] for t in team_summaries]
        event_averages[nk] = round(mean(vals), 2) if vals else 0.0

    # Include matchHistory for instant sparklines and team drilldowns without extra fetches
    return {
        "kpis": {
            "teamCount": len(team_summaries),
            "recordCount": len(scored_all),
            "uniqueMatches": unique_matches,
            "avgScore": round(mean(all_primary_vals), 1) if all_primary_vals else 0.0,
            "medianScore": round(median(all_primary_vals), 1) if all_primary_vals else 0.0,
            "outlierCount": sum(1 for r in scored_all if r["is_outlier"]),
            "singleMatchTeams": sum(1 for t in team_summaries if t["matches"] == 1),
            "zeroMatchCount": sum(
                1 for r in scored_all
                if float(r["computed"].get(primary_metric, 0) or 0) <= 0
            ),
            "topMatch": top_match,
        },
        "primaryMetric": primary_metric,
        "primaryEnumField": primary_enum,
        "eventAverages": event_averages,
        "catalog": catalog,
        "teams": team_summaries,
        "excludeOutliers": exclude_outliers,
    }


def compute_matchup(
    red_teams: list[int],
    blue_teams: list[int],
    overview: dict[str, Any],
    config: dict[str, Any],
) -> dict[str, Any]:
    """Compute expected alliance totals and win probability from scouted team distributions."""
    by_team = {t["teamnum"]: t for t in overview.get("teams", [])}
    phases = config.get("phases", [])
    bool_fields = [f for f in config.get("fields", []) if f.get("type") == "bool"]
    primary_enum = config.get("primaryEnumField", "endgame")

    def summarize_alliance(team_nums: list[int]) -> dict[str, Any]:
        selected = [by_team[tn] for tn in team_nums if tn in by_team]
        total_mean = sum(t["primaryMean"] for t in selected)
        total_median = sum(t["primaryMedian"] for t in selected)
        total_var = sum((t["primaryStdDev"] ** 2) for t in selected)
        # Fallback variance for 1-match teams so probabilities aren't artificially 100%
        for t in selected:
            if t["activeMatches"] < 2:
                total_var += max(6.0, t["primaryMean"] * 0.25) ** 2

        phase_totals = {
            ph["key"]: round(sum(t["phaseAvg"].get(ph["key"], 0.0) for t in selected), 1)
            for ph in phases
        }
        roles = {}
        for bf in bool_fields:
            bk = bf["key"]
            max_rate = max((t["rates"].get(bk, {}).get("percent", 0.0) for t in selected), default=0.0)
            roles[bk] = {
                "label": bf["label"],
                "maxPercent": round(max_rate, 1),
                "covered": max_rate >= 50.0,
            }
        endgame_reliability = (
            round(mean([t["enums"].get(primary_enum, {}).get("successRate", 0.0) for t in selected]), 1)
            if selected and primary_enum
            else 0.0
        )
        warnings = []
        low_sample = [t["teamnum"] for t in selected if t["activeMatches"] < 2]
        if low_sample:
            warnings.append(f"Low sample (<2 matches): {', '.join(str(x) for x in low_sample)}")
        zero_risk = [t["teamnum"] for t in selected if t["zeroMatches"] > 0]
        if zero_risk:
            warnings.append(f"Has zero-score match: {', '.join(str(x) for x in zero_risk)}")

        return {
            "teams": [
                {
                    "teamnum": t["teamnum"],
                    "nickname": t["nickname"],
                    "matches": t["activeMatches"],
                    "expected": t["primaryMean"],
                    "stdDev": t["primaryStdDev"],
                    "phaseAvg": t["phaseAvg"],
                    "latestNote": t["latestNote"],
                    "endgameSuccess": t["enums"].get(primary_enum, {}).get("successRate", 0.0),
                }
                for t in selected
            ],
            "expectedTotal": round(total_mean, 1),
            "medianTotal": round(total_median, 1),
            "stdDev": round(math.sqrt(total_var), 1),
            "phaseTotals": phase_totals,
            "roles": roles,
            "endgameReliability": endgame_reliability,
            "warnings": warnings,
        }

    red = summarize_alliance(red_teams)
    blue = summarize_alliance(blue_teams)

    diff = red["expectedTotal"] - blue["expectedTotal"]
    combined_sd = math.sqrt(red["stdDev"] ** 2 + blue["stdDev"] ** 2)
    if not red["teams"] and not blue["teams"]:
        red_win_prob = 50.0
    elif not blue["teams"]:
        red_win_prob = 99.0 if red["teams"] else 50.0
    elif not red["teams"]:
        red_win_prob = 1.0
    elif combined_sd <= 0.01:
        red_win_prob = 50.0 if abs(diff) < 0.01 else (99.0 if diff > 0 else 1.0)
    else:
        z = diff / combined_sd
        prob = 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))
        red_win_prob = round(max(1.0, min(99.0, prob * 100.0)), 1)

    return {
        "red": red,
        "blue": blue,
        "expectedMargin": round(diff, 1),
        "redWinProb": red_win_prob,
        "blueWinProb": round(100.0 - red_win_prob, 1),
    }


def compute_data_health(
    records: list[dict[str, Any]],
    config: dict[str, Any],
) -> dict[str, Any]:
    """Audit scouter coverage, outliers, zero-score matches, and sparse teams."""
    primary_metric = config.get("primaryMetric", "total_points")
    scored = [score_record(r, config) for r in records]

    scouter_map: dict[str, dict[str, Any]] = {}
    zero_records = []
    outliers = []
    team_counts: dict[int, int] = {}

    for rec in scored:
        name = rec["scoutername"] or "Unknown"
        entry = scouter_map.setdefault(name, {
            "scouter": name,
            "entries": 0,
            "notesCount": 0,
            "totalNoteChars": 0,
            "matches": set(),
            "outliers": 0,
        })
        entry["entries"] += 1
        entry["matches"].add(rec["matchnum"])
        note_len = len(rec["notes"].strip())
        if note_len > 0:
            entry["notesCount"] += 1
            entry["totalNoteChars"] += note_len
        if rec["is_outlier"]:
            entry["outliers"] += 1
            outliers.append({
                "id": rec["id"],
                "matchnum": rec["matchnum"],
                "teamnum": rec["teamnum"],
                "scoutername": name,
                "reason": rec["outlier_reason"],
                "score": rec["computed"].get(primary_metric, 0),
                "notes": rec["notes"],
            })

        score_val = float(rec["computed"].get(primary_metric, 0) or 0)
        if score_val <= 0:
            zero_records.append({
                "id": rec["id"],
                "matchnum": rec["matchnum"],
                "teamnum": rec["teamnum"],
                "scoutername": name,
                "is_outlier": rec["is_outlier"],
                "notes": rec["notes"],
            })

        team_counts[rec["teamnum"]] = team_counts.get(rec["teamnum"], 0) + 1

    scouters = []
    for entry in scouter_map.values():
        scouters.append({
            "scouter": entry["scouter"],
            "entries": entry["entries"],
            "uniqueMatches": len(entry["matches"]),
            "notesRate": round((entry["notesCount"] / entry["entries"]) * 100, 1) if entry["entries"] else 0.0,
            "avgNoteLen": round(entry["totalNoteChars"] / entry["notesCount"], 0) if entry["notesCount"] else 0,
            "outliers": entry["outliers"],
        })
    scouters.sort(key=lambda s: (-s["entries"], s["scouter"].lower()))

    low_sample_teams = sorted(t for t, c in team_counts.items() if c < 2)
    notes_present = sum(1 for r in scored if r["notes"].strip())

    return {
        "totalRecords": len(scored),
        "notesCoverage": round((notes_present / len(scored)) * 100, 1) if scored else 0.0,
        "scouters": scouters,
        "zeroRecords": zero_records,
        "outliers": outliers,
        "lowSampleTeams": low_sample_teams,
    }


def compute_strategy_matchup(
    red_teams: list[int],
    blue_teams: list[int],
    overview: dict[str, Any],
    config: dict[str, Any],
    official_teams: dict[int, dict[str, Any]] | None = None,
    my_team: int | None = None,
) -> dict[str, Any]:
    """Build a 3v3 pre-match numeric comparison combining official API and scouted data."""
    official_teams = official_teams or {}
    by_team = {t["teamnum"]: t for t in overview.get("teams", [])}
    phases = config.get("phases", [])
    primary_enum = config.get("primaryEnumField", "endgame")
    primary_key = config.get("primaryMetric", "total_points")

    def _off_rating(off: dict[str, Any] | None) -> float | None:
        if not off:
            return None
        if off.get("epaTotal") is not None:
            return float(off["epaTotal"])
        if off.get("opr") is not None:
            return float(off["opr"])
        return None

    def build_alliance(team_nums: list[int], side: str) -> dict[str, Any]:
        robots = []
        opr_sum = 0.0
        opr_count = 0
        dpr_sum = 0.0
        ccwm_sum = 0.0
        ccwm_count = 0
        scout_sum = 0.0
        scout_last3_sum = 0.0
        scout_var = 0.0
        scout_count = 0
        endgame_rates: list[float] = []
        phase_scout = {ph["key"]: 0.0 for ph in phases}
        phase_opr = {"auto": 0.0, "teleop": 0.0, "endgame": 0.0}
        phase_opr_has = False

        for tn in team_nums:
            sc = by_team.get(tn)
            off = official_teams.get(tn)
            r_val = _off_rating(off)
            if r_val is not None:
                opr_sum += r_val
                opr_count += 1
            if off and off.get("dpr") is not None:
                dpr_sum += float(off["dpr"])
            if off and off.get("ccwm") is not None:
                ccwm_sum += float(off["ccwm"])
                ccwm_count += 1
            if off and (off.get("autoOpr") is not None or off.get("teleopOpr") is not None):
                phase_opr_has = True
                phase_opr["auto"] += float(off.get("autoOpr") or 0.0)
                phase_opr["teleop"] += float(off.get("teleopOpr") or 0.0)
                phase_opr["endgame"] += float(off.get("endgameOpr") or 0.0)

            sc_avg = sc["primaryMean"] if sc else None
            sc_l3 = sc["stats"].get(primary_key, {}).get("last3Mean") if sc else None
            sc_sd = sc["primaryStdDev"] if sc else 0.0
            eg_rate = sc["enums"].get(primary_enum, {}).get("successRate", 0.0) if sc else None
            if eg_rate is not None:
                endgame_rates.append(float(eg_rate))
            if sc is not None:
                scout_sum += sc_avg
                scout_last3_sum += float(sc_l3 if sc_l3 is not None else sc_avg)
                scout_count += 1
                if sc["activeMatches"] >= 2:
                    scout_var += sc_sd ** 2
                else:
                    scout_var += max(6.0, sc_avg * 0.25) ** 2
                for ph in phases:
                    phase_scout[ph["key"]] += float(sc["phaseAvg"].get(ph["key"], 0.0))

            robots.append({
                "teamnum": tn,
                "side": side,
                "isMyTeam": bool(my_team and tn == my_team),
                "nickname": (sc["nickname"] if sc and sc.get("nickname") else (off["nickname"] if off else "")),
                "officialRank": off.get("officialRank") if off else None,
                "record": off.get("record", "") if off else "",
                "opr": round(r_val, 1) if r_val is not None else None,
                "dpr": round(float(off["dpr"]), 1) if (off and off.get("dpr") is not None) else None,
                "ccwm": round(float(off["ccwm"]), 1) if (off and off.get("ccwm") is not None) else None,
                "scoutMatches": sc["activeMatches"] if sc else 0,
                "scoutAvg": round(sc_avg, 1) if sc_avg is not None else None,
                "scoutLast3": round(float(sc_l3), 1) if sc_l3 is not None else None,
                "scoutMax": round(sc["primaryMax"], 0) if sc else None,
                "scoutMin": round(sc["primaryMin"], 0) if sc else None,
                "stdDev": round(sc_sd, 1) if sc else None,
                "consistency": sc["consistency"] if sc else None,
                "trendDelta": sc["trendDelta"] if sc else 0.0,
                "phaseAvg": sc["phaseAvg"] if sc else {},
                "endgameRate": eg_rate,
                "endgameTop": sc["enums"].get(primary_enum, {}).get("topValue", "None") if sc else None,
                "tier": sc["tier"] if sc else "",
                "tags": sc["tags"] if sc else [],
                "pitNotes": sc["pitNotes"] if sc else "",
                "latestNote": sc["latestNote"] if sc else "",
                "outliers": sc["outliers"] if sc else 0,
                "zeroMatches": sc["zeroMatches"] if sc else 0,
            })

        top_bot = None
        top_share = None
        scored_bots = [r for r in robots if (r["opr"] is not None or r["scoutAvg"] is not None)]
        if scored_bots:
            top_bot = max(scored_bots, key=lambda r: r["opr"] if r["opr"] is not None else (r["scoutAvg"] or 0.0))
            tot_ref = opr_sum if (top_bot["opr"] is not None and opr_sum > 0) else scout_sum
            bot_ref = top_bot["opr"] if top_bot["opr"] is not None else (top_bot["scoutAvg"] or 0.0)
            top_share = round((bot_ref / tot_ref) * 100) if tot_ref > 0 else 0

        return {
            "side": side,
            "robots": robots,
            "oprTotal": round(opr_sum, 1) if opr_count else None,
            "oprCount": opr_count,
            "dprTotal": round(dpr_sum, 1) if ccwm_count else None,
            "ccwmTotal": round(ccwm_sum, 1) if ccwm_count else None,
            "scoutTotal": round(scout_sum, 1) if scout_count else None,
            "scoutLast3Total": round(scout_last3_sum, 1) if scout_count else None,
            "scoutStdDev": round(math.sqrt(scout_var), 1) if scout_count else 0.0,
            "scoutCount": scout_count,
            "avgEndgameRate": round(sum(endgame_rates) / len(endgame_rates), 0) if endgame_rates else None,
            "topScorer": {"teamnum": top_bot["teamnum"], "opr": top_bot["opr"], "sharePct": top_share} if top_bot else None,
            "phaseScout": {k: round(v, 1) for k, v in phase_scout.items()},
            "phaseOpr": {k: round(v, 1) for k, v in phase_opr.items()} if phase_opr_has else None,
        }

    red = build_alliance(red_teams, "red")
    blue = build_alliance(blue_teams, "blue")

    def _win_prob(r_val: float | None, b_val: float | None, spread: float) -> float:
        if r_val is None or b_val is None:
            return 50.0
        diff = r_val - b_val
        s = max(12.0, spread)
        prob = 0.5 * (1.0 + math.erf(diff / (math.sqrt(2.0) * s)))
        return round(max(1.0, min(99.0, prob * 100.0)), 1)

    opr_spread = max(22.0, ((red["oprTotal"] or 100.0) + (blue["oprTotal"] or 100.0)) * 0.14)
    opr_rprob = _win_prob(red["oprTotal"], blue["oprTotal"], opr_spread)
    opr_proj = {
        "redTotal": red["oprTotal"],
        "blueTotal": blue["oprTotal"],
        "margin": round((red["oprTotal"] or 0.0) - (blue["oprTotal"] or 0.0), 1) if (red["oprTotal"] is not None and blue["oprTotal"] is not None) else None,
        "redWinProb": opr_rprob,
        "blueWinProb": round(100.0 - opr_rprob, 1),
    }

    scout_sd = math.sqrt((red["scoutStdDev"] ** 2) + (blue["scoutStdDev"] ** 2))
    scout_rprob = _win_prob(red["scoutTotal"], blue["scoutTotal"], max(10.0, scout_sd))
    scout_proj = {
        "redTotal": red["scoutTotal"],
        "blueTotal": blue["scoutTotal"],
        "margin": round((red["scoutTotal"] or 0.0) - (blue["scoutTotal"] or 0.0), 1) if (red["scoutTotal"] is not None and blue["scoutTotal"] is not None) else None,
        "redWinProb": scout_rprob,
        "blueWinProb": round(100.0 - scout_rprob, 1),
        "coverage": red["scoutCount"] + blue["scoutCount"],
    }

    if red["oprCount"] == 3 and blue["oprCount"] == 3:
        blended_rprob = round(0.75 * opr_rprob + 0.25 * scout_rprob, 1) if scout_proj["coverage"] >= 5 else opr_rprob
    elif scout_proj["coverage"] > 0:
        blended_rprob = scout_rprob
    else:
        blended_rprob = 50.0

    phase_battle = []
    for ph in phases:
        pk = ph["key"]
        use_opr = bool(
            red["phaseOpr"]
            and blue["phaseOpr"]
            and pk in red["phaseOpr"]
            and (red["phaseOpr"][pk] > 0 or blue["phaseOpr"][pk] > 0)
        )
        rv = red["phaseOpr"][pk] if use_opr else red["phaseScout"].get(pk, 0.0)
        bv = blue["phaseOpr"][pk] if use_opr else blue["phaseScout"].get(pk, 0.0)
        phase_battle.append({
            "key": pk,
            "label": ph["label"],
            "source": "API OPR" if use_opr else "Scouted",
            "red": round(rv, 1),
            "blue": round(bv, 1),
            "delta": round(rv - bv, 1),
            "scoutRed": red["phaseScout"].get(pk, 0.0),
            "scoutBlue": blue["phaseScout"].get(pk, 0.0),
        })
    if red["ccwmTotal"] is not None and blue["ccwmTotal"] is not None:
        phase_battle.append({
            "key": "ccwm",
            "label": "CCWM",
            "source": "API",
            "red": red["ccwmTotal"],
            "blue": blue["ccwmTotal"],
            "delta": round(red["ccwmTotal"] - blue["ccwmTotal"], 1),
        })

    my_side = "red" if (my_team and my_team in red_teams) else ("blue" if (my_team and my_team in blue_teams) else None)

    # Pure numeric side-by-side summary rows for alliance comparison
    def _fmt_top(info: dict[str, Any] | None) -> str:
        if not info:
            return "—"
        return f"#{info['teamnum']} ({info['sharePct']}%)"

    comparison_rows = [
        {
            "label": "API OPR Total",
            "red": f"{red['oprTotal']:.1f}" if red["oprTotal"] is not None else "—",
            "blue": f"{blue['oprTotal']:.1f}" if blue["oprTotal"] is not None else "—",
            "delta": opr_proj["margin"],
        },
        {
            "label": "Scouted Avg",
            "red": f"{red['scoutTotal']:.1f} ({red['scoutCount']}/3)" if red["scoutTotal"] is not None else "0/3",
            "blue": f"{blue['scoutTotal']:.1f} ({blue['scoutCount']}/3)" if blue["scoutTotal"] is not None else "0/3",
            "delta": scout_proj["margin"],
        },
        {
            "label": "Last 3 Avg",
            "red": f"{red['scoutLast3Total']:.1f}" if red["scoutCount"] else "—",
            "blue": f"{blue['scoutLast3Total']:.1f}" if blue["scoutCount"] else "—",
            "delta": round(red["scoutLast3Total"] - blue["scoutLast3Total"], 1) if (red["scoutCount"] and blue["scoutCount"]) else None,
        },
        {
            "label": "CCWM Total",
            "red": f"{red['ccwmTotal']:+.1f}" if red["ccwmTotal"] is not None else "—",
            "blue": f"{blue['ccwmTotal']:+.1f}" if blue["ccwmTotal"] is not None else "—",
            "delta": round(red["ccwmTotal"] - blue["ccwmTotal"], 1) if (red["ccwmTotal"] is not None and blue["ccwmTotal"] is not None) else None,
        },
        {
            "label": "Top Robot Share",
            "red": _fmt_top(red["topScorer"]),
            "blue": _fmt_top(blue["topScorer"]),
            "delta": None,
        },
        {
            "label": "Endgame Rate",
            "red": f"{red['avgEndgameRate']:.0f}%" if red["avgEndgameRate"] is not None else "—",
            "blue": f"{blue['avgEndgameRate']:.0f}%" if blue["avgEndgameRate"] is not None else "—",
            "delta": round(red["avgEndgameRate"] - blue["avgEndgameRate"], 0) if (red["avgEndgameRate"] is not None and blue["avgEndgameRate"] is not None) else None,
        },
    ]

    return {
        "myTeam": my_team,
        "mySide": my_side,
        "red": red,
        "blue": blue,
        "oprProjection": opr_proj,
        "scoutProjection": scout_proj,
        "blendedRedWinProb": blended_rprob,
        "blendedBlueWinProb": round(100.0 - blended_rprob, 1),
        "phaseBattle": phase_battle,
        "comparisonRows": comparison_rows,
    }


def compute_partner_synergy(
    my_team: int | None,
    overview: dict[str, Any],
    config: dict[str, Any],
    official_teams: dict[int, dict[str, Any]] | None = None,
    pick_lists: list[dict[str, Any]] | None = None,
    mode: str = "first",
) -> dict[str, Any]:
    """Rank alliance partner candidates for a target captain team in 1st-pick or 2nd-pick mode."""
    official_teams = official_teams or {}
    pick_lists = pick_lists or []
    by_team = {t["teamnum"]: t for t in overview.get("teams", [])}
    primary_enum = config.get("primaryEnumField", "endgame")
    primary_key = config.get("primaryMetric", "total_points")

    picked_set: set[int] = set()
    in_pick_set: set[int] = set()
    for pl in pick_lists:
        for item in pl.get("items", []):
            in_pick_set.add(int(item["teamnum"]))
            if item.get("picked"):
                picked_set.add(int(item["teamnum"]))

    all_nums = sorted(set(by_team.keys()) | set(official_teams.keys()))
    if not all_nums:
        return {"myTeam": my_team, "mode": mode, "myProfile": None, "candidates": []}

    # Default captain team to #1 ranked official team or top scouted team when unspecified
    if my_team is None or my_team not in set(all_nums):
        ranked_off = sorted(
            [t for t in official_teams.values() if t.get("officialRank") is not None],
            key=lambda t: t["officialRank"],
        )
        if ranked_off:
            my_team = int(ranked_off[0]["teamnum"])
        elif overview.get("teams"):
            my_team = int(overview["teams"][0]["teamnum"])
        else:
            my_team = all_nums[0]

    opr_map: dict[int, float] = {}
    ccwm_map: dict[int, float] = {}
    scout_map: dict[int, float] = {}
    auto_map: dict[int, float] = {}
    tele_map: dict[int, float] = {}
    end_map: dict[int, float] = {}

    for tn in all_nums:
        off = official_teams.get(tn)
        sc = by_team.get(tn)
        if off:
            rv = off.get("epaTotal") if off.get("epaTotal") is not None else off.get("opr")
            if rv is not None:
                opr_map[tn] = float(rv)
            if off.get("ccwm") is not None:
                ccwm_map[tn] = float(off["ccwm"])
        if sc:
            scout_map[tn] = float(sc["primaryMean"])
            auto_map[tn] = float(sc["phaseAvg"].get("auto", 0.0))
            tele_map[tn] = float(sc["phaseAvg"].get("teleop", 0.0))
            end_map[tn] = float(sc["phaseAvg"].get("endgame", 0.0))
        elif off:
            if off.get("autoOpr") is not None:
                auto_map[tn] = float(off["autoOpr"])
            if off.get("teleopOpr") is not None:
                tele_map[tn] = float(off["teleopOpr"])
            if off.get("endgameOpr") is not None:
                end_map[tn] = float(off["endgameOpr"])

    opr_pct = _assign_percentiles(opr_map)
    ccwm_pct = _assign_percentiles(ccwm_map)
    scout_pct = _assign_percentiles(scout_map)
    auto_pct = _assign_percentiles(auto_map)
    tele_pct = _assign_percentiles(tele_map)
    end_pct = _assign_percentiles(end_map)

    my_sc = by_team.get(my_team)
    my_off = official_teams.get(my_team)
    my_auto_p = auto_pct.get(my_team, 50)
    my_tele_p = tele_pct.get(my_team, 50)
    my_end_p = end_pct.get(my_team, 50)
    need_weights = {
        "auto": max(0.15, (110 - my_auto_p) / 100.0),
        "teleop": max(0.15, (110 - my_tele_p) / 100.0),
        "endgame": max(0.15, (110 - my_end_p) / 100.0),
    }
    nw_sum = sum(need_weights.values())
    need_weights = {k: v / nw_sum for k, v in need_weights.items()}

    my_opr = opr_map.get(my_team)
    my_scout = scout_map.get(my_team)
    my_profile = {
        "teamnum": my_team,
        "nickname": (my_sc["nickname"] if my_sc and my_sc.get("nickname") else (my_off["nickname"] if my_off else "")),
        "officialRank": my_off.get("officialRank") if my_off else None,
        "record": my_off.get("record", "") if my_off else "",
        "opr": round(my_opr, 1) if my_opr is not None else None,
        "ccwm": round(ccwm_map[my_team], 1) if my_team in ccwm_map else None,
        "scoutAvg": round(my_scout, 1) if my_scout is not None else None,
        "autoPct": my_auto_p,
        "telePct": my_tele_p,
        "endPct": my_end_p,
    }

    candidates = []
    for tn in all_nums:
        if tn == my_team:
            continue
        sc = by_team.get(tn)
        off = official_teams.get(tn)
        op = opr_pct.get(tn, scout_pct.get(tn, 35))
        sp = scout_pct.get(tn, op)
        cp = ccwm_pct.get(tn, op)
        ap = auto_pct.get(tn, op)
        tp = tele_pct.get(tn, op)
        ep = end_pct.get(tn, 45)
        cons = sc["consistency"] if (sc and sc["activeMatches"] >= 2) else 55
        eg_rate = sc["enums"].get(primary_enum, {}).get("successRate", 0.0) if sc else None
        last3 = sc["stats"].get(primary_key, {}).get("last3Mean") if sc else None
        trend = sc["trendDelta"] if sc else 0.0

        comp_fit = need_weights["auto"] * ap + need_weights["teleop"] * tp + need_weights["endgame"] * ep
        if mode == "second":
            score = 0.34 * comp_fit + 0.26 * cp + 0.22 * cons + 0.18 * (0.5 * op + 0.5 * sp)
            if eg_rate is not None and eg_rate >= 75:
                score += 4.0
        else:
            score = 0.44 * op + 0.28 * sp + 0.16 * comp_fit + 0.12 * (0.6 * cp + 0.4 * cons)
            if trend >= 6.0:
                score += 3.0

        tier = sc["tier"] if sc else ""
        tags = sc["tags"] if sc else []
        if tier == "DNP":
            score = max(0.0, score - 35.0)

        c_opr = opr_map.get(tn)
        c_scout = scout_map.get(tn)
        candidates.append({
            "teamnum": tn,
            "nickname": (sc["nickname"] if sc and sc.get("nickname") else (off["nickname"] if off else "")),
            "officialRank": off.get("officialRank") if off else None,
            "record": off.get("record", "") if off else "",
            "opr": round(c_opr, 1) if c_opr is not None else None,
            "dpr": round(float(off["dpr"]), 1) if (off and off.get("dpr") is not None) else None,
            "ccwm": round(ccwm_map[tn], 1) if tn in ccwm_map else None,
            "scoutAvg": round(c_scout, 1) if c_scout is not None else None,
            "scoutLast3": round(float(last3), 1) if last3 is not None else None,
            "autoAvg": round(auto_map[tn], 1) if tn in auto_map else None,
            "teleAvg": round(tele_map[tn], 1) if tn in tele_map else None,
            "endAvg": round(end_map[tn], 1) if tn in end_map else None,
            "scoutMatches": sc["activeMatches"] if sc else 0,
            "consistency": sc["consistency"] if sc else None,
            "endgameRate": round(eg_rate, 0) if eg_rate is not None else None,
            "trendDelta": round(trend, 1),
            "synergyScore": round(min(100.0, max(0.0, score)), 1),
            "combinedOpr": round((my_opr or 0.0) + c_opr, 1) if (my_opr is not None and c_opr is not None) else None,
            "combinedScout": round((my_scout or 0.0) + c_scout, 1) if (my_scout is not None and c_scout is not None) else None,
            "tier": tier,
            "tags": tags,
            "pitNotes": sc["pitNotes"] if sc else "",
            "inPickList": tn in in_pick_set,
            "picked": tn in picked_set,
        })

    candidates.sort(key=lambda c: (-c["synergyScore"], -(c["opr"] or -999), c["teamnum"]))
    return {
        "myTeam": my_team,
        "mode": mode,
        "myProfile": my_profile,
        "candidates": candidates,
    }

