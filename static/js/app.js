import { apiFetch, closeConfirmModal, esc, fmtNum, openConfirmModal, pctBandClass, pctBandLabel, showToast } from "./api.js";
import {
  POINT_STYLES,
  destroyChart,
  destroyChartsByPrefix,
  getThemeTokens,
  renderCompareEnumBar,
  renderCompareMetricLine,
  renderTeamEnumBar,
  renderTeamLinesChart,
  renderTeamPhaseBar,
} from "./charts.js";

const SHAPE_GLYPHS = {
  circle: "●",
  rect: "■",
  triangle: "▲",
  rectRot: "◆",
  star: "★",
  crossRot: "✕",
};

const QUICK_TAGS = ["Scorer", "Fast Cycle", "Auto", "Climber", "Defense", "Breaks"];
const WEIGHT_PRESETS = {
  balanced: { auto: 25, teleop: 35, endgame: 15, opr: 25 },
  first: { auto: 25, teleop: 40, endgame: 5, opr: 30 },
  second: { auto: 15, teleop: 25, endgame: 35, opr: 25 },
  auto: { auto: 50, teleop: 25, endgame: 10, opr: 15 },
};

function loadSavedWeights() {
  try {
    const raw = JSON.parse(localStorage.getItem("sc_weights") || "null");
    if (raw && typeof raw.auto === "number") return raw;
  } catch { /* ignore */ }
  return { ...WEIGHT_PRESETS.balanced };
}

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches || false;
}

// GPU-only FLIP animation for table row reordering (sort / stat mode / partner fit)
function animateTableFlip(tbody, keyAttr, renderFn) {
  if (!tbody || prefersReducedMotion()) {
    renderFn();
    return;
  }
  const prevTop = new Map();
  tbody.querySelectorAll(`tr[${keyAttr}]`).forEach((tr) => {
    prevTop.set(tr.getAttribute(keyAttr), tr.getBoundingClientRect().top);
  });
  renderFn();
  if (prevTop.size === 0 || prevTop.size > 64) return;

  const moved = [];
  tbody.querySelectorAll(`tr[${keyAttr}]`).forEach((tr) => {
    const oldY = prevTop.get(tr.getAttribute(keyAttr));
    if (oldY === undefined) return;
    const dy = oldY - tr.getBoundingClientRect().top;
    if (Math.abs(dy) >= 2 && Math.abs(dy) <= 900) {
      tr.style.transition = "none";
      tr.style.transform = `translate3d(0, ${Math.round(dy)}px, 0)`;
      moved.push(tr);
    }
  });
  if (!moved.length) return;

  void tbody.offsetHeight;
  requestAnimationFrame(() => {
    moved.forEach((tr) => {
      tr.style.transition = "transform 240ms cubic-bezier(0.2, 0, 0, 1)";
      tr.style.transform = "";
      const cleanup = () => {
        tr.style.transition = "";
        tr.style.transform = "";
      };
      tr.addEventListener("transitionend", cleanup, { once: true });
      setTimeout(cleanup, 280);
    });
  });
}

// Compact inline SVG sparkline (48x16) for Team Breakdown Avg Pts KPI
function buildSparklineSvg(scores) {
  if (!scores || scores.length < 2) return "";
  const w = 52;
  const h = 16;
  const pad = 2;
  const min = Math.min(...scores, 0);
  const max = Math.max(...scores, 1);
  const span = Math.max(1, max - min);
  const pts = scores.map((v, i) => {
    const x = pad + (i / (scores.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), v };
  });
  const poly = pts.map((p) => `${p.x},${p.y}`).join(" ");
  const zeroDots = pts
    .filter((p) => p.v <= 0)
    .map((p) => `<circle cx="${p.x}" cy="${p.y}" r="1.9" fill="var(--danger)"/>`)
    .join("");
  const last = pts[pts.length - 1];
  return `<svg class="kpi-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <polyline fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" points="${poly}"/>
    ${zeroDots}
    <circle cx="${last.x}" cy="${last.y}" r="1.8" fill="var(--accent)"/>
  </svg>`;
}

const state = {
  view: "dashboard",
  config: null,
  templates: [],
  overview: null,
  pickLists: [],
  rawRecords: [],
  teamMeta: {},

  // Official event state
  event: null,
  officialTeams: {},
  qualMatchMap: {},
  myTeam: null,
  hasTbaKey: false,

  // Display preferences
  theme: localStorage.getItem("sc_theme") || "dark",
  accent: localStorage.getItem("sc_accent") || "blue",
  density: localStorage.getItem("sc_density") || (localStorage.getItem("sc_projector") === "on" ? "projector" : "normal"),
  pickDockOpen: localStorage.getItem("sc_pick_open") === "1",
  customizeOpen: false,
  excludeOutliers: localStorage.getItem("sc_excl_outliers") === "1",
  hidePicked: localStorage.getItem("sc_hide_picked") === "1",
  showOfficialCols: localStorage.getItem("sc_show_official") !== "0",
  showTrend: localStorage.getItem("sc_show_trend") !== "0",
  showCustomFit: localStorage.getItem("sc_show_fit") === "1",
  weights: loadSavedWeights(),

  // Dashboard state
  activeTeam: null,
  preset: "overview",
  statMode: "mean",
  dashScope: "scouted",
  heat: true,
  search: "",
  minMatches: 1,
  sortKey: "total_points",
  sortDir: "desc",
  dashFilteredTeams: [],
  dashFocusIdx: -1,

  // Compare and matchup state
  compareSubtab: "teams",
  compareTeams: [],
  compareCharts: [],
  compareChartSig: "",
  strategyMatchKey: "",
  strategyRed: [],
  strategyBlue: [],
  strategyMatchup: null,
  synergyCaptain: null,
  synergyMode: "first",
  synergyHidePicked: localStorage.getItem("sc_hide_picked") === "1",
  synergyShowAll: false,
  synergyData: null,

  // Matches and raw files state
  matchesSubtab: "log",
  matchData: null,
  matchFilter: "all",
  matchSearch: "",
  day1Cutoff: 0,
  revealActual: false,
  expandedMatchKeys: new Set(),
  activeVideoMatchKey: null,

  rawSearch: "",
  rawGroupBy: "none",
  rawSortKey: "matchnum",
  rawSortDir: "asc",

  // Pick list state
  activePickListId: null,

  // Command palette state
  cmdOpen: false,
  cmdIndex: 0,
  cmdItems: [],
};

function catalogByKey(key) {
  return state.overview?.catalog.find((m) => m.key === key) || null;
}

function teamByNum(num) {
  if (!num) return null;
  return state.overview?.teams.find((t) => t.teamnum === Number(num)) || null;
}

function officialTeamByNum(num) {
  if (!num) return null;
  return state.officialTeams?.[String(num)] || null;
}

function teamMetaByNum(num) {
  if (!num) return null;
  return state.teamMeta?.[String(num)] || null;
}

function officialRatingValue(off) {
  if (!off) return null;
  if (off.epaTotal !== null && off.epaTotal !== undefined) return Number(off.epaTotal);
  if (off.opr !== null && off.opr !== undefined) return Number(off.opr);
  return null;
}

function hasAnyEpa() {
  return Object.values(state.officialTeams || {}).some((o) => o && o.epaTotal !== null && o.epaTotal !== undefined);
}

function getMetricStat(team, key, mode = state.statMode) {
  if (team.stats && key in team.stats) return Number(team.stats[key][mode] ?? team.stats[key].mean ?? 0);
  if (team.rates && key in team.rates) return Number(team.rates[key].percent ?? 0);
  if (team.enums && key in team.enums) return Number(team.enums[key].successRate ?? 0);
  return 0;
}

function activePickList() {
  return state.pickLists.find((l) => l.id === state.activePickListId) || state.pickLists[0] || null;
}

function getStruckTeamSet() {
  const out = new Set();
  (state.pickLists || []).forEach((pl) => {
    (pl.items || []).forEach((it) => {
      if (it.picked) out.add(Number(it.teamnum));
    });
  });
  return out;
}

function truncName(str, max = 22) {
  const s = String(str || "").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

// Compute 0-100 custom pick fit score from user slider weights
function computeCustomFitMap(rows) {
  const maxAuto = Math.max(1, ...rows.map((r) => Number(r.phaseAvg?.auto || r.official?.autoOpr || 0)));
  const maxTele = Math.max(1, ...rows.map((r) => Number(r.phaseAvg?.teleop || r.official?.teleopOpr || 0)));
  const maxEnd = Math.max(1, ...rows.map((r) => Number(r.phaseAvg?.endgame || r.official?.endgameOpr || 0)));
  const oprVals = rows.map((r) => officialRatingValue(r.official)).filter((v) => v !== null);
  const minOpr = oprVals.length ? Math.min(...oprVals) : 0;
  const maxOpr = oprVals.length ? Math.max(...oprVals) : 100;
  const oprSpan = Math.max(1, maxOpr - minOpr);

  const w = state.weights;
  const wSum = Math.max(1, w.auto + w.teleop + w.endgame + w.opr);
  const out = new Map();

  rows.forEach((r) => {
    const a = (Number(r.phaseAvg?.auto || r.official?.autoOpr || 0) / maxAuto) * 100;
    const tl = (Number(r.phaseAvg?.teleop || r.official?.teleopOpr || 0) / maxTele) * 100;
    const e = (Number(r.phaseAvg?.endgame || r.official?.endgameOpr || 0) / maxEnd) * 100;
    const ov = officialRatingValue(r.official);
    const op = ov !== null ? ((ov - minOpr) / oprSpan) * 100 : (a * 0.3 + tl * 0.55 + e * 0.15);
    const score = (w.auto * a + w.teleop * tl + w.endgame * e + w.opr * op) / wSum;
    out.set(r.teamnum, Math.round(Math.max(0, Math.min(100, score)) * 10) / 10);
  });
  return out;
}

// Plain-English definitions for column headers across any season schema
function metricDefinition(meta, perMatch = false) {
  if (!meta) return "";
  const key = meta.key;
  if (perMatch) {
    const singleKnown = {
      auto_fuel: "Fuel scored during autonomous in this match.",
      tele_fuel: "Fuel scored during active teleop shifts in this match.",
      endgame_fuel: "Fuel scored during the endgame window in this match.",
      fuel_passed: "Fuel passed/fed to alliance partners in this match.",
      auto_tower: "Whether the robot completed an autonomous Tower Level 1 climb in this match.",
      trench: "Whether the robot drove under the trench in this match.",
      bump: "Whether the robot traversed over the field bump in this match.",
      defending: "Whether the robot played active defense in this match.",
      groundpickup: "Whether the robot picked up game pieces from the floor in this match.",
      endgame: "Tower climb level achieved in this match.",
    };
    if (singleKnown[key]) return singleKnown[key];
    if (meta.kind === "bool") return `Whether ${meta.label} was recorded in this match.`;
    if (meta.kind === "enum") return `${meta.label} level achieved in this match.`;
    return `${meta.label} recorded in this match.`;
  }
  const known = {
    total_points: "Total scouted points per match (Auto + Teleop + Endgame).",
    auto_points: "Points scored during the autonomous period.",
    teleop_points: "Points scored during driver-controlled teleop.",
    endgame_points: "Points earned from endgame climbs / tower scoring.",
    total_fuel: "Total fuel scored across Auto, Teleop, and Endgame.",
    auto_fuel: "Fuel scored during autonomous.",
    tele_fuel: "Fuel scored during active teleop shifts.",
    endgame_fuel: "Fuel scored during the endgame window.",
    fuel_passed: "Fuel passed/fed to alliance partners rather than scored directly.",
    auto_tower: "Percentage of matches completing an autonomous Tower Level 1 climb.",
    trench: "Percentage of matches driving cleanly under the trench.",
    bump: "Percentage of matches traversing over the field bump.",
    defending: "Percentage of matches playing active defense.",
    groundpickup: "Percentage of matches picking up game pieces from the floor.",
    endgame: "Climb success rate and most common climb level achieved.",
  };
  if (known[key]) return known[key];
  if (meta.kind === "bool") return `Percentage of scouted matches where ${meta.label} was recorded.`;
  if (meta.kind === "enum") return `Success rate and most common ${meta.label} result.`;
  if (meta.points) return `${meta.label} (${meta.points} pts each) per match.`;
  return `${meta.label} per scouted match.`;
}

// Compute 0..100 mid-rank percentiles dynamically across the current event's teams
function computeEventPercentiles(items, getId, getVal) {
  const entries = [];
  items.forEach((item) => {
    const v = getVal(item);
    if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
      entries.push([getId(item), Number(v)]);
    }
  });
  const out = new Map();
  const n = entries.length;
  if (n === 0) return out;
  if (n === 1) {
    out.set(entries[0][0], 100);
    return out;
  }
  const vals = entries.map((e) => e[1]);
  entries.forEach(([id, v]) => {
    let below = 0;
    let equal = 0;
    for (let i = 0; i < n; i++) {
      if (vals[i] < v) below++;
      else if (vals[i] === v) equal++;
    }
    const pct = Math.round(((below + 0.5 * (equal - 1)) / (n - 1)) * 100);
    out.set(id, pct);
  });
  return out;
}

function shouldShadeColumn(colKey, meta, presetKey) {
  if (!state.heat || !meta) return false;
  if (colKey === state.config?.primaryMetric) return true;
  if (meta.category === "Points") return true;
  if (presetKey !== "overview" && presetKey !== "all_numbers" && meta.kind === "bool") return true;
  return false;
}

function matchYoutubeHref(matchKey, videoKey) {
  if (videoKey) return `https://www.youtube.com/watch?v=${encodeURIComponent(videoKey)}`;
  return `/api/event/match/${encodeURIComponent(matchKey)}/youtube`;
}

// Floating hover tooltip for column headers, controls, and percentile cells
let activeTipTarget = null;

function positionTooltip(target) {
  const tip = document.getElementById("col-tooltip");
  if (!tip || !target) return;
  const r = target.getBoundingClientRect();
  const tw = tip.offsetWidth || 240;
  const th = tip.offsetHeight || 64;
  let left = r.left + r.width / 2 - tw / 2;
  left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
  let top = r.bottom + 8;
  if (top + th > window.innerHeight - 10) {
    top = Math.max(10, r.top - th - 8);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showTooltipFor(target) {
  const tip = document.getElementById("col-tooltip");
  if (!tip || !target) return;
  const title = target.dataset.tipTitle || "";
  const desc = target.dataset.tipDesc || "";
  const showScale = target.dataset.tipScale === "1";
  if (!title && !desc) return;
  activeTipTarget = target;
  const scaleHtml = showScale
    ? `<div class="col-tooltip-scale">
        <span class="tip-dot hi">Top 30%</span>
        <span class="tip-dot md">Mid 40%</span>
        <span class="tip-dot lo">Bottom 30%</span>
      </div>`
    : "";
  tip.innerHTML = `${title ? `<div class="col-tooltip-title">${esc(title)}</div>` : ""}${desc ? `<div class="col-tooltip-desc">${esc(desc)}</div>` : ""}${scaleHtml}`;
  tip.classList.add("visible");
  tip.setAttribute("aria-hidden", "false");
  positionTooltip(target);
}

function hideTooltip() {
  activeTipTarget = null;
  const tip = document.getElementById("col-tooltip");
  if (!tip) return;
  tip.classList.remove("visible");
  tip.setAttribute("aria-hidden", "true");
}

function initTooltips() {
  document.addEventListener("pointerover", (e) => {
    const t = e.target.closest?.("[data-tip-title], [data-tip-desc]");
    if (t && t !== activeTipTarget) showTooltipFor(t);
  });
  document.addEventListener("pointerout", (e) => {
    if (!activeTipTarget) return;
    const rel = e.relatedTarget;
    if (!rel || !activeTipTarget.contains(rel)) {
      const next = rel?.closest?.("[data-tip-title], [data-tip-desc]");
      if (next) showTooltipFor(next);
      else hideTooltip();
    }
  });
  document.addEventListener("focusin", (e) => {
    const t = e.target.closest?.("[data-tip-title], [data-tip-desc]");
    if (t && e.target.matches?.(":focus-visible")) showTooltipFor(t);
  });
  document.addEventListener("focusout", () => hideTooltip());
  window.addEventListener("scroll", hideTooltip, true);
}

// Frosted macOS-style right-click context panel
let ctxMenuFocusIdx = -1;

function closeRowContextMenu() {
  const menu = document.getElementById("row-context-menu");
  if (!menu) return;
  ctxMenuFocusIdx = -1;
  menu.classList.remove("open");
  menu.setAttribute("aria-hidden", "true");
  menu.innerHTML = "";
}

async function quickSetTeamTier(teamnum, tierVal) {
  const t = teamByNum(teamnum);
  const off = officialTeamByNum(teamnum);
  const saved = teamMetaByNum(teamnum);
  const curNick = t?.nickname || saved?.nickname || off?.nickname || "";
  const curTags = t?.tags?.length ? t.tags : (saved?.tags || []);
  const curNotes = t?.pitNotes || saved?.pitNotes || "";
  const nextTier = (t?.tier || saved?.tier || "") === tierVal ? "" : tierVal;
  try {
    await apiFetch(`/api/teams/${teamnum}/meta`, {
      method: "PUT",
      body: { nickname: curNick, tier: nextTier, tags: curTags, pitNotes: curNotes },
    });
    showToast(nextTier ? `Team ${teamnum} set to Tier ${nextTier}` : `Cleared tier for Team ${teamnum}`);
    await refreshAll();
  } catch (err) {
    showToast(`Failed to update tier: ${err.message}`, true);
  }
}

async function quickSetMyTeam(teamnum) {
  const clearing = Boolean(state.myTeam && Number(state.myTeam) === Number(teamnum));
  try {
    await apiFetch("/api/settings/my_team", { method: "POST", body: { myTeam: clearing ? "" : String(teamnum) } });
    state.myTeam = clearing ? null : Number(teamnum);
    state.matchData = null;
    state.synergyData = null;
    if (!clearing) state.synergyCaptain = Number(teamnum);
    syncCustomizeControls();
    renderHeader();
    renderPickDock();
    renderActiveView();
    showToast(clearing ? "Cleared highlighted team" : `Highlighted Team ${teamnum}`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function openRowContextMenu(event, heading, items, opts = {}) {
  if (event?.preventDefault) event.preventDefault();
  hideTooltip();
  const menu = document.getElementById("row-context-menu");
  if (!menu) return;
  ctxMenuFocusIdx = -1;

  let html = "";
  if (heading || opts.subtitle) {
    html += `<div class="context-menu-head">
      ${heading ? `<div class="ctx-head-title">${esc(heading)}</div>` : ""}
      ${opts.subtitle ? `<div class="ctx-head-sub">${esc(opts.subtitle)}</div>` : ""}
    </div>`;
  }

  if (opts.tierTeam != null) {
    const tn = Number(opts.tierTeam);
    const tm = teamByNum(tn) || teamMetaByNum(tn);
    const curTier = tm?.tier || "";
    const tiers = ["S", "A", "B", "C", "DNP"];
    html += `<div class="ctx-tier-bar">
      <span class="ctx-tier-lbl">Tier</span>
      <div class="ctx-tier-pills">
        ${tiers.map((tr) => `<button type="button" class="ctx-tier-pill${curTier === tr ? " active" : ""}" data-ctx-tier="${tr}" title="Set Tier ${tr}">${tr}</button>`).join("")}
      </div>
    </div>`;
  }

  items.forEach((it, idx) => {
    if (it.sep) {
      html += `<div class="context-menu-sep"></div>`;
    } else if (it.href) {
      html += `<a class="context-menu-item" href="${esc(it.href)}" target="_blank" rel="noopener noreferrer" data-ctx-idx="${idx}"><span>${esc(it.label)}</span>${it.hint ? `<span class="ctx-hint">${esc(it.hint)}</span>` : ""}</a>`;
    } else {
      html += `<button type="button" class="context-menu-item${it.danger ? " danger" : ""}" data-ctx-idx="${idx}"><span>${esc(it.label)}</span>${it.hint ? `<span class="ctx-hint">${esc(it.hint)}</span>` : ""}</button>`;
    }
  });

  menu.innerHTML = html;
  menu.classList.add("open");
  menu.setAttribute("aria-hidden", "false");

  const mw = menu.offsetWidth || 240;
  const mh = menu.offsetHeight || 200;
  let rawX = event?.clientX ?? 20;
  let rawY = event?.clientY ?? 20;
  if (opts.anchorRect) {
    rawX = opts.anchorRect.right - mw;
    rawY = opts.anchorRect.bottom + 6;
  }
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, rawX));
  const top = Math.max(8, Math.min(window.innerHeight - mh - 8, rawY));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  if (opts.tierTeam != null) {
    const tn = Number(opts.tierTeam);
    menu.querySelectorAll("[data-ctx-tier]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const tierVal = btn.dataset.ctxTier;
        closeRowContextMenu();
        quickSetTeamTier(tn, tierVal);
      };
    });
  }

  menu.querySelectorAll("[data-ctx-idx]").forEach((node) => {
    const spec = items[Number(node.dataset.ctxIdx)];
    node.onclick = () => {
      closeRowContextMenu();
      if (spec?.action) spec.action();
    };
  });
}

function openTeamContextMenu(event, teamnum, extra = {}) {
  const tn = Number(teamnum);
  const t = teamByNum(tn);
  const off = officialTeamByNum(tn);
  const struckSet = getStruckTeamSet();
  const inCmp = state.compareTeams.includes(tn);
  const isStruck = struckSet.has(tn);
  const isMy = Boolean(state.myTeam && Number(state.myTeam) === tn);
  const pl = activePickList();
  const pickPos = pl ? (pl.items || []).findIndex((it) => Number(it.teamnum) === tn) : -1;

  const subBits = [];
  if (off?.officialRank) subBits.push(`#${off.officialRank}`);
  if (t) subBits.push(`Avg ${fmtNum(t.primaryMean)}`);
  const rv = officialRatingValue(off);
  if (rv !== null) subBits.push(`OPR ${fmtNum(rv, 1)}`);
  if (t) subBits.push(`${t.activeMatches}m`);

  const items = [];
  items.push({ label: "Open Team Breakdown", hint: "↵", action: () => openTeamBreakdown(tn) });

  if (extra.onMoveTop) {
    items.push({ label: "Move to #1 (Top)", hint: "↑", action: extra.onMoveTop });
  }
  if (extra.onEditNote) {
    items.push({ label: "Edit Pick Note", action: extra.onEditNote });
  }

  if (t) {
    items.push({
      label: inCmp ? "Remove from Compare" : "Add to Compare",
      hint: inCmp ? "In" : "+",
      action: () => toggleCompareTeam(tn),
    });
  }
  if (!extra.inPickDock) {
    items.push({
      label: pickPos >= 0 ? `In Pick List (#${pickPos + 1})` : "Add to Pick List",
      hint: pickPos >= 0 ? "✓" : "L",
      action: () => {
        if (pickPos >= 0) {
          state.pickDockOpen = true;
          localStorage.setItem("sc_pick_dock", "open");
          applyDisplayPrefs();
        } else {
          addTeamToActivePickList(tn);
        }
      },
    });
  }

  items.push({
    label: isMy ? "Clear Team Highlight" : "Highlight as My Team",
    hint: isMy ? "★" : "M",
    action: () => quickSetMyTeam(tn),
  });

  items.push({ sep: true });
  items.push({
    label: isStruck ? "Restore Team (Unstrike)" : "Strike Team (Picked)",
    danger: !isStruck,
    action: () => toggleTeamStrike(tn),
  });

  if (extra.onRemovePick) {
    items.push({ label: "Remove from Pick List", danger: true, action: extra.onRemovePick });
  }

  openRowContextMenu(event, `Team ${tn}`, items, {
    subtitle: subBits.join(" · ") || (off?.nickname || ""),
    tierTeam: tn,
  });
}

async function toggleTeamStrike(teamnum) {
  const active = activePickList();
  if (!active) return;
  const prevItems = (active.items || []).map((it) => ({ ...it }));
  const existingIdx = prevItems.findIndex((it) => Number(it.teamnum) === Number(teamnum));
  let nextItems;
  let msg;
  if (existingIdx >= 0) {
    nextItems = prevItems.map((it, idx) => (idx === existingIdx ? { ...it, picked: !it.picked } : it));
    msg = nextItems[existingIdx].picked ? `Struck Team ${teamnum}` : `Restored Team ${teamnum}`;
  } else {
    nextItems = [...prevItems, { teamnum: Number(teamnum), picked: true, note: "" }];
    msg = `Added & struck Team ${teamnum}`;
  }
  try {
    await savePickItems(active, nextItems);
    showToast(msg, {
      actionLabel: "Undo",
      duration: 5000,
      onAction: async () => {
        try {
          await savePickItems(active, prevItems);
          showToast(`Undid strike change for Team ${teamnum}`);
        } catch (err) {
          showToast(err.message, true);
        }
      },
    });
  } catch (err) {
    showToast(err.message, true);
  }
}

// Initialize app
document.addEventListener("DOMContentLoaded", async () => {
  applyDisplayPrefs();
  initTooltips();
  bindEvents();
  bindShortcuts();
  await bootstrap();
});

function applyDisplayPrefs() {
  const isProj = state.density === "projector";
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.dataset.accent = state.accent;
  document.documentElement.dataset.density = state.density === "compact" ? "compact" : "normal";
  document.documentElement.dataset.projector = isProj ? "on" : "off";

  const themeBtn = document.getElementById("toggle-theme-btn");
  if (themeBtn) {
    const isDark = state.theme === "dark";
    themeBtn.textContent = isDark ? "☀" : "☾";
    themeBtn.title = isDark ? "Switch to Light Theme (T)" : "Switch to Dark Theme (T)";
    themeBtn.setAttribute("aria-label", themeBtn.title);
  }
  document.getElementById("pick-dock").classList.toggle("open", state.pickDockOpen);
  document.getElementById("toggle-picklist-btn").classList.toggle("btn-active", state.pickDockOpen);
  document.getElementById("open-customize-btn").classList.toggle("btn-toggled", state.customizeOpen);
  const drawer = document.getElementById("customize-drawer");
  drawer.classList.toggle("open", state.customizeOpen);
  drawer.inert = !state.customizeOpen;
  drawer.setAttribute("aria-hidden", String(!state.customizeOpen));
  document.getElementById("customize-backdrop").classList.toggle("open", state.customizeOpen);
  syncCustomizeControls();
}

function syncCustomizeControls() {
  document.getElementById("cust-my-team").value = state.myTeam ? String(state.myTeam) : "";
  document.querySelectorAll("#cust-accent-swatches .swatch-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.accent === state.accent);
  });
  document.querySelectorAll("#cust-density-tabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.density === state.density);
  });
  document.getElementById("cust-exclude-outliers").checked = state.excludeOutliers;
  document.getElementById("cust-hide-picked").checked = state.hidePicked;
  document.getElementById("pick-hide-picked").checked = state.hidePicked;
  document.getElementById("synergy-hide-picked").checked = state.synergyHidePicked;
  document.getElementById("cust-show-official").checked = state.showOfficialCols;
  document.getElementById("cust-show-trend").checked = state.showTrend;
  document.getElementById("cust-show-fit").checked = state.showCustomFit;
  const outN = state.overview?.kpis?.outlierCount || 0;
  document.getElementById("cust-outlier-count").textContent = outN ? `(${outN})` : "";
  const csvLink = document.getElementById("export-teams-csv-link");
  if (csvLink) csvLink.href = `/api/export/teams.csv${state.excludeOutliers ? "?exclude_outliers=1" : ""}`;

  ["auto", "tele", "end", "opr"].forEach((id) => {
    const key = id === "tele" ? "teleop" : id === "end" ? "endgame" : id;
    const val = state.weights[key] ?? 25;
    document.getElementById(`w-${id}`).value = String(val);
    document.getElementById(`w-${id}-val`).textContent = `${val}%`;
  });
}

async function bootstrap() {
  try {
    const qs = state.excludeOutliers ? "?exclude_outliers=1" : "";
    const data = await apiFetch(`/api/bootstrap${qs}`);
    state.config = data.config;
    state.templates = data.templates || [];
    state.overview = data.overview;
    state.pickLists = data.pickLists || [];
    state.teamMeta = data.teamMeta || {};
    state.event = data.event || null;
    state.officialTeams = data.officialTeams || {};
    state.qualMatchMap = data.qualMatchMap || {};
    state.myTeam = data.myTeam || null;
    state.hasTbaKey = Boolean(data.hasTbaKey);
    initDefaults();
    syncCustomizeControls();
    renderHeader();
    renderPickDock();
    renderActiveView();
  } catch (err) {
    showToast(`Failed to load scouting database: ${err.message}`, true);
  }
}

async function refreshAll() {
  const prevEventKey = state.event?.eventKey || null;
  const qs = state.excludeOutliers ? "?exclude_outliers=1" : "";
  const data = await apiFetch(`/api/overview${qs}`);
  state.overview = data.overview;
  state.pickLists = data.pickLists || [];
  state.teamMeta = data.teamMeta || state.teamMeta || {};
  state.event = data.event || null;
  state.officialTeams = data.officialTeams || {};
  state.qualMatchMap = data.qualMatchMap || {};
  state.myTeam = data.myTeam || null;
  state.matchData = null;
  state.synergyData = null;
  state.compareChartSig = "";

  const nextEventKey = state.event?.eventKey || null;
  if (prevEventKey !== nextEventKey) {
    state.strategyMatchKey = "";
    state.strategyRed = [];
    state.strategyBlue = [];
    state.synergyCaptain = null;
    state.expandedMatchKeys.clear();
    state.activeVideoMatchKey = null;
    state.dashScope = "scouted";
  }

  if (state.activeTeam !== null && !teamByNum(state.activeTeam) && !officialTeamByNum(state.activeTeam)) {
    state.activeTeam = null;
  }
  const validSet = new Set((state.overview?.teams || []).map((t) => t.teamnum));
  state.compareTeams = state.compareTeams.filter((n) => validSet.has(n));
  syncCustomizeControls();
  renderHeader();
  renderPickDock();
  renderActiveView();
}

function initDefaults() {
  const presetKeys = Object.keys(state.config.presets || {});
  if (!presetKeys.includes(state.preset)) state.preset = presetKeys[0] || "all_numbers";
  state.sortKey = state.config.primaryMetric || "total_points";

  const validTeams = new Set((state.overview?.teams || []).map((t) => t.teamnum));
  const savedCmp = JSON.parse(localStorage.getItem("sc_compare") || "[]").filter((n) => validTeams.has(n));
  if (state.compareTeams.length === 0) {
    state.compareTeams = savedCmp.length
      ? savedCmp.slice(0, 6)
      : (state.overview?.teams || []).slice(0, 4).map((t) => t.teamnum);
  } else {
    state.compareTeams = state.compareTeams.filter((n) => validTeams.has(n));
  }

  const validCharts = new Set((state.overview?.catalog || []).map((m) => m.key));
  const defaults = (state.config.defaultCompareCharts || [state.config.primaryMetric]).filter((k) => validCharts.has(k));
  if (state.compareCharts.length === 0 || !state.compareCharts.some((k) => validCharts.has(k))) {
    state.compareCharts = defaults.length ? [...defaults] : [state.config.primaryMetric];
  } else {
    state.compareCharts = state.compareCharts.filter((k) => validCharts.has(k));
  }

  if (!state.activePickListId && state.pickLists.length > 0) {
    state.activePickListId = state.pickLists[0].id;
  } else if (state.pickLists.length > 0 && !state.pickLists.some((l) => l.id === state.activePickListId)) {
    state.activePickListId = state.pickLists[0].id;
  }
}

function renderHeader() {
  const seasonName = state.config?.seasonName || "Season";
  const seasonSub = state.event ? `${seasonName} · ${state.event.eventKey}` : seasonName;
  const subEl = document.getElementById("brand-season");
  subEl.textContent = seasonSub;
  subEl.title = state.event ? `${seasonName} · ${state.event.name}` : seasonName;

  document.getElementById("nav-compare-count").textContent = String(state.compareTeams.length);
  const dashCmp = document.getElementById("dash-cmp-num");
  if (dashCmp) dashCmp.textContent = String(state.compareTeams.length);
  const matchCount = state.event ? state.event.matchCount : (state.overview?.kpis?.recordCount || 0);
  document.getElementById("nav-matches-count").textContent = String(matchCount);
  const pl = activePickList();
  document.getElementById("nav-pick-count").textContent = String(pl ? pl.items.length : 0);

  // Show team-specific buttons only when a highlight team is configured
  const mt = state.myTeam;
  const addMyBtn = document.getElementById("compare-add-myteam-btn");
  const myFilterBtn = document.getElementById("mfilter-myteam-btn");
  if (mt) {
    addMyBtn.style.display = "";
    addMyBtn.textContent = `+ Team ${mt}`;
    myFilterBtn.style.display = "";
    myFilterBtn.textContent = `Team ${mt}`;
  } else {
    addMyBtn.style.display = "none";
    myFilterBtn.style.display = "none";
    if (state.matchFilter === "myteam") state.matchFilter = "all";
  }
}

function switchView(view) {
  closePointPopover();
  hideTooltip();
  closeRowContextMenu();
  window.scrollTo(0, 0);
  state.view = view;
  document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  document.querySelectorAll(".view-section").forEach((s) => s.classList.toggle("active", s.id === `view-${view}`));
  renderActiveView();
}

function renderActiveView() {
  if (!state.overview) return;
  if (state.view === "dashboard") {
    if (state.activeTeam !== null) renderTeamDetailView(state.activeTeam);
    else renderDashboardTableView();
  } else if (state.view === "compare") {
    renderCompareSection();
  } else if (state.view === "matches") {
    renderMatchesView();
  }
}

// 1. Dashboard all-numbers table
function buildDashboardRows() {
  const scouted = state.overview.teams || [];
  const hasEvent = Boolean(state.event);
  if (!hasEvent || state.dashScope !== "event") {
    return scouted.map((t) => ({ ...t, hasScouted: true }));
  }
  const byNum = new Map(scouted.map((t) => [t.teamnum, { ...t, hasScouted: true }]));
  Object.values(state.officialTeams || {}).forEach((off) => {
    if (!byNum.has(off.teamnum)) {
      const tm = teamMetaByNum(off.teamnum);
      byNum.set(off.teamnum, {
        teamnum: off.teamnum,
        nickname: tm?.nickname || off.nickname || "",
        tier: tm?.tier || "",
        tags: tm?.tags || [],
        pitNotes: tm?.pitNotes || "",
        activeMatches: 0,
        primaryMean: 0,
        primaryMax: 0,
        primaryMin: 0,
        trendDelta: 0,
        phaseAvg: {},
        stats: {},
        rates: {},
        enums: {},
        matchHistory: [],
        official: off,
        hasScouted: false,
      });
    }
  });
  return Array.from(byNum.values());
}

function renderDashboardTableView(animateFlip = false) {
  destroyChartsByPrefix("team_");
  hideTooltip();
  document.getElementById("dashboard-all-pane").style.display = "";
  document.getElementById("dashboard-team-pane").style.display = "none";

  const hasEvent = Boolean(state.event);
  const showApi = hasEvent && state.showOfficialCols;
  const useEpa = hasAnyEpa();
  const ratingLabel = useEpa ? "EPA" : "OPR";
  const struckSet = getStruckTeamSet();

  const { kpis } = state.overview;
  const highStr = kpis.topMatch
    ? `${fmtNum(kpis.topMatch.score, 0)} pts <span class="sub">(Team ${kpis.topMatch.teamnum}, M${kpis.topMatch.matchnum})</span>`
    : "—";
  const eventBadge = hasEvent
    ? `<button class="event-pill" id="ribbon-event-btn" title="Sync FRC Event / Upload Data (${esc(state.event.name)})">${esc(state.event.eventKey.toUpperCase())} · ${state.event.teamCount} teams · ${state.event.matchCount} matches</button>`
    : "";

  let myTeamChip = "";
  if (state.myTeam) {
    const myOff = officialTeamByNum(state.myTeam);
    const mySc = teamByNum(state.myTeam);
    if (myOff || mySc) {
      const myBits = [];
      if (myOff?.officialRank) myBits.push(`#${myOff.officialRank}`);
      if (myOff?.opr != null) myBits.push(`OPR ${fmtNum(myOff.opr, 1)}`);
      if (mySc) myBits.push(`Avg ${fmtNum(mySc.primaryMean, 1)}`);
      myTeamChip = `<button class="my-team-pill" id="ribbon-myteam-btn" title="Open Team ${state.myTeam} breakdown (M)">Team ${state.myTeam}${myBits.length ? ` · ${esc(myBits.join(" · "))}` : ""}</button>`;
    }
  }
  const outlierBadge = state.excludeOutliers && kpis.outlierCount > 0
    ? `<span class="upcoming-badge">${kpis.outlierCount} outlier(s) hidden</span>`
    : "";
  const pickedBadge = state.hidePicked && struckSet.size > 0
    ? `<span class="upcoming-badge">${struckSet.size} picked hidden</span>`
    : "";

  document.getElementById("stat-ribbon").innerHTML = `
    <div class="stat-ribbon-items">
      ${eventBadge}
      ${myTeamChip}
      ${outlierBadge}
      ${pickedBadge}
      <span class="stat-pair"><span class="lbl">Scouted</span><span class="val">${kpis.teamCount}</span></span>
      <span class="stat-pair"><span class="lbl">Reports</span><span class="val">${kpis.recordCount}</span></span>
      <span class="stat-pair"><span class="lbl">Avg</span><span class="val">${fmtNum(kpis.avgScore)}</span></span>
      <span class="stat-pair"><span class="lbl">High</span><span class="val">${highStr}</span></span>
    </div>
  `;

  const evBtn = document.getElementById("ribbon-event-btn");
  if (evBtn) evBtn.onclick = openUploadModal;
  const myBtn = document.getElementById("ribbon-myteam-btn");
  if (myBtn && state.myTeam) myBtn.onclick = () => openTeamBreakdown(state.myTeam);

  const scopeWrap = document.getElementById("dash-scope-tabs");
  scopeWrap.style.display = hasEvent ? "" : "none";
  scopeWrap.querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.scope === state.dashScope);
  });
  const minMatchesSel = document.getElementById("dash-min-matches");
  if (minMatchesSel) minMatchesSel.disabled = hasEvent && state.dashScope === "event";

  const presets = state.config.presets || {};
  const presetEl = document.getElementById("preset-tabs");
  presetEl.innerHTML = Object.entries(presets)
    .map(([key, def]) => `<button class="seg-btn${state.preset === key ? " active" : ""}" data-preset="${esc(key)}">${esc(def.label)}</button>`)
    .join("");
  presetEl.querySelectorAll(".seg-btn").forEach((b) => {
    b.onclick = () => {
      state.preset = b.dataset.preset;
      renderDashboardTableView();
    };
  });

  document.querySelectorAll("#stat-mode-tabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.stat === state.statMode);
  });

  const colKeys = presets[state.preset]?.columns || [state.config.primaryMetric];
  const primaryKey = state.config.primaryMetric;
  const isDetailedPreset = state.preset === "all_numbers";
  const showCeilingFloor = isDetailedPreset && colKeys.includes(primaryKey) && state.statMode !== "max" && state.statMode !== "min";

  // Reset sortKey if its column is no longer visible
  const validSortKeys = new Set(["teamnum", "matches", ...colKeys]);
  if (showApi) {
    validSortKeys.add("__rank");
    validSortKeys.add("__opr");
    if (isDetailedPreset) validSortKeys.add("__ccwm");
  }
  if (state.showCustomFit) validSortKeys.add("__fit");
  if (showCeilingFloor) {
    validSortKeys.add("__max");
    validSortKeys.add("__min");
  }
  if (!validSortKeys.has(state.sortKey)) {
    state.sortKey = colKeys.includes(primaryKey) ? primaryKey : (colKeys[0] || "teamnum");
    state.sortDir = state.sortKey === "teamnum" ? "asc" : "desc";
  }

  const q = state.search.trim().toLowerCase();
  const rows = buildDashboardRows();
  const fitMap = state.showCustomFit ? computeCustomFitMap(rows) : null;

  const filtered = rows.filter((t) => {
    if (state.hidePicked && struckSet.has(t.teamnum)) return false;
    if (state.dashScope !== "event" && t.activeMatches < state.minMatches) return false;
    if (!q) return true;
    const allNotes = (t.matchHistory || []).map((m) => `${m.notes} ${m.scoutername}`).join(" ");
    return `${t.teamnum} ${t.nickname || ""} ${t.tier || ""} ${(t.tags || []).join(" ")} ${t.pitNotes || ""} ${allNotes}`.toLowerCase().includes(q);
  });

  const sorted = [...filtered].sort((a, b) => {
    let av = 0;
    let bv = 0;
    if (state.sortKey === "teamnum") { av = a.teamnum; bv = b.teamnum; }
    else if (state.sortKey === "matches") { av = a.activeMatches; bv = b.activeMatches; }
    else if (state.sortKey === "__rank") { av = a.official?.officialRank ?? 9999; bv = b.official?.officialRank ?? 9999; }
    else if (state.sortKey === "__opr") { av = officialRatingValue(a.official) ?? -9999; bv = officialRatingValue(b.official) ?? -9999; }
    else if (state.sortKey === "__ccwm") { av = a.official?.ccwm ?? -9999; bv = b.official?.ccwm ?? -9999; }
    else if (state.sortKey === "__fit" && fitMap) { av = fitMap.get(a.teamnum) ?? 0; bv = fitMap.get(b.teamnum) ?? 0; }
    else if (state.sortKey === "__max") { av = a.primaryMax; bv = b.primaryMax; }
    else if (state.sortKey === "__min") { av = a.primaryMin; bv = b.primaryMin; }
    else {
      av = a.hasScouted ? getMetricStat(a, state.sortKey, state.statMode) : -1;
      bv = b.hasScouted ? getMetricStat(b, state.sortKey, state.statMode) : -1;
    }
    return state.sortDir === "asc" ? (av - bv || a.teamnum - b.teamnum) : (bv - av || a.teamnum - b.teamnum);
  });

  state.dashFilteredTeams = sorted.map((t) => t.teamnum);
  if (state.dashFocusIdx >= sorted.length) state.dashFocusIdx = sorted.length - 1;

  const arrow = (k) => (state.sortKey === k ? (state.sortDir === "desc" ? " ↓" : " ↑") : "");
  const thCls = (k, extra = "") => `sortable has-tip${state.sortKey === k ? " sorted" : ""}${extra ? ` ${extra}` : ""}`;

  // Dynamic event-relative percentiles for the active stat mode across all scouted teams in this competition
  const scoutedPool = rows.filter((r) => r.hasScouted);
  const dynamicPctMaps = new Map();
  colKeys.forEach((ck) => {
    const meta = catalogByKey(ck);
    if (!meta || !shouldShadeColumn(ck, meta, state.preset)) return;
    if (meta.kind === "numeric") {
      dynamicPctMaps.set(
        ck,
        computeEventPercentiles(scoutedPool, (r) => r.teamnum, (r) => r.stats?.[ck]?.[state.statMode] ?? r.stats?.[ck]?.mean),
      );
    } else if (meta.kind === "bool") {
      dynamicPctMaps.set(
        ck,
        computeEventPercentiles(scoutedPool, (r) => r.teamnum, (r) => r.rates?.[ck]?.percent),
      );
    }
  });

  const table = document.getElementById("dashboard-table");
  let head = `<tr>
    <th class="sticky-rank">#</th>
    <th class="${thCls("teamnum", "sticky-team left")}" data-sort="teamnum" data-tip-title="Team Number" data-tip-desc="Click a team to open full match charts, video, and pit notes. Right-click any row for quick actions.">Team${arrow("teamnum")}</th>`;
  if (showApi) {
    head += `<th class="${thCls("__rank")}" data-sort="__rank" data-tip-title="Official Event Rank" data-tip-desc="Qualification ranking from The Blue Alliance. Hover cells to spot underrated robots. Click to sort.">Rank${arrow("__rank")}</th>`;
    if (isDetailedPreset) {
      head += `<th class="has-tip" data-tip-title="Win-Loss Record" data-tip-desc="Official qualification win-loss-tie record from The Blue Alliance.">W-L</th>`;
    }
    head += `<th class="${thCls("__opr")}" data-sort="__opr" data-tip-title="${ratingLabel === "EPA" ? "EPA — Expected Points Added" : "OPR — Offensive Power Rating"}" data-tip-desc="${ratingLabel === "EPA" ? "Statbotics estimated points this robot adds per match." : "Estimated average points this robot contributes per match from official alliance scores."} Click to sort.">${ratingLabel}${arrow("__opr")}</th>`;
    if (isDetailedPreset) {
      head += `<th class="${thCls("__ccwm")}" data-sort="__ccwm" data-tip-title="CCWM — Winning Margin" data-tip-desc="OPR minus DPR: net points this robot adds to its alliance's margin of victory. Click to sort.">CCWM${arrow("__ccwm")}</th>`;
    }
  }
  if (state.showCustomFit) {
    head += `<th class="${thCls("__fit")}" data-sort="__fit" data-tip-title="Custom Pick Fit (0–100)" data-tip-desc="Weighted score from your Settings sliders (Auto, Teleop, Endgame, OPR). Click to sort.">Fit${arrow("__fit")}</th>`;
  }
  head += `<th class="${thCls("matches")}" data-sort="matches" data-tip-title="Scouted Matches" data-tip-desc="Number of scouted match reports included in this team's averages. Click to sort.">M${arrow("matches")}</th>`;

  colKeys.forEach((ck) => {
    const meta = catalogByKey(ck);
    if (!meta) return;
    const shaded = shouldShadeColumn(ck, meta, state.preset);
    head += `<th class="${thCls(ck)}" data-sort="${esc(ck)}" data-tip-title="${esc(meta.label)}" data-tip-desc="${esc(metricDefinition(meta))} Click to sort."${shaded ? ` data-tip-scale="1"` : ""}>${esc(meta.shortLabel || meta.label)}${arrow(ck)}</th>`;
    if (ck === primaryKey && showCeilingFloor) {
      head += `<th class="${thCls("__max")}" data-sort="__max" data-tip-title="Highest Match (Max)" data-tip-desc="Single highest scouted match score recorded for this robot. Click to sort.">Max${arrow("__max")}</th>`;
      head += `<th class="${thCls("__min")}" data-sort="__min" data-tip-title="Lowest Match (Min)" data-tip-desc="Single lowest scouted match score recorded for this robot. Click to sort.">Min${arrow("__min")}</th>`;
    }
  });
  head += `<th class="center has-tip" data-tip-title="Compare" data-tip-desc="Check up to 6 teams to compare side-by-side on the Compare tab.">Cmp</th><th class="center has-tip" data-tip-title="Add to Pick List" data-tip-desc="Quickly append this team to the active Pick List.">Pick</th></tr>`;
  table.querySelector("thead").innerHTML = head;

  table.querySelectorAll("thead th.sortable").forEach((th) => {
    th.onclick = () => {
      const k = th.dataset.sort;
      if (state.sortKey === k) state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
      else {
        state.sortKey = k;
        state.sortDir = k === "teamnum" || k === "__rank" ? "asc" : "desc";
      }
      renderDashboardTableView(true);
    };
  });

  const tbody = table.querySelector("tbody");
  if (sorted.length === 0) {
    tbody.innerHTML = `<tr><td colspan="34" class="empty-state">No teams match the current filter.</td></tr>`;
    return;
  }

  const cmpSet = new Set(state.compareTeams);
  const dec = state.statMode === "max" || state.statMode === "min" || state.statMode === "sum" ? 0 : 1;

  const renderBodyHtml = () => {
    tbody.innerHTML = sorted.map((t, idx) => {
      const isCmp = cmpSet.has(t.teamnum);
      const isMy = Boolean(state.myTeam && t.teamnum === state.myTeam);
      const isDnp = t.tier === "DNP" || struckSet.has(t.teamnum);
      const isKb = state.dashFocusIdx === idx;
      const off = t.official || officialTeamByNum(t.teamnum);
      const ratingVal = officialRatingValue(off);

      let eventCols = "";
      if (showApi) {
        const rkStr = off?.officialRank ? `#${off.officialRank}` : "—";
        const sleeperGap = (t.hasScouted && off?.officialRank && t.eventRank) ? (off.officialRank - t.eventRank) : 0;
        const rkTipAttr = sleeperGap >= 6
          ? ` data-tip-title="Team ${t.teamnum} · Sleeper Candidate" data-tip-desc="Scouted #${t.eventRank} vs Official #${off.officialRank} (+${sleeperGap} spots above official rank)."`
          : (off?.record ? ` data-tip-title="Team ${t.teamnum} · Official Rank ${rkStr}" data-tip-desc="Qualification record ${off.record.replace(/-0$/, "")}"` : "");
        const recStr = off?.record ? off.record.replace(/-0$/, "") : "—";
        const oprStr = ratingVal !== null ? fmtNum(ratingVal, 1) : "—";
        const ccwmVal = off?.ccwm;
        const ccwmStr = ccwmVal !== null && ccwmVal !== undefined ? `${ccwmVal > 0 ? "+" : ""}${fmtNum(ccwmVal, 0)}` : "—";
        const ccwmColor = ccwmVal > 15 ? "var(--green)" : (ccwmVal < -25 ? "var(--danger)" : "var(--ink-secondary)");
        eventCols = `<td class="mono" style="color:${sleeperGap >= 6 ? "var(--green)" : "var(--ink-secondary)"};"${rkTipAttr}>${esc(rkStr)}</td>`;
        if (isDetailedPreset) {
          eventCols += `<td class="mono" style="font-size:0.86em; color:var(--ink-muted);">${esc(recStr)}</td>`;
        }
        eventCols += `<td class="cell-strong">${esc(oprStr)}</td>`;
        if (isDetailedPreset) {
          eventCols += `<td class="mono" style="color:${ccwmColor};" ${off?.dpr != null ? `data-tip-title="CCWM Breakdown" data-tip-desc="OPR ${fmtNum(off.opr, 1)} − DPR ${fmtNum(off.dpr, 1)} = ${ccwmStr}"` : ""}>${esc(ccwmStr)}</td>`;
        }
      }

      let fitCell = "";
      if (state.showCustomFit && fitMap) {
        const fv = fitMap.get(t.teamnum) ?? 0;
        fitCell = `<td class="cell-strong" style="color:var(--accent);">${fmtNum(fv, 1)}</td>`;
      }

      let cells = "";
      colKeys.forEach((ck) => {
        const meta = catalogByKey(ck);
        if (!meta) return;
        if (!t.hasScouted) {
          cells += `<td class="mono" style="color:var(--ink-muted);">—</td>`;
          if (ck === primaryKey && showCeilingFloor) {
            cells += `<td class="mono" style="color:var(--ink-muted);">—</td><td class="mono" style="color:var(--ink-muted);">—</td>`;
          }
          return;
        }
        const shaded = shouldShadeColumn(ck, meta, state.preset);
        const dynPct = dynamicPctMaps.get(ck)?.get(t.teamnum);

        if (meta.kind === "numeric") {
          const st = t.stats[ck];
          const val = st ? (st[state.statMode] ?? st.mean) : 0;
          const pct = dynPct ?? (st ? st.percentile : 50);
          const cls = shaded ? `pct-cell ${pctBandClass(pct)}` : (ck === primaryKey ? "cell-strong" : "mono");
          const tipDesc = st
            ? `${shaded ? `${pctBandLabel(pct)} in event · ` : ""}Avg ${fmtNum(st.mean)} · Last 3: ${fmtNum(st.last3Mean)} · Med ${fmtNum(st.median)} · Range ${fmtNum(st.min, 0)}–${fmtNum(st.max, 0)}`
            : "";
          let trendBadge = "";
          if (ck === primaryKey && state.showTrend && state.statMode === "mean" && t.activeMatches >= 2) {
            if (t.trendDelta >= 4.0) trendBadge = `<span class="trend-up">▲</span>`;
            else if (t.trendDelta <= -4.0) trendBadge = `<span class="trend-dn">▼</span>`;
          }
          cells += `<td class="${cls}" data-tip-title="Team ${t.teamnum} · ${esc(meta.label)}" data-tip-desc="${esc(tipDesc)}">${fmtNum(val, dec)}${trendBadge}</td>`;
          if (ck === primaryKey && showCeilingFloor) {
            cells += `<td class="mono">${fmtNum(t.primaryMax, 0)}</td>`;
            cells += `<td class="mono" style="color:var(--ink-muted);">${fmtNum(t.primaryMin, 0)}</td>`;
          }
        } else if (meta.kind === "bool") {
          const r = t.rates[ck];
          const pct = dynPct ?? (r?.percentile ?? 50);
          const cls = shaded ? `pct-cell ${pctBandClass(pct)}` : "mono";
          cells += `<td class="${cls}" data-tip-title="Team ${t.teamnum} · ${esc(meta.label)}" data-tip-desc="${r?.count || 0} of ${r?.total || 0} matches (${Math.round(r?.percent ?? 0)}%)${shaded ? ` · ${pctBandLabel(pct)}` : ""}">${Math.round(r?.percent ?? 0)}%</td>`;
        } else if (meta.kind === "enum") {
          const e = t.enums[ck];
          cells += `<td class="mono" data-tip-title="Team ${t.teamnum} · ${esc(meta.label)}" data-tip-desc="Success rate ${Math.round(e?.successRate ?? 0)}% · Most common: ${esc(e?.topValue || "None")}">${Math.round(e?.successRate ?? 0)}%<span class="cell-sub">${esc(e?.topValue || "None")}</span></td>`;
        }
      });

      const nickTip = t.nickname || off?.nickname ? `${t.teamnum} · ${t.nickname || off.nickname}` : `Team ${t.teamnum}`;
      const tierTag = t.tier ? `<span class="tier-badge tier-${esc(t.tier)}">${esc(t.tier)}</span>` : "";
      const rowClasses = [isCmp ? "is-compared" : "", isMy ? "is-my-team-row" : "", isDnp ? "is-dnp-row" : "", isKb ? "kb-focus" : ""].filter(Boolean).join(" ");

      return `<tr class="${rowClasses}" data-team-row="${t.teamnum}">
        <td class="sticky-rank">${idx + 1}</td>
        <td class="sticky-team">
          <button class="team-link" data-open-team="${t.teamnum}" title="${esc(nickTip)}">${t.teamnum}${tierTag}</button>
        </td>
        ${eventCols}
        ${fitCell}
        <td class="mono">${t.activeMatches}</td>
        ${cells}
        <td class="center"><input type="checkbox" class="cmp-check" data-toggle-cmp="${t.teamnum}" ${isCmp ? "checked" : ""} ${!t.hasScouted ? "disabled" : ""} aria-label="Compare team ${t.teamnum}"></td>
        <td class="center"><button class="btn btn-icon row-reveal" data-add-pick="${t.teamnum}" title="Add Team ${t.teamnum} to Pick List">+</button></td>
      </tr>`;
    }).join("");
  };

  if (animateFlip) animateTableFlip(tbody, "data-team-row", renderBodyHtml);
  else renderBodyHtml();

  tbody.querySelectorAll("[data-open-team]").forEach((b) => {
    b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam));
  });
  tbody.querySelectorAll("[data-toggle-cmp]").forEach((cb) => {
    cb.onchange = () => toggleCompareTeam(Number(cb.dataset.toggleCmp));
  });
  tbody.querySelectorAll("[data-add-pick]").forEach((b) => {
    b.onclick = () => addTeamToActivePickList(Number(b.dataset.addPick));
  });
  tbody.querySelectorAll("tr[data-team-row]").forEach((tr) => {
    tr.addEventListener("contextmenu", (e) => {
      openTeamContextMenu(e, Number(tr.dataset.teamRow));
    });
  });
}

// 1b. full single-team breakdown
function openTeamBreakdown(teamnum) {
  closePointPopover();
  hideTooltip();
  state.activeTeam = Number(teamnum);
  if (state.view !== "dashboard") switchView("dashboard");
  else renderTeamDetailView(state.activeTeam);
}

function getOrderedTeamListForStepper() {
  if (state.dashFilteredTeams.length > 1 && state.dashFilteredTeams.includes(state.activeTeam)) {
    return state.dashFilteredTeams;
  }
  const nums = new Set();
  (state.overview?.teams || []).forEach((tm) => nums.add(tm.teamnum));
  Object.values(state.officialTeams || {}).forEach((o) => nums.add(o.teamnum));
  return Array.from(nums).sort((a, b) => a - b);
}

function stepActiveTeam(delta) {
  if (state.activeTeam === null) return;
  const list = getOrderedTeamListForStepper();
  const idx = list.indexOf(state.activeTeam);
  if (idx < 0) return;
  const nextIdx = idx + delta;
  if (nextIdx >= 0 && nextIdx < list.length) {
    openTeamBreakdown(list[nextIdx]);
  }
}

function renderTeamMetaBar(teamnum, t, off) {
  const bar = document.getElementById("team-meta-bar");
  const savedMeta = teamMetaByNum(teamnum);
  const curTier = t?.tier || savedMeta?.tier || "";
  const curTags = new Set(t?.tags?.length ? t.tags : (savedMeta?.tags || []));
  const curNotes = t?.pitNotes || savedMeta?.pitNotes || "";
  const curNick = t?.nickname || savedMeta?.nickname || off?.nickname || "";

  bar.innerHTML = `
    <div class="toolbar-group">
      <label class="field-label">
        Tier
        <select class="field-select mono" id="meta-tier-select" style="height:26px; font-weight:700;">
          <option value="" ${curTier === "" ? "selected" : ""}>—</option>
          <option value="S" ${curTier === "S" ? "selected" : ""}>S</option>
          <option value="A" ${curTier === "A" ? "selected" : ""}>A</option>
          <option value="B" ${curTier === "B" ? "selected" : ""}>B</option>
          <option value="C" ${curTier === "C" ? "selected" : ""}>C</option>
          <option value="DNP" ${curTier === "DNP" ? "selected" : ""}>DNP</option>
        </select>
      </label>
      <div class="toolbar-group" style="gap:4px;">
        ${QUICK_TAGS.map((tg) => `<button class="tag-chip${curTags.has(tg) ? " active" : ""}" data-tag="${esc(tg)}">${esc(tg)}</button>`).join("")}
      </div>
    </div>
    <div class="toolbar-group" style="flex:1; min-width:220px; max-width:440px;">
      <input type="text" class="field-input" id="meta-pit-notes" value="${esc(curNotes)}" placeholder="Pit notes (drivetrain, mechanism, auto paths)…" style="flex:1; height:26px; font-size:0.82em;">
    </div>
  `;

  const persistMeta = async (tierVal, tagsArr, notesVal, msg) => {
    try {
      await apiFetch(`/api/teams/${teamnum}/meta`, {
        method: "PUT",
        body: { nickname: curNick, tier: tierVal, tags: tagsArr, pitNotes: notesVal },
      });
      if (msg) showToast(msg);
      await refreshAll();
    } catch (err) {
      showToast(`Failed to save team metadata: ${err.message}`, true);
    }
  };

  document.getElementById("meta-tier-select").onchange = (e) => {
    persistMeta(e.target.value, Array.from(curTags), document.getElementById("meta-pit-notes").value, `Team ${teamnum} tier updated`);
  };
  bar.querySelectorAll("[data-tag]").forEach((btn) => {
    btn.onclick = () => {
      const tg = btn.dataset.tag;
      if (curTags.has(tg)) curTags.delete(tg);
      else curTags.add(tg);
      persistMeta(document.getElementById("meta-tier-select").value, Array.from(curTags), document.getElementById("meta-pit-notes").value);
    };
  });
  const notesInput = document.getElementById("meta-pit-notes");
  notesInput.onchange = () => {
    persistMeta(document.getElementById("meta-tier-select").value, Array.from(curTags), notesInput.value, `Saved pit notes for Team ${teamnum}`);
  };
}

function renderTeamDetailView(teamnum) {
  closePointPopover();
  hideTooltip();
  const t = teamByNum(teamnum);
  const off = officialTeamByNum(teamnum);
  if (!t && !off) {
    state.activeTeam = null;
    renderDashboardTableView();
    return;
  }

  document.getElementById("dashboard-all-pane").style.display = "none";
  document.getElementById("dashboard-team-pane").style.display = "";

  const allTeamNums = new Map();
  (state.overview.teams || []).forEach((tm) => allTeamNums.set(tm.teamnum, `Team ${tm.teamnum} (Avg ${fmtNum(tm.primaryMean)})`));
  Object.values(state.officialTeams || {}).forEach((o) => {
    if (!allTeamNums.has(o.teamnum)) allTeamNums.set(o.teamnum, `Team ${o.teamnum} (Rank #${o.officialRank || "—"})`);
  });

  const switcher = document.getElementById("team-switcher-select");
  switcher.innerHTML = Array.from(allTeamNums.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([num, lbl]) => `<option value="${num}" ${num === teamnum ? "selected" : ""}>${esc(lbl)}</option>`)
    .join("");
  switcher.onchange = (e) => openTeamBreakdown(Number(e.target.value));

  const stepList = getOrderedTeamListForStepper();
  const stepIdx = stepList.indexOf(teamnum);
  const prevBtn = document.getElementById("team-prev-btn");
  const nextBtn = document.getElementById("team-next-btn");
  if (prevBtn && nextBtn) {
    prevBtn.disabled = stepIdx <= 0;
    nextBtn.disabled = stepIdx < 0 || stepIdx >= stepList.length - 1;
    prevBtn.onclick = () => stepActiveTeam(-1);
    nextBtn.onclick = () => stepActiveTeam(1);
  }

  const parts = [];
  const nick = t?.nickname || off?.nickname;
  if (nick) parts.push(nick);
  if (off?.officialRank) parts.push(`API Rank #${off.officialRank}${off.record ? ` (${off.record})` : ""}`);
  const rVal = officialRatingValue(off);
  if (rVal !== null) parts.push(`${off?.epaTotal != null ? "EPA" : "OPR"} ${fmtNum(rVal, 1)}`);
  if (off?.ccwm != null) parts.push(`CCWM ${off.ccwm > 0 ? "+" : ""}${fmtNum(off.ccwm, 1)}`);
  if (t) parts.push(`Scout #${t.eventRank}/${state.overview.kpis.teamCount} · ${t.activeMatches} scouted`);
  else parts.push("Not scouted yet");
  document.getElementById("team-rank-label").textContent = parts.join(" · ");

  // Show quick compare button only when My Team is configured
  const vsBtn = document.getElementById("team-vs-myteam-btn");
  if (t && state.myTeam && teamnum !== state.myTeam && teamByNum(state.myTeam)) {
    vsBtn.style.display = "";
    vsBtn.textContent = `vs ${state.myTeam}`;
    vsBtn.onclick = () => {
      state.compareTeams = [state.myTeam, teamnum];
      localStorage.setItem("sc_compare", JSON.stringify(state.compareTeams));
      state.compareSubtab = "teams";
      renderHeader();
      switchView("compare");
    };
  } else {
    vsBtn.style.display = "none";
  }

  const cmpBtn = document.getElementById("team-toggle-compare-btn");
  cmpBtn.disabled = !t;
  const isCmp = state.compareTeams.includes(teamnum);
  cmpBtn.textContent = isCmp ? "In Compare" : "+ Compare";
  cmpBtn.classList.toggle("btn-toggled", isCmp);
  cmpBtn.onclick = () => {
    if (!t) return;
    toggleCompareTeam(teamnum);
    renderTeamDetailView(teamnum);
  };
  document.getElementById("team-add-pick-btn").onclick = () => addTeamToActivePickList(teamnum);

  renderTeamMetaBar(teamnum, t, off);

  destroyChartsByPrefix("team_");
  const phases = state.config.phases || [];

  if (!t) {
    const kpiCells = [
      { l: "API Rank", v: off.officialRank ? `#${off.officialRank}` : "—" },
      { l: "Record", v: off.record || "—" },
      { l: "OPR", v: off.opr != null ? fmtNum(off.opr, 1) : "—" },
      { l: "DPR", v: off.dpr != null ? fmtNum(off.dpr, 1) : "—" },
      { l: "CCWM", v: off.ccwm != null ? `${off.ccwm > 0 ? "+" : ""}${fmtNum(off.ccwm, 1)}` : "—" },
      { l: "Auto OPR", v: off.autoOpr != null ? fmtNum(off.autoOpr, 1) : "—" },
      { l: "Tele OPR", v: off.teleopOpr != null ? fmtNum(off.teleopOpr, 1) : "—" },
      { l: "Played", v: String(off.matchesPlayed || 0) },
    ];
    document.getElementById("team-kpi-grid").innerHTML = kpiCells
      .map((c) => `<div class="kpi-cell"><div class="kpi-label">${esc(c.l)}</div><div class="kpi-value">${esc(c.v)}</div></div>`)
      .join("");
    document.getElementById("team-charts-grid").innerHTML = "";
    document.getElementById("team-matches-title").textContent = `Official Qual Matches for Team ${teamnum} (No Scout .txt Files Yet)`;

    const officialList = Object.entries(state.qualMatchMap || {})
      .filter(([, m]) => (m.redTeams || []).includes(teamnum) || (m.blueTeams || []).includes(teamnum))
      .sort((a, b) => Number(a[0]) - Number(b[0]));

    const tbl = document.getElementById("team-matches-table");
    tbl.querySelector("thead").innerHTML = `<tr>
      <th class="left">Match</th><th class="left">Side</th><th class="left">Official Score</th><th class="center">Prep / Video</th>
    </tr>`;
    tbl.querySelector("tbody").innerHTML = officialList.length
      ? officialList.map(([mnum, om]) => {
        const side = (om.redTeams || []).includes(teamnum) ? "red" : "blue";
        const scoreStr = om.redScore != null ? `${om.redScore} – ${om.blueScore}` : "Upcoming";
        const ytBtn = om.hasVideo
          ? `<a class="btn btn-sm btn-yt" href="${esc(matchYoutubeHref(om.matchKey, om.videoKey))}" target="_blank" rel="noopener noreferrer" data-tip-title="Open on YouTube" data-tip-desc="Open this match directly on YouTube in a new tab.">YT ↗</a>`
          : "";
        return `<tr>
          <td class="left mono" style="font-weight:700;">${esc(om.label || `Quals ${mnum}`)}</td>
          <td class="left"><span class="alliance-pill alliance-${side}">${side}</span></td>
          <td class="left mono">${esc(scoreStr)}</td>
          <td class="center"><div class="action-group">
            <button class="btn btn-sm" data-prep-match="${esc(om.matchKey)}">Prep</button>
            <button class="btn btn-sm btn-watch" data-watch-match="${esc(om.matchKey)}">▶ Watch</button>
            ${ytBtn}
          </div></td>
        </tr>`;
      }).join("")
      : `<tr><td colspan="4" class="empty-state">No matches found for Team ${teamnum}.</td></tr>`;
    tbl.querySelectorAll("[data-watch-match]").forEach((b) => { b.onclick = () => openMatchVideoModal(b.dataset.watchMatch); });
    tbl.querySelectorAll("[data-prep-match]").forEach((b) => { b.onclick = () => openStrategyForMatch(b.dataset.prepMatch); });
    return;
  }

  const primaryKey = state.config.primaryMetric;
  const last3 = t.stats?.[primaryKey]?.last3Mean ?? t.primaryMean;
  const enumKey = state.config.primaryEnumField || "endgame";
  const enumInfo = t.enums[enumKey];
  const scoreSeries = (t.matchHistory || []).map((m) => Number(m.computed?.[primaryKey] ?? 0));
  const sparkHtml = buildSparklineSvg(scoreSeries);
  const kpiCells = [
    { l: "Avg Pts", v: fmtNum(t.primaryMean), extra: sparkHtml },
    { l: "Last 3", v: fmtNum(last3) },
    { l: "Max / Min", v: `${fmtNum(t.primaryMax, 0)} / ${fmtNum(t.primaryMin, 0)}` },
    ...(off ? [
      { l: off.epaTotal != null ? "API EPA" : "API OPR", v: rVal !== null ? fmtNum(rVal, 1) : "—" },
      { l: "CCWM", v: off.ccwm != null ? `${off.ccwm > 0 ? "+" : ""}${fmtNum(off.ccwm, 1)}` : "—" },
    ] : [
      { l: "Median", v: fmtNum(t.primaryMedian) },
      { l: "Consistency", v: `${fmtNum(t.consistency, 0)}%` },
    ]),
    ...phases.slice(0, 2).map((p) => ({ l: `${p.label} Avg`, v: fmtNum(t.phaseAvg[p.key] || 0) })),
    { l: `${catalogByKey(enumKey)?.shortLabel || "Endgame"} %`, v: `${Math.round(enumInfo?.successRate ?? 0)}%` },
  ].slice(0, 8);
  document.getElementById("team-kpi-grid").innerHTML = kpiCells
    .map((c) => `<div class="kpi-cell"><div class="kpi-label">${esc(c.l)}</div><div class="kpi-value"><span>${esc(c.v)}</span>${c.extra || ""}</div></div>`)
    .join("");

  const detailConfigs = state.config.teamDetailCharts || [];
  const cards = [
    { id: "team_phase", title: "Points by Phase (Per Match)", kind: "phase" },
    ...detailConfigs.map((dc) => ({ id: `team_${dc.key}`, title: dc.label, kind: dc.type, def: dc })),
  ].slice(0, 4);

  const grid = document.getElementById("team-charts-grid");
  grid.innerHTML = cards.map((c) => `
    <div class="chart-card">
      <div class="chart-card-head"><span class="chart-card-title">${esc(c.title)}</span></div>
      <div class="chart-card-wrap"><canvas id="canvas-${esc(c.id)}"></canvas></div>
    </div>
  `).join("");

  cards.forEach((c) => {
    const canvas = document.getElementById(`canvas-${c.id}`);
    if (c.kind === "phase") {
      renderTeamPhaseBar(c.id, canvas, t, state.config, (m) => {
        const om = state.qualMatchMap?.[String(m.matchnum)];
        if (om?.matchKey) openMatchVideoModal(om.matchKey);
        else if (m.id) openRecordRawModal(m.id);
      });
    } else if (c.kind === "lines") {
      const mdefs = (c.def.metrics || []).map(catalogByKey).filter(Boolean);
      renderTeamLinesChart(c.id, canvas, t, mdefs, showPointPopover);
    } else if (c.kind === "enum") {
      const emeta = catalogByKey(c.def.field);
      renderTeamEnumBar(c.id, canvas, t, c.def.field, emeta?.enumValues || ["None"]);
    }
  });

  const fields = (state.config.fields || []).filter((f) => f.showInTable !== false);
  const hasEvent = Boolean(state.event);
  document.getElementById("team-matches-title").textContent = `Match-by-Match Numbers & Scout Notes (${t.matchHistory.length})`;

  const tbl = document.getElementById("team-matches-table");
  tbl.querySelector("thead").innerHTML = `<tr>
    <th class="left has-tip" data-tip-title="Match Number" data-tip-desc="Qualification match number recorded by our scouter.">Match</th>
    <th class="left has-tip" data-tip-title="Alliance Side" data-tip-desc="Red or Blue alliance station for this match.">Side</th>
    ${hasEvent ? `<th class="center has-tip" data-tip-title="Official API Score" data-tip-desc="Final Red–Blue alliance score from The Blue Alliance.">API Score</th>` : ""}
    <th class="has-tip" data-tip-title="Scouted Total" data-tip-desc="Total points recorded by our scouter for this robot in this match.">Scout Tot</th>
    ${phases.map((p) => `<th class="has-tip" data-tip-title="${esc(p.label)} Points" data-tip-desc="Scouted points scored during ${esc(p.label)} in this match.">${esc(p.label)}</th>`).join("")}
    ${fields.map((f) => `<th class="has-tip" data-tip-title="${esc(f.label)}" data-tip-desc="${esc(metricDefinition(catalogByKey(f.key) || { ...f, kind: f.type === "bool" ? "bool" : f.type === "enum" ? "enum" : "numeric" }, true))}">${esc((f.shortLabel || f.key).replace(/%$/, ""))}</th>`).join("")}
    <th class="left">Scouter</th>
    <th class="left">Notes</th>
    <th class="center">Actions</th>
  </tr>`;

  tbl.querySelector("tbody").innerHTML = (t.matchHistory || []).map((m) => {
    const om = state.qualMatchMap?.[String(m.matchnum)];
    const apiCell = hasEvent
      ? `<td class="center mono">${om && om.redScore != null ? `<span class="score-red">${om.redScore}</span>–<span class="score-blue">${om.blueScore}</span>` : "—"}</td>`
      : "";
    const watchBtn = om
      ? `<button class="btn btn-sm btn-watch" data-watch-match="${esc(om.matchKey)}" data-tip-title="Watch Match Video" data-tip-desc="Play official YouTube video & breakdown inside the app.">▶</button>`
      : "";
    const ytBtn = om?.hasVideo
      ? `<a class="btn btn-sm btn-yt" href="${esc(matchYoutubeHref(om.matchKey, om.videoKey))}" target="_blank" rel="noopener noreferrer" data-tip-title="Open on YouTube" data-tip-desc="Open this match directly on YouTube in a new tab.">YT ↗</a>`
      : "";
    const outBtn = `<button class="btn btn-sm${m.is_outlier ? " btn-danger" : ""}" data-toggle-outlier="${m.id}" data-is-out="${m.is_outlier ? "1" : "0"}" title="${m.is_outlier ? "Unflag outlier" : "Flag broken/dead robot match as outlier"}">${m.is_outlier ? "Outlier" : "Flag"}</button>`;
    return `<tr class="${m.is_outlier ? "is-outlier-row" : ""}">
      <td class="left mono" style="font-weight:700;">M${m.matchnum}</td>
      <td class="left"><span class="alliance-pill alliance-${esc(m.color)}">${esc(m.color)}</span></td>
      ${apiCell}
      <td class="cell-strong">${fmtNum(m.computed[primaryKey] ?? 0, 0)}</td>
      ${phases.map((p) => `<td class="mono">${fmtNum(m.phasePoints[p.key] ?? 0, 0)}</td>`).join("")}
      ${fields.map((f) => {
        const v = m.values[f.key];
        const disp = typeof v === "boolean" ? (v ? "Y" : "—") : v;
        return `<td class="mono">${esc(disp)}</td>`;
      }).join("")}
      <td class="left">${esc(m.scoutername)}</td>
      <td class="left" style="white-space:normal; min-width:175px;">${esc(m.notes || "—")}</td>
      <td class="center"><div class="action-group">
        ${watchBtn}
        ${ytBtn}
        <button class="btn btn-sm" data-view-raw="${m.id}" title="View raw .txt file">.txt</button>
        ${outBtn}
      </div></td>
    </tr>`;
  }).join("");

  tbl.querySelectorAll("[data-watch-match]").forEach((b) => { b.onclick = () => openMatchVideoModal(b.dataset.watchMatch); });
  tbl.querySelectorAll("[data-view-raw]").forEach((b) => { b.onclick = () => openRecordRawModal(Number(b.dataset.viewRaw)); });
  tbl.querySelectorAll("[data-toggle-outlier]").forEach((b) => {
    b.onclick = async () => {
      try {
        const id = Number(b.dataset.toggleOutlier);
        const nextOut = b.dataset.isOut !== "1";
        await apiFetch(`/api/records/${id}/outlier`, { method: "POST", body: { isOutlier: nextOut, reason: nextOut ? "Flagged in review" : "" } });
        showToast(nextOut ? "Flagged match as outlier (toggle Exclude Outliers in Settings)" : "Removed outlier flag");
        await refreshAll();
      } catch (err) {
        showToast(err.message, true);
      }
    };
  });
}

// 2. Compare and matchup
function renderCompareSection() {
  document.querySelectorAll("#compare-subtabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.csub === state.compareSubtab);
  });
  document.getElementById("compare-teams-pane").style.display = state.compareSubtab === "teams" ? "" : "none";
  document.getElementById("compare-strategy-pane").style.display = state.compareSubtab === "strategy" ? "" : "none";

  if (state.compareSubtab === "teams") {
    renderCompareView();
  } else {
    destroyChartsByPrefix("cmp_");
    state.compareChartSig = "";
    renderStrategyView();
  }
}

function openStrategyForMatch(matchKey) {
  state.strategyMatchKey = matchKey;
  state.compareSubtab = "strategy";
  switchView("compare");
}

function toggleCompareTeam(teamnum) {
  const n = Number(teamnum);
  const idx = state.compareTeams.indexOf(n);
  if (idx >= 0) {
    state.compareTeams.splice(idx, 1);
  } else {
    if (state.compareTeams.length >= 6) {
      showToast("You can compare up to 6 teams at once.", true);
      return;
    }
    state.compareTeams.push(n);
  }
  localStorage.setItem("sc_compare", JSON.stringify(state.compareTeams));
  renderHeader();
  if (state.view === "compare" && state.compareSubtab === "teams") renderCompareView();
  else if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
}

function renderCompareView() {
  const tokens = getThemeTokens();
  const teams = state.compareTeams.map(teamByNum).filter(Boolean);
  const available = (state.overview.teams || []).filter((t) => !state.compareTeams.includes(t.teamnum));

  document.getElementById("compare-chips").innerHTML = teams.map((t, i) => {
    const color = tokens.series[i % tokens.series.length];
    const glyph = SHAPE_GLYPHS[POINT_STYLES[i % POINT_STYLES.length]] || "●";
    const isMy = t.teamnum === state.myTeam;
    return `<span class="team-chip" style="${isMy ? "border-color:var(--my-team-border); background:var(--my-team-bg);" : ""}">
      <span style="color:${color}; font-size:0.95em;">${glyph}</span>
      <button class="team-link" style="font-size:0.96em;" data-open-team="${t.teamnum}">${t.teamnum}${isMy ? "★" : ""}</button>
      <span class="mono" style="font-size:0.76em; color:var(--ink-muted); font-weight:500;">${fmtNum(t.primaryMean)}</span>
      <button class="chip-x" data-rm-cmp="${t.teamnum}" aria-label="Remove Team ${t.teamnum}">×</button>
    </span>`;
  }).join("");

  document.querySelectorAll("[data-rm-cmp]").forEach((b) => { b.onclick = () => toggleCompareTeam(Number(b.dataset.rmCmp)); });
  document.querySelectorAll("#compare-chips [data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });
  document.querySelectorAll("#compare-chips .team-chip").forEach((chip) => {
    chip.addEventListener("contextmenu", (e) => {
      const btn = chip.querySelector("[data-open-team]");
      if (btn) openTeamContextMenu(e, Number(btn.dataset.openTeam));
    });
  });

  const addSel = document.getElementById("compare-add-select");
  addSel.innerHTML = `<option value="">+ Add team…</option>` +
    available.map((t) => `<option value="${t.teamnum}">Team ${t.teamnum} (Avg ${fmtNum(t.primaryMean)})</option>`).join("");
  addSel.onchange = (e) => {
    if (e.target.value) toggleCompareTeam(Number(e.target.value));
    e.target.value = "";
  };

  const pillMetrics = (state.overview.catalog || [])
    .filter((m) => (m.kind === "numeric" || m.kind === "enum") && m.showInTable !== false)
    .sort((a, b) => (a.key === state.config.primaryMetric ? -1 : b.key === state.config.primaryMetric ? 1 : 0));
  const pillsEl = document.getElementById("compare-cat-pills");
  pillsEl.innerHTML = pillMetrics.map((m) => {
    const active = state.compareCharts.includes(m.key);
    return `<button class="cat-pill${active ? " active" : ""}" data-chart-key="${esc(m.key)}">${esc(m.shortLabel || m.label)}</button>`;
  }).join("");
  pillsEl.querySelectorAll(".cat-pill").forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.chartKey;
      const idx = state.compareCharts.indexOf(k);
      if (idx >= 0) {
        if (state.compareCharts.length === 1) return;
        state.compareCharts.splice(idx, 1);
      } else {
        state.compareCharts.push(k);
      }
      renderCompareView();
    };
  });

  const grid = document.getElementById("compare-charts-grid");
  if (teams.length === 0) {
    destroyChartsByPrefix("cmp_");
    state.compareChartSig = "";
    grid.innerHTML = `<div class="panel wide"><div class="empty-state">Select 1–6 teams above (or check teams on the Dashboard) to plot all category graphs side-by-side.</div></div>`;
    document.getElementById("compare-matrix-table").innerHTML = "";
    document.getElementById("compare-notes-grid").innerHTML = "";
    return;
  }

  const activeMetas = state.compareCharts.map(catalogByKey).filter(Boolean);
  const sig = `${teams.map((t) => t.teamnum).join(",")}|${state.theme}|${state.density}|${state.accent}|${state.excludeOutliers}`;
  const fullRebuild = state.compareChartSig !== sig || grid.querySelector(".empty-state");

  const mountChartCard = (meta, isWide) => {
    const card = document.createElement("div");
    card.className = `chart-card${isWide ? " wide" : ""}`;
    card.dataset.cmpMetric = meta.key;
    card.innerHTML = `
      <div class="chart-card-head">
        <span class="chart-card-title">${esc(meta.label)}</span>
        <span style="font-size:0.74em; color:var(--ink-muted);">${meta.kind === "enum" ? "Match counts" : "Click point for notes · Red badge = stacked"}</span>
      </div>
      <div class="chart-card-wrap"><canvas id="cmp-canvas-${esc(meta.key)}"></canvas></div>`;
    return card;
  };

  const drawMetricChart = (meta, canvas) => {
    const key = `cmp_${meta.key}`;
    if (meta.kind === "enum") {
      renderCompareEnumBar(key, canvas, teams, meta.key, meta.enumValues || ["None"]);
    } else {
      const avg = state.overview.eventAverages[meta.key] ?? NaN;
      renderCompareMetricLine(key, canvas, teams, meta.key, meta.label, avg, showPointPopover);
    }
  };

  if (fullRebuild) {
    destroyChartsByPrefix("cmp_");
    grid.innerHTML = "";
    activeMetas.forEach((meta, idx) => {
      const card = mountChartCard(meta, idx === 0 && activeMetas.length % 2 === 1);
      grid.appendChild(card);
      drawMetricChart(meta, card.querySelector("canvas"));
    });
    state.compareChartSig = sig;
  } else {
    const activeKeySet = new Set(activeMetas.map((m) => m.key));
    Array.from(grid.querySelectorAll(".chart-card[data-cmp-metric]")).forEach((card) => {
      const mk = card.dataset.cmpMetric;
      if (!activeKeySet.has(mk)) {
        destroyChart(`cmp_${mk}`);
        card.remove();
      }
    });
    activeMetas.forEach((meta, idx) => {
      const shouldBeWide = idx === 0 && activeMetas.length % 2 === 1;
      let card = grid.querySelector(`.chart-card[data-cmp-metric="${CSS.escape(meta.key)}"]`);
      if (!card) {
        card = mountChartCard(meta, shouldBeWide);
        grid.appendChild(card);
        drawMetricChart(meta, card.querySelector("canvas"));
      } else {
        card.classList.toggle("wide", shouldBeWide);
      }
    });
  }

  const numMetrics = (state.overview.catalog || []).filter((m) => m.kind === "numeric");
  const boolMetrics = (state.overview.catalog || []).filter((m) => m.kind === "bool");
  const hasEvent = Boolean(state.event);
  const pKey = state.config.primaryMetric;
  const rows = [
    ...(hasEvent ? [
      { label: "Official API Rank", get: (t) => t.official?.officialRank ?? null, fmt: (v) => (v ? `#${v}` : "—"), highlight: "min" },
      { label: hasAnyEpa() ? "Official EPA" : "Official OPR", get: (t) => officialRatingValue(t.official), fmt: (v) => (v != null ? fmtNum(v, 1) : "—"), highlight: "max" },
      { label: "Official CCWM (Margin)", get: (t) => t.official?.ccwm ?? null, fmt: (v) => (v != null ? `${v > 0 ? "+" : ""}${fmtNum(v, 1)}` : "—"), highlight: "max" },
    ] : []),
    { label: "Matches Scouted", get: (t) => t.activeMatches, fmt: (v) => String(v), highlight: false },
    { label: "Total Pts (Avg)", get: (t) => t.primaryMean, fmt: (v) => fmtNum(v), highlight: "max" },
    { label: "Recent Form (Last 3)", get: (t) => t.stats?.[pKey]?.last3Mean ?? t.primaryMean, fmt: (v) => fmtNum(v), highlight: "max" },
    { label: "Consistency", get: (t) => t.consistency, fmt: (v) => `${v}%`, highlight: "max" },
    { label: "Total Pts (Max)", get: (t) => t.primaryMax, fmt: (v) => fmtNum(v, 0), highlight: "max" },
    { label: "Total Pts (Min)", get: (t) => t.primaryMin, fmt: (v) => fmtNum(v, 0), highlight: "max" },
    ...numMetrics
      .filter((m) => m.key !== pKey)
      .map((m) => ({ label: `${m.label} (Avg)`, get: (t) => t.stats[m.key]?.mean ?? 0, fmt: (v) => fmtNum(v), highlight: "max" })),
    ...boolMetrics.map((m) => ({ label: `${m.label} %`, get: (t) => t.rates[m.key]?.percent ?? 0, fmt: (v) => `${Math.round(v)}%`, highlight: "max" })),
  ];

  const mat = document.getElementById("compare-matrix-table");
  mat.innerHTML = `
    <thead><tr>
      <th class="left">Metric</th>
      ${teams.map((t, i) => `<th><span style="color:${tokens.series[i % tokens.series.length]};">●</span> Team ${t.teamnum}${t.teamnum === state.myTeam ? "★" : ""}</th>`).join("")}
    </tr></thead>
    <tbody>
      ${rows.map((r) => {
        const vals = teams.map(r.get);
        const numericVals = vals.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
        let best = null;
        if (r.highlight && teams.length > 1 && numericVals.length > 0) {
          best = r.highlight === "min" ? Math.min(...numericVals) : Math.max(...numericVals);
        }
        return `<tr>
          <td class="left" style="font-weight:600;">${esc(r.label)}</td>
          ${vals.map((v) => {
            const isBest = best !== null && v === best && (r.highlight === "min" ? best > 0 : (best > 0 || r.label.includes("CCWM")));
            return `<td class="mono${isBest ? " best-val" : ""}">${esc(r.fmt(v))}</td>`;
          }).join("")}
        </tr>`;
      }).join("")}
    </tbody>
  `;

  document.getElementById("compare-notes-grid").innerHTML = teams.map((t, i) => {
    const color = tokens.series[i % tokens.series.length];
    const noted = (t.matchHistory || []).filter((m) => m.notes && m.notes.trim());
    return `<div class="note-col">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; border-bottom:1px solid var(--border-subtle); padding-bottom:5px;">
        <strong class="mono" style="color:${color};">Team ${t.teamnum}</strong>
        <span style="font-size:0.76em; color:var(--ink-muted);">${noted.length}/${t.matchHistory.length} w/ notes</span>
      </div>
      ${t.pitNotes ? `<div class="note-entry" style="color:var(--accent);"><strong>Pit:</strong> ${esc(t.pitNotes)}</div>` : ""}
      ${noted.length
        ? noted.map((m) => `<div class="note-entry"><span class="mono" style="font-weight:700;">M${m.matchnum}</span> <span style="color:var(--ink-muted);">(${esc(m.scoutername)}):</span> ${esc(m.notes)}</div>`).join("")
        : `<div style="font-size:0.84em; color:var(--ink-muted);">No scout notes recorded.</div>`}
    </div>`;
  }).join("");
}

// 2B. 3v3 matchup and partner finder
function getAllSelectableTeams() {
  const map = new Map();
  (state.overview?.teams || []).forEach((t) => map.set(t.teamnum, t.nickname || ""));
  Object.values(state.officialTeams || {}).forEach((o) => {
    if (!map.has(o.teamnum) || !map.get(o.teamnum)) map.set(o.teamnum, o.nickname || "");
  });
  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([teamnum, nickname]) => ({ teamnum, nickname }));
}

function getDefaultCaptainTeam() {
  if (state.synergyCaptain) return state.synergyCaptain;
  if (state.myTeam) return state.myTeam;
  const ranked = Object.values(state.officialTeams || {})
    .filter((o) => o && o.officialRank != null)
    .sort((a, b) => a.officialRank - b.officialRank);
  if (ranked.length) return ranked[0].teamnum;
  if (state.overview?.teams?.length) return state.overview.teams[0].teamnum;
  return null;
}

async function renderStrategyView() {
  const mt = state.myTeam;
  if (state.event && !state.matchData) {
    try {
      state.matchData = await apiFetch(`/api/event/matches?day1_cutoff=${state.day1Cutoff}`);
    } catch { /* offline */ }
  }

  const allMatches = state.matchData?.matches || [];
  const myMatches = mt ? allMatches.filter((m) => m.redTeams.includes(mt) || m.blueTeams.includes(mt)) : [];
  const sel = document.getElementById("strategy-match-select");

  if (allMatches.length) {
    const mkOpt = (m) => `<option value="${esc(m.matchKey)}" ${m.matchKey === state.strategyMatchKey ? "selected" : ""}>${esc(m.label)} (${m.redTeams.join(",")} vs ${m.blueTeams.join(",")})</option>`;
    sel.innerHTML = `<option value="">Custom 3v3…</option>`
      + (myMatches.length ? `<optgroup label="Team ${mt} Matches">${myMatches.map(mkOpt).join("")}</optgroup>` : "")
      + `<optgroup label="Event Matches">${allMatches.map(mkOpt).join("")}</optgroup>`;
    sel.style.display = "";
  } else {
    sel.innerHTML = `<option value="">Custom 3v3…</option>`;
    sel.style.display = "none";
  }

  if (!state.strategyMatchKey && state.strategyRed.length === 0 && state.strategyBlue.length === 0) {
    const preferred = myMatches.find((m) => m.status === "upcoming")
      || myMatches[0]
      || allMatches.find((m) => m.status === "upcoming")
      || allMatches.find((m) => m.hasVideo)
      || allMatches[0];
    if (preferred) {
      state.strategyMatchKey = preferred.matchKey;
      state.strategyRed = [...preferred.redTeams];
      state.strategyBlue = [...preferred.blueTeams];
      sel.value = preferred.matchKey;
    } else {
      const top = (state.overview?.teams || []).slice(0, 6).map((t) => t.teamnum);
      state.strategyRed = [top[0], top[2], top[4]].filter(Boolean);
      state.strategyBlue = [top[1], top[3], top[5]].filter(Boolean);
    }
  } else if (state.strategyMatchKey) {
    const found = allMatches.find((m) => m.matchKey === state.strategyMatchKey);
    if (found) {
      state.strategyRed = [...found.redTeams];
      state.strategyBlue = [...found.blueTeams];
      sel.value = found.matchKey;
    } else {
      state.strategyMatchKey = "";
    }
  }

  const selectable = getAllSelectableTeams();
  const buildOpts = (chosen) => `<option value="">—</option>` + selectable
    .map((t) => `<option value="${t.teamnum}" ${t.teamnum === chosen ? "selected" : ""}>${t.teamnum}${t.nickname ? ` · ${esc(truncName(t.nickname, 20))}` : ""}</option>`)
    .join("");

  for (let i = 0; i < 3; i++) {
    document.getElementById(`strat-red-${i}`).innerHTML = buildOpts(state.strategyRed[i]);
    document.getElementById(`strat-blue-${i}`).innerHTML = buildOpts(state.strategyBlue[i]);
  }

  // Populate Captain selector for Alliance Partner Finder
  const capSel = document.getElementById("synergy-captain-select");
  const capTeam = getDefaultCaptainTeam();
  if (capTeam && !state.synergyCaptain) state.synergyCaptain = capTeam;
  capSel.innerHTML = selectable
    .map((t) => `<option value="${t.teamnum}" ${t.teamnum === state.synergyCaptain ? "selected" : ""}>${t.teamnum}${t.nickname ? ` · ${esc(truncName(t.nickname, 18))}` : ""}</option>`)
    .join("");

  await Promise.all([loadAndRenderStrategyMatchup(), loadAndRenderSynergy()]);
}

async function loadAndRenderStrategyMatchup() {
  const bodyEl = document.getElementById("strategy-matchup-body");
  const watchBtn = document.getElementById("strategy-watch-btn");
  const red = state.strategyRed.filter(Boolean);
  const blue = state.strategyBlue.filter(Boolean);

  if (red.length === 0 && blue.length === 0) {
    bodyEl.innerHTML = `<div class="empty-state">Select teams or pick a match to compare alliances.</div>`;
    watchBtn.style.display = "none";
    return;
  }

  const prevRedProb = Number(bodyEl.dataset.prevRedProb ?? 50);
  let prevPhaseMap = {};
  try { prevPhaseMap = JSON.parse(bodyEl.dataset.prevPhaseWidths || "{}"); } catch { prevPhaseMap = {}; }

  try {
    const payload = state.strategyMatchKey
      ? { matchKey: state.strategyMatchKey, myTeam: state.myTeam, excludeOutliers: state.excludeOutliers }
      : { red, blue, myTeam: state.myTeam, excludeOutliers: state.excludeOutliers };
    const data = await apiFetch("/api/strategy/matchup", { method: "POST", body: payload });
    state.strategyMatchup = data;

    const mm = data.matchMeta;
    document.getElementById("strategy-briefing-title").textContent = mm
      ? `3v3 Matchup — ${mm.label}`
      : `3v3 Custom Matchup`;
    if (mm && mm.matchKey) {
      watchBtn.style.display = "";
      watchBtn.onclick = () => openMatchVideoModal(mm.matchKey);
    } else {
      watchBtn.style.display = "none";
    }

    const rp = data.blendedRedWinProb;
    const bp = data.blendedBlueWinProb;
    const favSide = rp >= 50 ? "Red" : "Blue";
    const favPct = Math.round(rp >= 50 ? rp : bp);
    const oprP = data.oprProjection;
    const scP = data.scoutProjection;
    const redMain = oprP.redTotal != null ? fmtNum(oprP.redTotal, 1) : fmtNum(scP.redTotal ?? 0, 1);
    const blueMain = oprP.blueTotal != null ? fmtNum(oprP.blueTotal, 1) : fmtNum(scP.blueTotal ?? 0, 1);
    const mainLbl = oprP.redTotal != null ? "API OPR" : "Scout Avg";
    const actualTag = mm && mm.redScore != null
      ? `<span class="mono" style="font-size:0.78em; color:var(--ink-secondary);">Actual: <strong class="score-red">${mm.redScore}</strong> – <strong class="score-blue">${mm.blueScore}</strong></span>`
      : "";

    const nextPhaseMap = {};
    const phaseHtml = (data.phaseBattle || []).map((pb) => {
      const rAbs = Math.max(0, pb.red);
      const bAbs = Math.max(0, pb.blue);
      const denom = Math.max(1, rAbs + bAbs);
      const rW = pb.key === "ccwm"
        ? Math.max(10, Math.min(90, 50 + (pb.delta / Math.max(40, Math.abs(pb.red) + Math.abs(pb.blue))) * 45))
        : (rAbs === 0 && bAbs === 0 ? 50 : Math.max(4, Math.min(96, (rAbs / denom) * 100)));
      nextPhaseMap[pb.key] = rW;
      const startW = prevPhaseMap[pb.key] ?? 50;
      const dStr = `${pb.delta > 0 ? "+" : ""}${fmtNum(pb.delta, 1)}`;
      const dColor = pb.delta > 0 ? "var(--red)" : (pb.delta < 0 ? "var(--blue)" : "var(--ink-muted)");
      return `<div class="phase-battle-row">
        <div class="phase-battle-head">
          <span class="score-red">${fmtNum(pb.red, 1)}</span>
          <span><strong>${esc(pb.label)}</strong> <span style="color:${dColor}; font-weight:700;">(${dStr})</span></span>
          <span class="score-blue">${fmtNum(pb.blue, 1)}</span>
        </div>
        <div class="phase-dual-bar">
          <span class="r" data-target-w="${rW}" style="width:${startW}%;"></span>
          <span class="b" data-target-w="${100 - rW}" style="width:${100 - startW}%;"></span>
        </div>
      </div>`;
    }).join("");

    const summaryRowsHtml = (data.comparisonRows || []).map((row) => {
      const dStr = row.delta == null ? "—" : `${row.delta > 0 ? "+" : ""}${fmtNum(row.delta, 1)}`;
      const dCol = row.delta > 0 ? "var(--red)" : (row.delta < 0 ? "var(--blue)" : "var(--ink-muted)");
      return `<tr>
        <td>${esc(row.label)}</td>
        <td class="score-red">${esc(row.red)}</td>
        <td class="score-blue">${esc(row.blue)}</td>
        <td style="color:${dCol}; font-weight:700;">${esc(dStr)}</td>
      </tr>`;
    }).join("");

    const renderRobotCards = (robots, side) => `
      <div class="robot-brief-col">
        ${robots.map((r) => `
          <div class="robot-brief-card ${side}${r.isMyTeam ? " is-my-team" : ""}">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
              <div>
                <button class="team-link" data-open-team="${r.teamnum}">${r.teamnum}</button>
                ${r.tier ? `<span class="tier-badge tier-${esc(r.tier)}" style="margin-left:4px;">${esc(r.tier)}</span>` : ""}
                <span style="font-size:0.82em; color:var(--ink-muted); margin-left:4px;">${esc(truncName(r.nickname, 26))}</span>
              </div>
              <span class="mono" style="font-size:0.8em; font-weight:700;">
                ${r.officialRank ? `#${r.officialRank}` : ""}${r.opr != null ? ` · OPR ${fmtNum(r.opr, 1)}` : ""}${r.ccwm != null ? ` · CCWM ${r.ccwm > 0 ? "+" : ""}${fmtNum(r.ccwm, 0)}` : ""}
              </span>
            </div>
            <div class="mono" style="font-size:0.78em; color:var(--ink-secondary); display:flex; gap:10px; flex-wrap:wrap;">
              ${r.scoutAvg != null
                ? `<span>Avg <strong>${fmtNum(r.scoutAvg, 1)}</strong> (L3: ${fmtNum(r.scoutLast3, 1)}, n=${r.scoutMatches})</span><span>End ${Math.round(r.endgameRate ?? 0)}%</span>`
                : `<span style="color:var(--ink-muted);">Not scouted</span>`}
              ${r.tags.length ? `<span>${esc(r.tags.join(", "))}</span>` : ""}
            </div>
            ${r.pitNotes ? `<div style="font-size:0.78em; color:var(--ink-muted);">Pit: ${esc(r.pitNotes)}</div>` : ""}
            ${r.latestNote ? `<div style="font-size:0.8em; color:var(--ink-secondary);">${esc(r.latestNote)}</div>` : ""}
          </div>
        `).join("")}
      </div>
    `;

    bodyEl.innerHTML = `
      <div class="strategy-scoreboard">
        <div class="sb-side red">
          <span class="sb-sub">RED · ${mainLbl}</span>
          <span class="sb-score">${redMain}</span>
          <span class="sb-sub">Scouted (${data.red.scoutCount}/3): ${data.red.scoutTotal != null ? fmtNum(data.red.scoutTotal, 1) : "—"}${data.red.ccwmTotal != null ? ` · CCWM ${data.red.ccwmTotal > 0 ? "+" : ""}${fmtNum(data.red.ccwmTotal, 0)}` : ""}</span>
        </div>
        <div class="win-gauge-wrap">
          <div class="mono" style="font-weight:700; font-size:0.94em; color:${rp >= 50 ? "var(--red)" : "var(--blue)"};">
            ${favSide} ${favPct}%
          </div>
          <div class="win-gauge-bar">
            <span class="win-gauge-red" data-target-w="${rp}" style="width:${prevRedProb}%;"></span>
            <span class="win-gauge-blue" data-target-w="${bp}" style="width:${100 - prevRedProb}%;"></span>
          </div>
          <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap; justify-content:center;">
            ${oprP.margin != null ? `<span class="mono" style="font-size:0.78em; color:var(--ink-muted);">Margin: ${oprP.margin > 0 ? "Red +" : "Blue +"}${fmtNum(Math.abs(oprP.margin), 1)}</span>` : ""}
            ${actualTag}
          </div>
        </div>
        <div class="sb-side blue">
          <span class="sb-sub">BLUE · ${mainLbl}</span>
          <span class="sb-score">${blueMain}</span>
          <span class="sb-sub">Scouted (${data.blue.scoutCount}/3): ${data.blue.scoutTotal != null ? fmtNum(data.blue.scoutTotal, 1) : "—"}${data.blue.ccwmTotal != null ? ` · CCWM ${data.blue.ccwmTotal > 0 ? "+" : ""}${fmtNum(data.blue.ccwmTotal, 0)}` : ""}</span>
        </div>
      </div>

      <div class="strategy-mid-grid">
        <div class="strategy-box">
          <div class="drawer-label">Phase Breakdown</div>
          <div class="phase-battle-list">${phaseHtml}</div>
        </div>
        <div class="strategy-box">
          <div class="drawer-label">Alliance Totals</div>
          <table class="alliance-summary-table">
            <thead>
              <tr><th>Metric</th><th class="score-red">Red</th><th class="score-blue">Blue</th><th>Diff</th></tr>
            </thead>
            <tbody>${summaryRowsHtml}</tbody>
          </table>
        </div>
      </div>

      <div class="robot-brief-grid">
        ${renderRobotCards(data.red.robots, "red")}
        ${renderRobotCards(data.blue.robots, "blue")}
      </div>
    `;

    bodyEl.dataset.prevRedProb = String(rp);
    bodyEl.dataset.prevPhaseWidths = JSON.stringify(nextPhaseMap);
    requestAnimationFrame(() => {
      bodyEl.querySelectorAll("[data-target-w]").forEach((bar) => {
        bar.style.width = `${bar.dataset.targetW}%`;
      });
    });

    bodyEl.querySelectorAll("[data-open-team]").forEach((b) => {
      b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam));
    });
  } catch (err) {
    bodyEl.innerHTML = `<div class="status-box err">${esc(err.message)}</div>`;
  }
}

async function loadAndRenderSynergy(animateFlip = false) {
  const cap = state.synergyCaptain || getDefaultCaptainTeam();
  const teamParam = cap ? `team=${cap}&` : "";
  const qs = `?${teamParam}mode=${state.synergyMode}&exclude_outliers=${state.excludeOutliers ? 1 : 0}`;
  try {
    state.synergyData = await apiFetch(`/api/strategy/synergy${qs}`);
    if (state.synergyData?.myTeam) {
      state.synergyCaptain = state.synergyData.myTeam;
      const capSel = document.getElementById("synergy-captain-select");
      if (capSel) capSel.value = String(state.synergyCaptain);
    }
    renderSynergyTable(animateFlip);
  } catch (err) {
    showToast(`Failed to compute partner synergy: ${err.message}`, true);
  }
}

function renderSynergyTable(animateFlip = false) {
  const sd = state.synergyData;
  if (!sd) return;
  document.querySelectorAll("#synergy-mode-tabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.synmode === state.synergyMode);
  });

  const mp = sd.myProfile;
  const captainNum = mp?.teamnum || state.synergyCaptain;
  const strip = document.getElementById("synergy-profile-strip");
  if (mp) {
    strip.innerHTML = `
      <div>
        <strong class="mono">Team ${mp.teamnum}${mp.nickname ? ` · ${esc(mp.nickname)}` : ""}</strong>
        <span class="mono" style="margin-left:8px; color:var(--ink-secondary);">
          ${mp.officialRank ? `#${mp.officialRank}` : ""}${mp.record ? ` (${esc(mp.record)})` : ""}
          ${mp.opr != null ? ` · OPR ${fmtNum(mp.opr, 1)}` : ""}${mp.ccwm != null ? ` · CCWM ${mp.ccwm > 0 ? "+" : ""}${fmtNum(mp.ccwm, 1)}` : ""}
          ${mp.scoutAvg != null ? ` · Avg ${fmtNum(mp.scoutAvg, 1)}` : ""}
        </span>
      </div>
      <div class="mono" style="font-size:0.86em; color:var(--ink-secondary);">
        Pct: Auto <strong>${mp.autoPct}%</strong> · Tele <strong>${mp.telePct}%</strong> · End <strong>${mp.endPct}%</strong>
      </div>
    `;
  } else {
    strip.innerHTML = "";
  }

  let list = sd.candidates || [];
  if (state.synergyHidePicked || state.hidePicked) {
    list = list.filter((c) => !c.picked && c.tier !== "DNP");
  }

  const tbody = document.querySelector("#synergy-table tbody");
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="14" class="empty-state">No available partner candidates.</td></tr>`;
    return;
  }

  const fitPctMap = computeEventPercentiles(list, (c) => c.teamnum, (c) => c.synergyScore);
  const struckSet = getStruckTeamSet();
  const visibleList = state.synergyShowAll ? list : list.slice(0, 20);

  const renderRows = () => {
    const moreRow = list.length > 20
      ? `<tr class="synergy-more-row"><td colspan="14">
          <button class="btn btn-sm" id="synergy-toggle-all-btn">
            ${state.synergyShowAll ? `Show top 20` : `Show all ${list.length} candidates`}
          </button>
        </td></tr>`
      : "";
    tbody.innerHTML = visibleList.map((c, idx) => {
      const noteBits = [];
      if (c.tags?.length) noteBits.push(c.tags.join(", "));
      if (c.pitNotes) noteBits.push(c.pitNotes);
      const noteText = noteBits.join(" · ") || "—";
      const fitPct = fitPctMap.get(c.teamnum) ?? 50;
      return `<tr class="${c.picked || c.tier === "DNP" ? "is-dnp-row" : ""}" data-syn-row="${c.teamnum}">
        <td class="center mono" style="color:var(--ink-muted);">${idx + 1}</td>
        <td class="left">
          <button class="team-link" data-open-team="${c.teamnum}">${c.teamnum}</button>
          ${c.tier ? `<span class="tier-badge tier-${esc(c.tier)}" style="margin-left:3px;">${esc(c.tier)}</span>` : ""}
          <span style="font-size:0.8em; color:var(--ink-muted); margin-left:4px;">${esc(truncName(c.nickname, 20))}</span>
          ${c.picked ? `<span class="tier-badge tier-B" style="margin-left:4px;">PICKED</span>` : ""}
        </td>
        <td class="mono">${c.officialRank ? `#${c.officialRank}` : "—"}</td>
        <td class="cell-strong">${c.opr != null ? fmtNum(c.opr, 1) : "—"}</td>
        <td class="mono" style="color:${c.ccwm > 15 ? "var(--green)" : (c.ccwm < -25 ? "var(--danger)" : "var(--ink-secondary)")};">${c.ccwm != null ? `${c.ccwm > 0 ? "+" : ""}${fmtNum(c.ccwm, 0)}` : "—"}</td>
        <td class="mono">${c.scoutAvg != null ? fmtNum(c.scoutAvg, 1) : "—"}</td>
        <td class="mono">${c.scoutLast3 != null ? fmtNum(c.scoutLast3, 1) : "—"}</td>
        <td class="mono">${c.autoAvg != null ? fmtNum(c.autoAvg, 1) : "—"}</td>
        <td class="mono">${c.teleAvg != null ? fmtNum(c.teleAvg, 1) : "—"}</td>
        <td class="mono">${c.endgameRate != null ? `${Math.round(c.endgameRate)}%` : "—"}</td>
        <td class="cell-strong">${c.combinedOpr != null ? fmtNum(c.combinedOpr, 1) : (c.combinedScout != null ? fmtNum(c.combinedScout, 1) : "—")}</td>
        <td class="pct-cell ${pctBandClass(fitPct)}" data-tip-title="Team ${c.teamnum} · Partner Fit" data-tip-desc="${pctBandLabel(fitPct)} among candidates (Fit ${fmtNum(c.synergyScore, 0)})">${fmtNum(c.synergyScore, 0)}</td>
        <td class="left" style="font-size:0.8em; color:var(--ink-secondary); max-width:200px; overflow:hidden; text-overflow:ellipsis;" title="${esc(noteText)}">${esc(truncName(noteText, 34))}</td>
        <td class="center"><div class="action-group">
          ${c.scoutMatches > 0 && captainNum && teamByNum(captainNum) ? `<button class="btn btn-sm row-reveal-soft" data-syn-vs="${c.teamnum}" title="Compare with Team ${captainNum}">Cmp</button>` : ""}
          <button class="btn btn-icon row-reveal" data-syn-pick="${c.teamnum}" title="Add Team ${c.teamnum} to Pick List">+</button>
        </div></td>
      </tr>`;
    }).join("") + moreRow;
  };

  if (animateFlip) animateTableFlip(tbody, "data-syn-row", renderRows);
  else renderRows();

  const toggleAllBtn = document.getElementById("synergy-toggle-all-btn");
  if (toggleAllBtn) {
    toggleAllBtn.onclick = () => {
      state.synergyShowAll = !state.synergyShowAll;
      renderSynergyTable();
    };
  }

  tbody.querySelectorAll("[data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });
  tbody.querySelectorAll("[data-syn-pick]").forEach((b) => { b.onclick = () => addTeamToActivePickList(Number(b.dataset.synPick)); });
  tbody.querySelectorAll("[data-syn-vs]").forEach((b) => {
    b.onclick = () => {
      if (!captainNum) return;
      state.compareTeams = [captainNum, Number(b.dataset.synVs)];
      localStorage.setItem("sc_compare", JSON.stringify(state.compareTeams));
      state.compareSubtab = "teams";
      window.scrollTo(0, 0);
      renderHeader();
      renderCompareSection();
    };
  });
  tbody.querySelectorAll("tr[data-syn-row]").forEach((tr) => {
    tr.addEventListener("contextmenu", (e) => {
      openTeamContextMenu(e, Number(tr.dataset.synRow));
    });
  });
}

// 3. Matches: match log, video, predictions, and raw files
function renderMatchesView() {
  document.querySelectorAll("#matches-subtabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.subtab === state.matchesSubtab);
  });
  document.getElementById("matches-log-pane").style.display = state.matchesSubtab === "log" ? "" : "none";
  document.getElementById("matches-raw-pane").style.display = state.matchesSubtab === "raw" ? "" : "none";

  if (state.matchesSubtab === "log") {
    loadAndRenderMatchLog();
  } else {
    loadAndRenderRawData();
  }
}

async function loadAndRenderMatchLog() {
  if (!state.event) {
    document.getElementById("matches-empty-sync").style.display = "";
    document.getElementById("matches-synced-content").style.display = "none";
    return;
  }
  document.getElementById("matches-empty-sync").style.display = "none";
  document.getElementById("matches-synced-content").style.display = "";

  try {
    state.matchData = await apiFetch(`/api/event/matches?day1_cutoff=${state.day1Cutoff}`);
    renderMatchLogContent();
  } catch (err) {
    showToast(`Failed to load match log: ${err.message}`, true);
  }
}

function renderMatchLogContent() {
  const md = state.matchData;
  if (!md || !md.event) return;

  const myTeam = md.myTeam || state.myTeam || null;
  const myFilterBtn = document.getElementById("mfilter-myteam-btn");
  if (myTeam) {
    myFilterBtn.style.display = "";
    myFilterBtn.textContent = `Team ${myTeam}`;
  } else {
    myFilterBtn.style.display = "none";
    if (state.matchFilter === "myteam") state.matchFilter = "all";
  }

  document.getElementById("day1-cutoff-select").value = String(state.day1Cutoff);
  document.getElementById("reveal-actual-wrap").style.display = state.day1Cutoff > 0 ? "inline-flex" : "none";
  document.getElementById("reveal-actual-check").checked = state.revealActual;

  document.querySelectorAll("#match-filter-tabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mfilter === state.matchFilter);
  });

  const outlookEl = document.getElementById("day2-outlook");
  const ms = md.myTeamSummary;
  const acc = md.predAccuracy || {};
  const d2Acc = md.day2Accuracy || {};
  const leaders = md.oprLeaders || [];

  let myTeamCard = "";
  if (myTeam && ms) {
    const remHtml = (ms.remainingMatches || []).length
      ? ms.remainingMatches.slice(0, 6).map((rm) => {
          const scoreTag = rm.predRedScore != null ? `${Math.round(rm.predRedScore)}–${Math.round(rm.predBlueScore)}` : "";
          return `<button class="mini-chip side-${rm.side}" data-prep-match="${esc(rm.matchKey)}" title="3v3 Matchup · Partners: ${rm.partners.join(", ")} · Opp: ${rm.opponents.join(", ")} · Pred ${scoreTag}">
            <span>${esc(rm.label.replace("Quals ", "Q"))}</span>
            <span style="color:${rm.winProb >= 50 ? "var(--green)" : "var(--danger)"};">${Math.round(rm.winProb)}%</span>
          </button>`;
        }).join("")
      : `<span style="font-size:0.8em; color:var(--ink-muted);">${state.day1Cutoff > 0 ? "No remaining Day 2 quals." : "Use Day 1 Cutoff to simulate Day 2 schedule."}</span>`;

    myTeamCard = `
      <div class="outlook-card">
        <div class="outlook-head">
          <span>Team ${myTeam}${ms.nickname ? ` · ${esc(ms.nickname)}` : ""}</span>
          <span class="mono" style="color:var(--ink);">
            ${ms.record ? `Rec ${esc(ms.record)}` : ""}${ms.opr != null ? ` · OPR ${fmtNum(ms.opr, 1)}` : ""}
            ${ms.remainingCount ? ` · Proj ${ms.projectedWins}-${ms.projectedLosses}` : ""}
          </span>
        </div>
        <div class="outlook-chips">${remHtml}</div>
      </div>`;
  }

  const accLine = acc.total
    ? `<div class="mono" style="font-size:1.12em; font-weight:700;">${acc.percent}% <span style="font-size:0.74em; font-weight:500; color:var(--ink-muted);">(${acc.correct}/${acc.total} quals)</span></div>`
    : `<div class="mono" style="color:var(--ink-muted);">No completed quals yet</div>`;

  const d2Line = state.day1Cutoff > 0 && d2Acc.total
    ? `<div style="font-size:0.8em; color:var(--accent); font-weight:600;">Day 2 out-of-sample (M${state.day1Cutoff + 1}–M${md.maxQualMatch}): ${d2Acc.correct}/${d2Acc.total} (${d2Acc.percent}%)</div>`
    : `<div style="font-size:0.78em; color:var(--ink-muted);">${esc(md.event.name)} · ${(md.event.sources || []).join(" + ")}</div>`;

  outlookEl.innerHTML = `
    ${myTeamCard}
    <div class="outlook-card">
      <div class="outlook-head">
        <span>${state.day1Cutoff > 0 ? `Day 1 Cutoff (M1–M${state.day1Cutoff})` : "Prediction Model"}</span>
        <span class="mono">${md.upcomingCount} upcoming</span>
      </div>
      ${accLine}
      ${d2Line}
    </div>
    <div class="outlook-card">
      <div class="outlook-head">
        <span>${state.day1Cutoff > 0 ? "Day 1 OPR Leaders" : "Top Event OPR / EPA"}</span>
        <span class="mono">Top ${Math.min(6, leaders.length)}</span>
      </div>
      <div class="outlook-chips">
        ${leaders.slice(0, 6).map((ld) => `<button class="mini-chip" data-open-team="${ld.teamnum}" title="${esc(ld.nickname || "")}">
          <strong>${ld.teamnum}</strong>
          <span style="color:var(--ink-muted);">${fmtNum(ld.opr, 1)}</span>
        </button>`).join("")}
      </div>
    </div>
  `;

  outlookEl.querySelectorAll("[data-prep-match]").forEach((b) => { b.onclick = () => openStrategyForMatch(b.dataset.prepMatch); });
  outlookEl.querySelectorAll("[data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });

  const q = state.matchSearch.trim().toLowerCase();
  const filtered = (md.matches || []).filter((m) => {
    if (state.matchFilter === "upcoming" && m.status !== "upcoming") return false;
    if (state.matchFilter === "myteam" && (!myTeam || (!m.redTeams.includes(myTeam) && !m.blueTeams.includes(myTeam)))) return false;
    if (state.matchFilter === "scouted" && m.scoutedCount === 0) return false;
    if (state.matchFilter === "playoffs" && m.compLevel === "qm") return false;
    if (!q) return true;
    const hay = `${m.label} ${m.matchKey} ${m.redTeams.join(" ")} ${m.blueTeams.join(" ")} ${m.scoutedRecords.map((r) => `${r.scoutername} ${r.notes}`).join(" ")}`.toLowerCase();
    return hay.includes(q);
  });

  document.getElementById("match-count-label").textContent = `${filtered.length} / ${md.matches.length}`;

  const tbody = document.querySelector("#match-log-table tbody");
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No matches match this filter.</td></tr>`;
    return;
  }

  const renderAlliance = (teams, side, scoutedSet) => `
    <div class="alliance-group">
      ${teams.map((tn) => {
        const isMy = Boolean(myTeam && tn === myTeam);
        const isSc = scoutedSet.has(tn);
        const off = officialTeamByNum(tn);
        const tip = `Team ${tn}${off?.nickname ? ` (${off.nickname})` : ""}${off?.opr != null ? ` · OPR ${fmtNum(off.opr, 1)}` : ""}${isSc ? " · Scouted" : ""}`;
        return `<button class="alliance-team-btn ${side}${isMy ? " is-my-team" : ""}" data-open-team="${tn}" title="${esc(tip)}">
          ${tn}${isSc ? `<span class="scout-dot" title="Scouted"></span>` : ""}
        </button>`;
      }).join("")}
    </div>
  `;

  const buildMatchExpandRowHtml = (m) => {
    const ytHref = matchYoutubeHref(m.matchKey, m.videoKey);
    const ytBtn = m.hasVideo
      ? `<a class="btn btn-sm btn-yt" href="${esc(ytHref)}" target="_blank" rel="noopener noreferrer" data-tip-title="Open on YouTube" data-tip-desc="Jump straight to this match's official YouTube video in a new tab.">YT ↗</a>`
      : "";
    return `<tr class="match-expand-row" data-expand-for="${esc(m.matchKey)}"><td colspan="7"><div class="match-expand-inner">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:7px; flex-wrap:wrap; gap:6px;">
        <strong style="font-size:0.84em;">${esc(m.label)} — Official API vs Our Scouted Entries</strong>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-sm" data-prep-match="${esc(m.matchKey)}">Open 3v3 Strategy Prep</button>
          <button class="btn btn-sm btn-watch" data-watch-match="${esc(m.matchKey)}">▶ Open Video &amp; Official Breakdown</button>
          ${ytBtn}
        </div>
      </div>
      <div class="match-expand-grid">
        ${m.scoutedRecords.map((sr) => `
          <div class="scout-card side-${esc(sr.side)}">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
              <div>
                <span class="alliance-pill alliance-${esc(sr.side)}">${esc(sr.side)}</span>
                <button class="team-link" style="margin-left:5px;" data-open-team="${sr.teamnum}">Team ${sr.teamnum}</button>
              </div>
              <div style="display:flex; align-items:center; gap:6px;">
                <strong class="mono">${fmtNum(sr.total, 0)} pts</strong>
                <button class="btn btn-sm" data-view-raw="${sr.id}" title="View raw .txt file">View .txt</button>
              </div>
            </div>
            <div class="mono" style="font-size:0.78em; color:var(--ink-secondary);">
              Auto ${fmtNum(sr.phasePoints?.auto ?? 0, 0)} · Tele ${fmtNum(sr.phasePoints?.teleop ?? 0, 0)} · End ${fmtNum(sr.phasePoints?.endgame ?? 0, 0)} · Scouter: ${esc(sr.scoutername)}
            </div>
            <div style="font-size:0.84em;">${esc(sr.notes || "No notes recorded.")}</div>
          </div>
        `).join("")}
      </div>
    </div></td></tr>`;
  };

  const wireExpandRowEvents = (container) => {
    container.querySelectorAll("[data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });
    container.querySelectorAll("[data-watch-match]").forEach((b) => { b.onclick = () => openMatchVideoModal(b.dataset.watchMatch); });
    container.querySelectorAll("[data-prep-match]").forEach((b) => { b.onclick = () => openStrategyForMatch(b.dataset.prepMatch); });
    container.querySelectorAll("[data-view-raw]").forEach((b) => { b.onclick = () => openRecordRawModal(Number(b.dataset.viewRaw)); });
  };

  const filteredByKey = new Map(filtered.map((m) => [m.matchKey, m]));

  tbody.innerHTML = filtered.map((m) => {
    const scoutedSet = new Set(m.scoutedTeams || []);
    const showActual = m.status === "completed" || (m.simulatedUpcoming && state.revealActual && m.actualRedScore !== null);
    const dispRed = m.status === "completed" ? m.redScore : m.actualRedScore;
    const dispBlue = m.status === "completed" ? m.blueScore : m.actualBlueScore;
    const dispWin = m.status === "completed" ? m.winner : m.actualWinner;

    let scoreHtml = "";
    if (m.status === "upcoming") {
      const revealSub = showActual
        ? `<div class="mono" style="font-size:0.75em; color:var(--ink-muted); margin-top:2px;">Actual: <span class="score-red">${dispRed}</span>–<span class="score-blue">${dispBlue}</span></div>`
        : "";
      scoreHtml = `<span class="upcoming-badge">${m.simulatedUpcoming ? "Day 2 · Upcoming" : "Upcoming"}</span>${revealSub}`;
    } else if (dispRed !== null && dispBlue !== null) {
      scoreHtml = `<div class="score-box">
        <span class="score-red${dispWin === "red" ? " score-win" : ""}">${dispRed}</span>
        <span style="color:var(--ink-muted);">–</span>
        <span class="score-blue${dispWin === "blue" ? " score-win" : ""}">${dispBlue}</span>
      </div>`;
    } else {
      scoreHtml = `<span style="color:var(--ink-muted);">—</span>`;
    }

    let predHtml = `<span style="color:var(--ink-muted);">—</span>`;
    if (m.predRedScore !== null && m.predBlueScore !== null && m.predRedWinProb !== null) {
      const rProb = Number(m.predRedWinProb);
      const favSide = rProb >= 50 ? "red" : "blue";
      const favPct = Math.round(favSide === "red" ? rProb : 100 - rProb);
      const favColor = favSide === "red" ? "var(--red)" : "var(--blue)";
      const accMark = showActual && m.predCorrect !== null
        ? (m.predCorrect ? `<span class="pred-tag-ok" title="Prediction correct">✓</span>` : `<span class="pred-tag-miss" title="Upset">✗</span>`)
        : "";
      const scoutPredLine = m.scoutPredCoverage > 0
        ? `<div style="font-size:0.74em; color:var(--ink-muted);">Scout avg (${m.scoutPredCoverage}/6): ${m.scoutPredRed ?? "—"}–${m.scoutPredBlue ?? "—"}</div>`
        : "";
      predHtml = `<div class="pred-cell" title="${esc(m.predSource || "Prediction")}">
        <div class="pred-line">
          <strong style="color:${favColor};">${favSide === "red" ? "Red" : "Blue"} ${favPct}%</strong>
          <span style="color:var(--ink-secondary);">${Math.round(m.predRedScore)}–${Math.round(m.predBlueScore)}</span>
          ${accMark}
        </div>
        <div class="pred-bar">
          <span class="pred-bar-red" style="width:${Math.max(2, Math.min(98, rProb))}%;"></span>
          <span class="pred-bar-blue" style="width:${Math.max(2, Math.min(98, 100 - rProb))}%;"></span>
        </div>
        ${scoutPredLine}
      </div>`;
    }

    const isExpanded = state.expandedMatchKeys.has(m.matchKey);
    const scoutCell = m.scoutedCount > 0
      ? `<button class="scout-pill-btn" data-toggle-expand="${esc(m.matchKey)}">
          ${m.scoutedCount} scouted
          ${m.scoutedRedSum != null ? `· R:${fmtNum(m.scoutedRedSum, 0)}` : ""}
          ${m.scoutedBlueSum != null ? `B:${fmtNum(m.scoutedBlueSum, 0)}` : ""}
          <span data-expand-caret>${isExpanded ? "▴" : "▾"}</span>
        </button>`
      : `<span style="font-size:0.8em; color:var(--ink-muted);">—</span>`;

    const hasMy = m.redTeams.includes(myTeam) || m.blueTeams.includes(myTeam);
    const ytHref = matchYoutubeHref(m.matchKey, m.videoKey);
    const videoBtn = m.hasVideo
      ? `<button class="btn btn-sm btn-watch" data-watch-match="${esc(m.matchKey)}" data-tip-title="Watch In-App" data-tip-desc="Play official FIRST YouTube video beside score breakdown & scouted notes.">▶ Watch</button>`
      : `<button class="btn btn-sm" data-watch-match="${esc(m.matchKey)}" data-tip-title="Match Details" data-tip-desc="View official score breakdown & scouted notes.">Details</button>`;
    const prepBtn = `<button class="btn btn-sm row-reveal-soft" data-prep-match="${esc(m.matchKey)}" data-tip-title="3v3 Strategy Prep" data-tip-desc="Load these 6 robots into the 3v3 Matchup simulator.">Prep</button>`;
    const scoreSub = showActual
      ? `Red ${m.redScore} – Blue ${m.blueScore}`
      : (m.predRedWinProb != null ? `Pred: ${m.predRedWinProb >= 50 ? "Red" : "Blue"} ${Math.round(m.predRedWinProb >= 50 ? m.predRedWinProb : 100 - m.predRedWinProb)}%` : "Upcoming");

    const mainRow = `<tr class="${hasMy ? "is-my-team-row" : ""}" data-match-row="${esc(m.matchKey)}" data-match-label="${esc(m.label)}" data-match-sub="${esc(scoreSub)}" data-match-yt="${esc(ytHref)}" data-match-hasvid="${m.hasVideo ? "1" : "0"}">
      <td class="left mono" style="font-weight:700;">${esc(m.label)}</td>
      <td>${renderAlliance(m.redTeams, "red", scoutedSet)}</td>
      <td>${renderAlliance(m.blueTeams, "blue", scoutedSet)}</td>
      <td class="center">${scoreHtml}</td>
      <td>${predHtml}</td>
      <td>${scoutCell}</td>
      <td class="center"><div class="action-group">${prepBtn}${videoBtn}</div></td>
    </tr>`;

    if (!isExpanded || m.scoutedCount === 0) return mainRow;
    return mainRow + buildMatchExpandRowHtml(m);
  }).join("");

  wireExpandRowEvents(tbody);
  const toggleMatchRowExpand = (mk, tr) => {
    const caret = tr?.querySelector("[data-expand-caret]");
    const existingNext = tr?.nextElementSibling;
    if (state.expandedMatchKeys.has(mk)) {
      state.expandedMatchKeys.delete(mk);
      if (existingNext?.classList.contains("match-expand-row")) existingNext.remove();
      if (caret) caret.textContent = "▾";
    } else {
      const mObj = filteredByKey.get(mk);
      if (!mObj || mObj.scoutedCount === 0) return;
      state.expandedMatchKeys.add(mk);
      tr.insertAdjacentHTML("afterend", buildMatchExpandRowHtml(mObj));
      if (tr.nextElementSibling) wireExpandRowEvents(tr.nextElementSibling);
      if (caret) caret.textContent = "▴";
    }
  };
  tbody.querySelectorAll("[data-toggle-expand]").forEach((b) => {
    b.onclick = () => toggleMatchRowExpand(b.dataset.toggleExpand, b.closest("tr"));
  });
  tbody.querySelectorAll(".alliance-team-btn[data-open-team]").forEach((btn) => {
    btn.addEventListener("contextmenu", (e) => {
      e.stopPropagation();
      openTeamContextMenu(e, Number(btn.dataset.openTeam));
    });
  });
  tbody.querySelectorAll("tr[data-match-row]").forEach((tr) => {
    tr.addEventListener("contextmenu", (e) => {
      const mk = tr.dataset.matchRow;
      const lbl = tr.dataset.matchLabel || mk;
      const sub = tr.dataset.matchSub || "";
      const yt = tr.dataset.matchYt;
      const mObj = filteredByKey.get(mk);
      const items = [
        { label: "Watch Video & Breakdown", hint: "▶", action: () => openMatchVideoModal(mk) },
        { label: "3v3 Matchup Prep", hint: "VS", action: () => openStrategyForMatch(mk) },
      ];
      if (mObj && mObj.scoutedCount > 0) {
        const exp = state.expandedMatchKeys.has(mk);
        items.push({
          label: exp ? "Collapse Scouted Notes" : `Expand Scouted Notes (${mObj.scoutedCount})`,
          hint: exp ? "▴" : "▾",
          action: () => toggleMatchRowExpand(mk, tr),
        });
      }
      if (tr.dataset.matchHasvid === "1" && yt) {
        items.push({ sep: true }, { label: "Open Video on YouTube", hint: "↗", href: yt });
      }
      openRowContextMenu(e, lbl, items, { subtitle: sub });
    });
  });
}

// 3b. raw scout files table
async function loadAndRenderRawData() {
  try {
    const res = await apiFetch("/api/records");
    state.rawRecords = res.records || [];
    renderRawTable();
  } catch (err) {
    showToast(`Failed to load raw data: ${err.message}`, true);
  }
}

function renderRawTable() {
  const q = state.rawSearch.trim().toLowerCase();
  const groupBy = state.rawGroupBy;
  const fields = (state.config.fields || []).filter((f) => f.showInTable !== false);
  const phases = state.config.phases || [];
  const primary = state.config.primaryMetric;
  const singleLabel = (f) => (f.shortLabel || f.key).replace(/%$/, "");

  const filtered = state.rawRecords.filter((r) => {
    if (!q) return true;
    return [r.matchnum, r.teamnum, r.color, r.scoutername, r.notes, JSON.stringify(r.values)].join(" ").toLowerCase().includes(q);
  });

  const sorted = [...filtered].sort((a, b) => {
    let av = a[state.rawSortKey];
    let bv = b[state.rawSortKey];
    if (state.rawSortKey === "__total") { av = a.computed[primary] ?? 0; bv = b.computed[primary] ?? 0; }
    else if (state.rawSortKey in a.values) { av = a.values[state.rawSortKey]; bv = b.values[state.rawSortKey]; }
    else if (state.rawSortKey in a.computed) { av = a.computed[state.rawSortKey]; bv = b.computed[state.rawSortKey]; }
    if (typeof av === "string" || typeof bv === "string") {
      return state.rawSortDir === "asc" ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
    }
    return state.rawSortDir === "asc" ? (Number(av) - Number(bv)) : (Number(bv) - Number(av));
  });

  document.getElementById("raw-count-label").textContent = `${sorted.length} / ${state.rawRecords.length} rows`;

  const arrow = (k) => (state.rawSortKey === k ? (state.rawSortDir === "desc" ? " ↓" : " ↑") : "");
  const cls = (k, extra = "") => `sortable${state.rawSortKey === k ? " sorted" : ""}${extra ? ` ${extra}` : ""}`;

  const table = document.getElementById("raw-table");
  table.classList.add("compact-table");
  table.querySelector("thead").innerHTML = `<tr>
    <th class="${cls("matchnum", "left")}" data-rsort="matchnum">M#${arrow("matchnum")}</th>
    <th class="${cls("teamnum", "left")}" data-rsort="teamnum">Team${arrow("teamnum")}</th>
    <th class="left">Side</th>
    <th class="${cls("__total")}" data-rsort="__total">Tot${arrow("__total")}</th>
    ${phases.map((p) => `<th>${esc(p.label.slice(0, 4))}</th>`).join("")}
    ${fields.map((f) => `<th class="${cls(f.key)}" data-rsort="${esc(f.key)}" title="${esc(f.label)}">${esc(singleLabel(f))}${arrow(f.key)}</th>`).join("")}
    <th class="${cls("scoutername", "left")}" data-rsort="scoutername">Scout${arrow("scoutername")}</th>
    <th class="left">Notes</th>
    <th class="center">Raw .txt</th>
    <th class="center">Del</th>
  </tr>`;

  table.querySelectorAll("thead th.sortable").forEach((th) => {
    th.onclick = () => {
      const k = th.dataset.rsort;
      if (state.rawSortKey === k) state.rawSortDir = state.rawSortDir === "asc" ? "desc" : "asc";
      else {
        state.rawSortKey = k;
        state.rawSortDir = k === "matchnum" || k === "teamnum" || k === "scoutername" ? "asc" : "desc";
      }
      renderRawTable();
    };
  });

  const makeRow = (r) => `<tr class="${r.is_outlier ? "is-outlier-row" : (r.teamnum === state.myTeam ? "is-my-team-row" : "")}">
    <td class="left mono">M${r.matchnum}</td>
    <td class="left"><button class="team-link" data-open-team="${r.teamnum}">${r.teamnum}${r.teamnum === state.myTeam ? "★" : ""}</button></td>
    <td class="left"><span class="alliance-pill alliance-${esc(r.color)}">${esc(r.color)}</span></td>
    <td class="cell-strong">${fmtNum(r.computed[primary] ?? 0, 0)}</td>
    ${phases.map((p) => `<td class="mono">${fmtNum(r.phasePoints[p.key] ?? 0, 0)}</td>`).join("")}
    ${fields.map((f) => {
      const v = r.values[f.key];
      const disp = typeof v === "boolean" ? (v ? "Y" : "—") : v;
      return `<td class="mono">${esc(disp)}</td>`;
    }).join("")}
    <td class="left">${esc(r.scoutername)}</td>
    <td class="left" style="white-space:normal; min-width:170px;">${esc(r.notes || "")}</td>
    <td class="center"><button class="btn btn-sm" data-view-raw="${r.id}" title="View exact uploaded .txt">View .txt</button></td>
    <td class="center"><button class="btn btn-icon btn-danger" data-del-rec="${r.id}" title="Delete record">×</button></td>
  </tr>`;

  const tbody = table.querySelector("tbody");
  if (sorted.length === 0) {
    tbody.innerHTML = `<tr><td colspan="34" class="empty-state">No matching records.</td></tr>`;
    return;
  }

  if (groupBy === "none") {
    tbody.innerHTML = sorted.map(makeRow).join("");
  } else {
    const groups = {};
    sorted.forEach((r) => {
      const k = String(r[groupBy] ?? "Unknown");
      (groups[k] = groups[k] || []).push(r);
    });
    const keys = Object.keys(groups).sort((a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? Number(a) - Number(b) : a.localeCompare(b)));
    tbody.innerHTML = keys.map((k) => {
      const grp = groups[k];
      const avg = grp.reduce((s, r) => s + Number(r.computed[primary] ?? 0), 0) / grp.length;
      const label = groupBy === "teamnum" ? `Team ${k}` : groupBy === "matchnum" ? `Match ${k}` : k;
      return `<tr class="group-row"><td colspan="34">${esc(label)} · ${grp.length} entry(s) · Avg ${fmtNum(avg)} pts</td></tr>` + grp.map(makeRow).join("");
    }).join("");
  }

  tbody.querySelectorAll("[data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });
  tbody.querySelectorAll("[data-view-raw]").forEach((b) => { b.onclick = () => openRecordRawModal(Number(b.dataset.viewRaw)); });
  tbody.querySelectorAll("[data-del-rec]").forEach((b) => {
    b.onclick = () => {
      const id = Number(b.dataset.delRec);
      openConfirmModal({
        title: "Delete Scouting Record",
        message: "Remove this scouting match entry from the database?",
        confirmLabel: "Delete",
        onConfirm: async () => {
          await apiFetch(`/api/records/${id}`, { method: "DELETE" });
          showToast("Deleted entry");
          await refreshAll();
        },
      });
    };
  });
}

function getOrderedMatchKeys() {
  if (state.matchData?.matches?.length) {
    return state.matchData.matches.map((m) => m.matchKey);
  }
  return Object.entries(state.qualMatchMap || {})
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, m]) => m.matchKey)
    .filter(Boolean);
}

function stepVideoMatch(delta) {
  if (!state.activeVideoMatchKey) return;
  const keys = getOrderedMatchKeys();
  const idx = keys.indexOf(state.activeVideoMatchKey);
  if (idx < 0) return;
  const next = keys[idx + delta];
  if (next) openMatchVideoModal(next);
}

// In-app match video & breakdown modal
async function openMatchVideoModal(matchKey) {
  const modal = document.getElementById("video-modal");
  const titleEl = document.getElementById("video-modal-title");
  const scoreEl = document.getElementById("video-modal-score");
  const bodyEl = document.getElementById("video-modal-body");
  const prepBtn = document.getElementById("video-prep-btn");
  const ytLink = document.getElementById("video-yt-link");
  const tbaLink = document.getElementById("video-tba-link");
  const stepGroup = document.getElementById("video-stepper-group");
  const prevBtn = document.getElementById("video-prev-btn");
  const nextBtn = document.getElementById("video-next-btn");

  state.activeVideoMatchKey = matchKey;
  const keys = getOrderedMatchKeys();
  const curIdx = keys.indexOf(matchKey);
  if (stepGroup && prevBtn && nextBtn) {
    if (curIdx >= 0 && keys.length > 1) {
      stepGroup.style.display = "";
      prevBtn.disabled = curIdx <= 0;
      nextBtn.disabled = curIdx >= keys.length - 1;
      prevBtn.onclick = () => stepVideoMatch(-1);
      nextBtn.onclick = () => stepVideoMatch(1);
    } else {
      stepGroup.style.display = "none";
    }
  }

  titleEl.textContent = `Loading ${matchKey}…`;
  scoreEl.textContent = "";
  prepBtn.style.display = "none";
  ytLink.style.display = "none";
  tbaLink.style.display = "none";
  bodyEl.innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">Fetching official video &amp; breakdown…</div>`;
  modal.classList.add("open");

  try {
    const res = await apiFetch(`/api/event/match/${encodeURIComponent(matchKey)}/detail`);
    if (state.activeVideoMatchKey !== matchKey) return;
    const m = res.match;
    const tinfo = res.teamInfo || {};
    const scouts = res.scoutedRecords || [];
    const bdRows = res.breakdownRows || [];

    titleEl.textContent = `${m.label} — ${m.eventName}`;
    if (m.redScore !== null && m.blueScore !== null) {
      scoreEl.innerHTML = `<span class="score-red${m.winner === "red" ? " score-win" : ""}">Red ${m.redScore}</span> – <span class="score-blue${m.winner === "blue" ? " score-win" : ""}">Blue ${m.blueScore}</span>`;
    } else {
      scoreEl.innerHTML = `<span class="upcoming-badge">Upcoming</span>`;
    }

    prepBtn.style.display = "";
    prepBtn.onclick = () => {
      closeMatchVideoModal();
      openStrategyForMatch(m.matchKey);
    };
    if (m.youtubeUrl) {
      ytLink.href = m.youtubeUrl;
      ytLink.style.display = "";
    }
    if (m.tbaUrl) {
      tbaLink.href = m.tbaUrl;
      tbaLink.style.display = "";
    }

    const ytSearchUrl = `https://www.youtube.com/@FIRSTRoboticsCompetition/search?query=${encodeURIComponent(`${m.eventKey} ${m.label}`)}`;
    const videoBlock = m.videoKey
      ? `<div class="video-frame-wrap">
          <iframe
            id="match-yt-iframe"
            src="${esc(m.embedUrl)}"
            title="${esc(m.label)} Match Video"
            referrerpolicy="strict-origin-when-cross-origin"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowfullscreen></iframe>
        </div>`
      : `<div class="video-frame-wrap">
          <div class="video-placeholder">
            <strong style="font-size:1.08em;">${m.status === "upcoming" ? "Match Not Played Yet" : "Video Not Posted on TBA Yet"}</strong>
            <div style="font-size:0.86em; color:#CBD5E1; max-width:400px;">
              ${res.fetchWarning ? esc(res.fetchWarning) : "Once FIRST uploads this match video to YouTube / TBA, click Watch to play it right here."}
            </div>
            <a class="btn btn-primary btn-sm" href="${esc(ytSearchUrl)}" target="_blank" rel="noopener noreferrer">Search FIRST YouTube Channel ↗</a>
          </div>
        </div>`;

    const renderRoster = (teamNums, side) => `
      <div class="roster-box ${side}">
        <div style="font-size:0.75em; font-weight:700; text-transform:uppercase; color:var(--${side}); margin-bottom:5px;">
          ${side === "red" ? "Red Alliance" : "Blue Alliance"}
        </div>
        ${teamNums.map((tn) => {
          const info = tinfo[String(tn)] || {};
          const sc = teamByNum(tn);
          const oprStr = info.epaTotal != null ? `EPA ${fmtNum(info.epaTotal, 1)}` : (info.opr != null ? `OPR ${fmtNum(info.opr, 1)}` : "");
          return `<div class="roster-row">
            <div>
              <button class="team-link" data-video-open-team="${tn}">${tn}${tn === state.myTeam ? " ★" : ""}</button>
              <span style="font-size:0.82em; color:var(--ink-muted); margin-left:4px;">${esc(truncName(info.nickname, 22))}</span>
            </div>
            <div class="mono" style="font-size:0.78em; color:var(--ink-secondary);">
              ${info.officialRank ? `#${info.officialRank}` : ""}${oprStr ? ` · ${oprStr}` : ""}${sc ? ` · Sc:${fmtNum(sc.primaryMean, 0)}` : ""}
            </div>
          </div>`;
        }).join("")}
      </div>
    `;

    const predBanner = m.predRedScore != null
      ? `<div class="modal-section">
          <div class="modal-section-title">Match Prediction (${esc(m.predSource || "OPR Model")})</div>
          <div class="mono" style="display:flex; justify-content:space-between; align-items:center; font-size:0.92em;">
            <span class="score-red">Red ${fmtNum(m.predRedScore, 1)}</span>
            <strong>${m.predRedWinProb >= 50 ? `Red ${Math.round(m.predRedWinProb)}%` : `Blue ${Math.round(100 - m.predRedWinProb)}%`}</strong>
            <span class="score-blue">Blue ${fmtNum(m.predBlueScore, 1)}</span>
          </div>
        </div>`
      : "";

    const phaseBlock = (m.redScore !== null || m.redAuto !== null)
      ? `<div class="modal-section">
          <div class="modal-section-title">Official API Score Breakdown</div>
          <table class="phase-compare-table">
            <thead><tr><th style="color:var(--red);">Red</th><th>Phase</th><th style="color:var(--blue);">Blue</th></tr></thead>
            <tbody>
              <tr><td>${m.redAuto ?? "—"}</td><td>Auto</td><td>${m.blueAuto ?? "—"}</td></tr>
              <tr><td>${m.redTeleop ?? "—"}</td><td>Teleop</td><td>${m.blueTeleop ?? "—"}</td></tr>
              <tr><td>${m.redEndgame ?? "—"}</td><td>Endgame</td><td>${m.blueEndgame ?? "—"}</td></tr>
              <tr style="font-weight:700;"><td class="score-red">${m.redScore ?? "—"}</td><td>Final Total</td><td class="score-blue">${m.blueScore ?? "—"}</td></tr>
            </tbody>
          </table>
        </div>`
      : "";

    const scoutBlock = `
      <div class="modal-section">
        <div class="modal-section-title">Our Scouted Data (${scouts.length})</div>
        ${scouts.length
          ? `<div style="display:flex; flex-direction:column; gap:7px;">
              ${scouts.map((sr) => `
                <div class="scout-card side-${esc(sr.side)}">
                  <div style="display:flex; justify-content:space-between; align-items:center;">
                    <div>
                      <span class="alliance-pill alliance-${esc(sr.side)}">${esc(sr.side)}</span>
                      <button class="team-link" style="margin-left:5px;" data-video-open-team="${sr.teamnum}">Team ${sr.teamnum}</button>
                    </div>
                    <div style="display:flex; align-items:center; gap:5px;">
                      <strong class="mono">${fmtNum(sr.total, 0)} pts</strong>
                      <button class="btn btn-sm" data-video-raw="${sr.id}">View .txt</button>
                    </div>
                  </div>
                  <div class="mono" style="font-size:0.78em; color:var(--ink-secondary);">
                    Auto ${fmtNum(sr.phasePoints?.auto ?? 0, 0)} · Tele ${fmtNum(sr.phasePoints?.teleop ?? 0, 0)} · End ${fmtNum(sr.phasePoints?.endgame ?? 0, 0)} · ${esc(sr.scoutername)}
                  </div>
                  <div style="font-size:0.84em;">${esc(sr.notes || "No notes.")}</div>
                </div>
              `).join("")}
            </div>`
          : `<div style="font-size:0.84em; color:var(--ink-muted);">No scouted .txt records uploaded for this match yet.</div>`}
      </div>
    `;

    const fullBdBlock = bdRows.length
      ? `<details class="breakdown-details">
          <summary>Full Official TBA Breakdown (${bdRows.length} rows)</summary>
          <table class="phase-compare-table">
            <thead><tr><th style="color:var(--red);">Red</th><th>Official Field</th><th style="color:var(--blue);">Blue</th></tr></thead>
            <tbody>
              ${bdRows.map((row) => `<tr><td>${esc(row.red)}</td><td style="text-align:left;">${esc(row.label)}</td><td>${esc(row.blue)}</td></tr>`).join("")}
            </tbody>
          </table>
        </details>`
      : "";

    bodyEl.innerHTML = `
      <div>
        ${videoBlock}
        <div class="video-roster-grid">
          ${renderRoster(m.redTeams, "red")}
          ${renderRoster(m.blueTeams, "blue")}
        </div>
      </div>
      <div class="video-side-col">
        ${phaseBlock}
        ${predBanner}
        ${scoutBlock}
        ${fullBdBlock}
      </div>
    `;

    bodyEl.querySelectorAll("[data-video-open-team]").forEach((b) => {
      b.onclick = () => {
        closeMatchVideoModal();
        openTeamBreakdown(Number(b.dataset.videoOpenTeam));
      };
    });
    bodyEl.querySelectorAll("[data-video-raw]").forEach((b) => {
      b.onclick = () => openRecordRawModal(Number(b.dataset.videoRaw));
    });
  } catch (err) {
    titleEl.textContent = "Match Details Unavailable";
    bodyEl.innerHTML = `<div class="status-box err" style="grid-column:1 / -1;">${esc(err.message)}</div>`;
  }
}

function closeMatchVideoModal() {
  state.activeVideoMatchKey = null;
  const iframe = document.getElementById("match-yt-iframe");
  if (iframe) iframe.src = "about:blank";
  document.getElementById("video-modal-body").innerHTML = "";
  document.getElementById("video-modal").classList.remove("open");
}

// Raw .txt & export preview modal
async function openRecordRawModal(recordId) {
  const modal = document.getElementById("raw-viewer-modal");
  const titleEl = document.getElementById("raw-viewer-title");
  const subEl = document.getElementById("raw-viewer-sub");
  const tabsEl = document.getElementById("raw-viewer-tabs");
  const codeEl = document.getElementById("raw-viewer-content");
  const dlBtn = document.getElementById("raw-viewer-dl-btn");

  titleEl.textContent = "Loading raw .txt…";
  subEl.textContent = "";
  tabsEl.innerHTML = "";
  dlBtn.style.display = "none";
  codeEl.textContent = "";
  modal.classList.add("open");

  try {
    const res = await apiFetch(`/api/records/${recordId}/raw`);
    titleEl.textContent = `Match ${res.matchnum} · Team ${res.teamnum}`;
    subEl.textContent = `${res.filename} · Scouter: ${res.scoutername} · Side: ${res.color}`;
    let activeMode = "raw";

    const renderMode = () => {
      const txt = activeMode === "raw" ? res.rawText : res.canonicalText;
      codeEl.textContent = txt;
      tabsEl.innerHTML = `
        <button class="seg-btn${activeMode === "raw" ? " active" : ""}" data-rawmode="raw">Uploaded .txt</button>
        <button class="seg-btn${activeMode === "canonical" ? " active" : ""}" data-rawmode="canonical">Canonical Export</button>
      `;
      tabsEl.querySelectorAll(".seg-btn").forEach((b) => {
        b.onclick = () => {
          activeMode = b.dataset.rawmode;
          renderMode();
        };
      });
    };
    renderMode();
  } catch (err) {
    titleEl.textContent = "Could not load file";
    codeEl.textContent = err.message;
  }
}

async function openExportPreviewModal(initialKind = "records_txt") {
  const modal = document.getElementById("raw-viewer-modal");
  const titleEl = document.getElementById("raw-viewer-title");
  const subEl = document.getElementById("raw-viewer-sub");
  const tabsEl = document.getElementById("raw-viewer-tabs");
  const codeEl = document.getElementById("raw-viewer-content");
  const dlBtn = document.getElementById("raw-viewer-dl-btn");

  const kinds = [
    { key: "records_txt", label: "All .txt" },
    { key: "pick_lists_txt", label: "Pick Lists .txt" },
    { key: "teams_csv", label: "Teams .csv" },
    { key: "records_csv", label: "Records .csv" },
  ];

  modal.classList.add("open");

  const loadKind = async (kind) => {
    tabsEl.innerHTML = kinds
      .map((k) => `<button class="seg-btn${k.key === kind ? " active" : ""}" data-expkind="${k.key}">${k.label}</button>`)
      .join("");
    tabsEl.querySelectorAll(".seg-btn").forEach((b) => {
      b.onclick = () => loadKind(b.dataset.expkind);
    });
    titleEl.textContent = "Loading export preview…";
    codeEl.textContent = "";
    try {
      const qs = kind === "teams_csv" && state.excludeOutliers ? "?exclude_outliers=1" : "";
      const res = await apiFetch(`/api/export/preview/${kind}${qs}`);
      titleEl.textContent = res.filename;
      subEl.textContent = `${res.lineCount} line(s)`;
      codeEl.textContent = res.content || "(empty)";
      dlBtn.href = `${res.downloadUrl}${qs}`;
      dlBtn.style.display = "";
    } catch (err) {
      titleEl.textContent = "Preview failed";
      codeEl.textContent = err.message;
      dlBtn.style.display = "none";
    }
  };

  await loadKind(initialKind);
}

function closeRawViewerModal() {
  document.getElementById("raw-viewer-modal").classList.remove("open");
}

// Docked pick list sidebar
function renderPickDock() {
  const sel = document.getElementById("pick-list-select");
  sel.innerHTML = state.pickLists
    .map((pl) => `<option value="${pl.id}" ${pl.id === state.activePickListId ? "selected" : ""}>${esc(pl.name)} (${pl.items.length})</option>`)
    .join("");
  sel.onchange = (e) => {
    state.activePickListId = Number(e.target.value);
    renderHeader();
    renderPickDock();
  };

  const active = activePickList();
  const listEl = document.getElementById("pick-dock-list");
  const prevScrollTop = listEl.scrollTop;
  const renameInput = document.getElementById("pick-rename-input");
  if (renameInput) renameInput.value = active ? active.name : "";
  document.getElementById("pick-hide-picked").checked = state.hidePicked;

  if (!active) {
    listEl.innerHTML = `<div class="empty-state">Click "+ New" to create a pick list.</div>`;
    renderPickPool(null);
    return;
  }

  if (active.items.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:24px 12px;">Empty list.<br>Click <strong>+</strong> on any row, click a team below, or click <strong>Auto-Rank</strong>.</div>`;
  } else {
    listEl.innerHTML = active.items.map((item, idx) => {
      const t = teamByNum(item.teamnum);
      const off = officialTeamByNum(item.teamnum);
      const tm = teamMetaByNum(item.teamnum);
      const bits = [];
      if (t) bits.push(`Avg ${fmtNum(t.primaryMean)}`);
      if (off?.opr != null) bits.push(`OPR ${fmtNum(off.opr, 1)}`);
      if (off?.officialRank) bits.push(`#${off.officialRank}`);
      if (t) bits.push(`n=${t.activeMatches}`);
      const sub = bits.length ? bits.join(" · ") : "No data";
      const tier = t?.tier || tm?.tier || "";
      const tierBadge = tier ? `<span class="tier-badge tier-${esc(tier)}" style="margin-left:3px;">${esc(tier)}</span>` : "";
      const customNote = (item.note || "").trim();
      const fallbackNote = t?.pitNotes || tm?.pitNotes || (t?.tags?.length ? t.tags.join(", ") : "");
      const displayNote = customNote || fallbackNote;
      return `<div class="pick-item${item.picked ? " is-picked" : ""}" draggable="true" data-idx="${idx}" data-pick-team="${item.teamnum}">
        <span class="pick-rank">${idx + 1}</span>
        <span class="drag-grip" title="Drag to reorder">⋮⋮</span>
        <div class="pick-item-info">
          <div><button class="team-link pick-team-btn" data-open-team="${item.teamnum}">${item.teamnum}</button>${tierBadge}</div>
          <span class="pick-item-sub">${esc(sub)}</span>
          <button type="button" class="pick-note-btn${displayNote ? "" : " empty"}" data-edit-note="${idx}" title="${esc(displayNote || "Click to add note")}">${esc(displayNote || "+ note")}</button>
        </div>
        <div style="display:flex; gap:3px; align-items:center;">
          <button class="btn btn-icon row-reveal-soft" data-up="${idx}" ${idx === 0 ? "disabled" : ""} title="Move up">↑</button>
          <button class="btn btn-icon row-reveal-soft" data-dn="${idx}" ${idx === active.items.length - 1 ? "disabled" : ""} title="Move down">↓</button>
          <button class="btn btn-sm${item.picked ? " btn-toggled" : ""}" data-strike="${idx}" title="Mark as picked">${item.picked ? "Picked" : "Strike"}</button>
          <button class="btn btn-icon row-reveal-soft" data-rm="${idx}" title="Remove">×</button>
        </div>
      </div>`;
    }).join("");
  }

  let dragIdx = null;
  let dropAfter = false;
  const clearDropHints = () => {
    listEl.querySelectorAll(".pick-item").forEach((r) => r.classList.remove("drag-over-top", "drag-over-bottom"));
  };
  const startInlineNoteEdit = (i) => {
    const btn = listEl.querySelector(`[data-edit-note="${i}"]`);
    const curItem = active.items[i];
    if (!btn || !curItem) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "pick-note-inline";
    input.value = curItem.note || "";
    input.placeholder = "Pick note…";
    btn.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = async () => {
      if (done) return;
      done = true;
      const val = input.value.trim();
      if (val === (curItem.note || "")) {
        renderPickDock();
        return;
      }
      const copy = active.items.map((it, idx) => (idx === i ? { ...it, note: val } : it));
      try {
        await savePickItems(active, copy);
      } catch (err) {
        showToast(err.message, true);
        renderPickDock();
      }
    };
    input.onblur = commit;
    input.onkeydown = (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); commit(); }
      else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); done = true; renderPickDock(); }
    };
  };
  const removePickAt = async (i) => {
    const prevItems = active.items.map((it) => ({ ...it }));
    const tn = prevItems[i]?.teamnum;
    const copy = prevItems.filter((_, idx) => idx !== i);
    try {
      await savePickItems(active, copy);
      showToast(`Removed Team ${tn} from ${active.name}`, {
        actionLabel: "Undo",
        duration: 5000,
        onAction: async () => {
          try { await savePickItems(active, prevItems); } catch (err) { showToast(err.message, true); }
        },
      });
    } catch (err) { showToast(err.message, true); }
  };

  listEl.querySelectorAll(".pick-item").forEach((row) => {
    row.addEventListener("contextmenu", (e) => {
      const i = Number(row.dataset.idx);
      const tn = Number(row.dataset.pickTeam);
      openTeamContextMenu(e, tn, {
        inPickDock: true,
        onMoveTop: i > 0 ? async () => {
          const copy = [...active.items];
          const [moved] = copy.splice(i, 1);
          copy.unshift(moved);
          try {
            await savePickItems(active, copy);
            showToast(`Moved Team ${tn} to #1`);
          } catch (err) { showToast(err.message, true); }
        } : null,
        onEditNote: () => startInlineNoteEdit(i),
        onRemovePick: () => removePickAt(i),
      });
    });
    row.addEventListener("dragstart", (e) => {
      if (e.target.closest?.("input, button")) {
        e.preventDefault();
        return;
      }
      dragIdx = Number(row.dataset.idx);
      row.classList.add("dragging");
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("dragging");
      clearDropHints();
      dragIdx = null;
    });
    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      const targetIdx = Number(row.dataset.idx);
      if (dragIdx === null || dragIdx === targetIdx) {
        clearDropHints();
        return;
      }
      const rect = row.getBoundingClientRect();
      dropAfter = e.clientY > rect.top + rect.height / 2;
      clearDropHints();
      row.classList.add(dropAfter ? "drag-over-bottom" : "drag-over-top");
    });
    row.addEventListener("dragleave", (e) => {
      if (!row.contains(e.relatedTarget)) {
        row.classList.remove("drag-over-top", "drag-over-bottom");
      }
    });
    row.addEventListener("drop", async (e) => {
      e.preventDefault();
      const targetIdx = Number(row.dataset.idx);
      const insertAfter = dropAfter;
      clearDropHints();
      if (dragIdx === null || dragIdx === targetIdx) return;
      const copy = [...active.items];
      const [moved] = copy.splice(dragIdx, 1);
      let dest = insertAfter ? targetIdx + 1 : targetIdx;
      if (dragIdx < dest) dest -= 1;
      dest = Math.max(0, Math.min(copy.length, dest));
      copy.splice(dest, 0, moved);
      dragIdx = null;
      try {
        await savePickItems(active, copy);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  listEl.querySelectorAll("[data-edit-note]").forEach((btn) => {
    btn.onclick = () => startInlineNoteEdit(Number(btn.dataset.editNote));
  });

  listEl.querySelectorAll("[data-open-team]").forEach((b) => { b.onclick = () => openTeamBreakdown(Number(b.dataset.openTeam)); });
  listEl.querySelectorAll("[data-up]").forEach((b) => {
    b.onclick = async () => {
      const i = Number(b.dataset.up);
      const copy = [...active.items];
      [copy[i - 1], copy[i]] = [copy[i], copy[i - 1]];
      try { await savePickItems(active, copy); } catch (err) { showToast(err.message, true); }
    };
  });
  listEl.querySelectorAll("[data-dn]").forEach((b) => {
    b.onclick = async () => {
      const i = Number(b.dataset.dn);
      const copy = [...active.items];
      [copy[i + 1], copy[i]] = [copy[i], copy[i + 1]];
      try { await savePickItems(active, copy); } catch (err) { showToast(err.message, true); }
    };
  });
  listEl.querySelectorAll("[data-strike]").forEach((b) => {
    b.onclick = async () => {
      const i = Number(b.dataset.strike);
      const prevItems = active.items.map((it) => ({ ...it }));
      const tn = prevItems[i]?.teamnum;
      const copy = prevItems.map((it, idx) => (idx === i ? { ...it, picked: !it.picked } : it));
      try {
        await savePickItems(active, copy);
        showToast(copy[i].picked ? `Struck Team ${tn}` : `Restored Team ${tn}`, {
          actionLabel: "Undo",
          duration: 5000,
          onAction: async () => {
            try { await savePickItems(active, prevItems); } catch (err) { showToast(err.message, true); }
          },
        });
      } catch (err) { showToast(err.message, true); }
    };
  });
  listEl.querySelectorAll("[data-rm]").forEach((b) => {
    b.onclick = () => removePickAt(Number(b.dataset.rm));
  });

  listEl.scrollTop = prevScrollTop;
  renderPickPool(active);
}

function renderPickPool(active) {
  const poolEl = document.getElementById("pick-pool-items");
  if (!active) {
    poolEl.innerHTML = `<div style="grid-column:1 / -1; font-size:0.78em; color:var(--ink-muted); padding:6px 2px;">Create a pick list to add teams.</div>`;
    return;
  }
  const q = document.getElementById("pool-search").value.trim().toLowerCase();
  const inList = new Set(active.items.map((i) => i.teamnum));
  const merged = new Map();
  (state.overview?.teams || []).forEach((t) => merged.set(t.teamnum, { teamnum: t.teamnum, val: fmtNum(t.primaryMean, 0) }));
  Object.values(state.officialTeams || {}).forEach((o) => {
    if (!merged.has(o.teamnum)) merged.set(o.teamnum, { teamnum: o.teamnum, val: o.opr != null ? `O:${fmtNum(o.opr, 0)}` : `#${o.officialRank || "—"}` });
  });
  const teams = Array.from(merged.values()).filter((t) => !q || String(t.teamnum).includes(q));

  poolEl.innerHTML = teams.map((t) => {
    const added = inList.has(t.teamnum);
    return `<button class="pool-chip" data-pool-add="${t.teamnum}" ${added ? "disabled" : ""}>
      <strong>${t.teamnum}</strong>
      <span style="color:var(--ink-muted); font-size:0.86em;">${added ? "✓" : esc(t.val)}</span>
    </button>`;
  }).join("");

  poolEl.querySelectorAll("[data-pool-add]").forEach((b) => {
    b.onclick = () => addTeamToActivePickList(Number(b.dataset.poolAdd));
  });
}

async function savePickItems(list, items) {
  const res = await apiFetch(`/api/pick_lists/${list.id}`, { method: "PUT", body: { items } });
  const idx = state.pickLists.findIndex((l) => l.id === list.id);
  if (idx >= 0) state.pickLists[idx] = res.pickList;
  renderHeader();
  renderPickDock();
  if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
  if (state.view === "compare" && state.compareSubtab === "strategy") loadAndRenderSynergy();
}

async function addTeamToActivePickList(teamnum) {
  const active = activePickList();
  if (!active) {
    showToast('Create a pick list first ("+ New").', true);
    return;
  }
  if (active.items.some((i) => i.teamnum === teamnum)) {
    showToast(`Team ${teamnum} is already on ${active.name}`);
    return;
  }
  try {
    await savePickItems(active, [...active.items, { teamnum, picked: false, note: "" }]);
    showToast(`Added Team ${teamnum} to ${active.name}`);
  } catch (err) {
    showToast(err.message, true);
  }
}

// Point click popover
function showPointPopover(nativeEvent, points, metricLabel) {
  const pop = document.getElementById("point-popover");
  const title = points.length > 1
    ? `Match ${points[0].x} · ${points.length} Teams Tied (${fmtNum(points[0].y)})`
    : `Match ${points[0].x} · Team ${points[0].teamnum}`;
  document.getElementById("point-popover-title").textContent = title;
  document.getElementById("point-popover-body").innerHTML = points.map((p) => `
    <div class="point-entry" style="border-left-color:${esc(p.colorHex || "var(--accent)")};">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:3px;">
        <strong class="mono">Team ${p.teamnum} · ${esc(metricLabel)}: ${fmtNum(p.y)}</strong>
        <span class="alliance-pill alliance-${esc(p.alliance || "unknown")}">${esc(p.alliance || "—")}</span>
      </div>
      <div style="font-size:0.8em; color:var(--ink-muted); margin-bottom:3px;">Scouter: ${esc(p.scouter)}</div>
      <div>${esc(p.notes || "No notes recorded.")}</div>
    </div>
  `).join("");

  pop.classList.add("open");
  const pw = pop.offsetWidth || 380;
  const ph = pop.offsetHeight || 220;
  const x = Math.min((nativeEvent?.clientX || 120) + 12, window.innerWidth - pw - 12);
  const y = Math.min((nativeEvent?.clientY || 120) + 12, window.innerHeight - ph - 12);
  pop.style.left = `${Math.max(12, Math.round(x))}px`;
  pop.style.top = `${Math.max(12, Math.round(y))}px`;
}

function closePointPopover() {
  document.getElementById("point-popover").classList.remove("open");
}

// Quick jump command palette (Cmd/Ctrl+K)
function openCommandPalette() {
  hideTooltip();
  closeRowContextMenu();
  state.cmdOpen = true;
  state.cmdIndex = 0;
  const modal = document.getElementById("cmd-palette");
  const input = document.getElementById("cmd-input");
  input.value = "";
  modal.classList.add("open");
  renderCommandPalette("");
  requestAnimationFrame(() => input.focus());
}

function closeCommandPalette() {
  state.cmdOpen = false;
  document.getElementById("cmd-palette").classList.remove("open");
}

function buildCommandItems(query) {
  const q = query.trim().toLowerCase();
  const out = [];

  // 1. Teams
  const seenTeams = new Set();
  const teamEntries = [];
  (state.overview?.teams || []).forEach((t) => {
    seenTeams.add(t.teamnum);
    const off = t.official || officialTeamByNum(t.teamnum);
    const hay = `${t.teamnum} team ${t.teamnum} ${t.nickname || ""} ${t.tier || ""} ${(t.tags || []).join(" ")}`.toLowerCase();
    if (!q || hay.includes(q)) {
      const subBits = [`Avg ${fmtNum(t.primaryMean)}`];
      if (off?.officialRank) subBits.push(`#${off.officialRank}`);
      if (t.tier) subBits.push(t.tier);
      teamEntries.push({
        group: "Teams",
        label: `Team ${t.teamnum}${t.nickname ? ` · ${truncName(t.nickname, 26)}` : ""}`,
        sub: subBits.join(" · "),
        score: String(t.teamnum) === q ? 100 : (String(t.teamnum).startsWith(q) ? 80 : 50),
        run: () => openTeamBreakdown(t.teamnum),
      });
    }
  });
  Object.values(state.officialTeams || {}).forEach((o) => {
    if (seenTeams.has(o.teamnum)) return;
    const hay = `${o.teamnum} team ${o.teamnum} ${o.nickname || ""}`.toLowerCase();
    if (!q || hay.includes(q)) {
      teamEntries.push({
        group: "Teams",
        label: `Team ${o.teamnum}${o.nickname ? ` · ${truncName(o.nickname, 26)}` : ""}`,
        sub: o.officialRank ? `#${o.officialRank} · Unscouted` : "Unscouted",
        score: String(o.teamnum) === q ? 95 : (String(o.teamnum).startsWith(q) ? 75 : 40),
        run: () => openTeamBreakdown(o.teamnum),
      });
    }
  });
  teamEntries.sort((a, b) => b.score - a.score);
  out.push(...teamEntries.slice(0, q ? 8 : 5));

  // 2. Matches (matches Q12, Quals 12, M12, SF, F1, or matchKey)
  const matchSource = state.matchData?.matches?.length
    ? state.matchData.matches
    : Object.entries(state.qualMatchMap || {})
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([mnum, m]) => ({
        matchKey: m.matchKey,
        label: m.label || `Quals ${mnum}`,
        redTeams: m.redTeams || [],
        blueTeams: m.blueTeams || [],
        redScore: m.redScore,
        blueScore: m.blueScore,
        hasVideo: m.hasVideo,
      }));
  if (q && matchSource.length) {
    const normQ = q.replace(/^q(\d+)$/i, "quals $1").replace(/^m(\d+)$/i, "quals $1");
    const matchHits = matchSource.filter((m) => {
      const hay = `${m.label} ${m.matchKey} q${m.label.replace(/\D+/g, "")} ${m.redTeams.join(" ")} ${m.blueTeams.join(" ")}`.toLowerCase();
      return hay.includes(q) || hay.includes(normQ);
    });
    matchHits.slice(0, 6).forEach((m) => {
      const scStr = m.redScore != null ? `${m.redScore}–${m.blueScore}` : "Upcoming";
      out.push({
        group: "Matches",
        label: `${m.label} (${m.redTeams.join(",")} vs ${m.blueTeams.join(",")})`,
        sub: `${scStr}${m.hasVideo ? " · ▶" : ""}`,
        run: () => openMatchVideoModal(m.matchKey),
      });
    });
  }

  // 3. Quick Actions
  const actions = [
    { label: "Dashboard — All Teams", sub: "1", kw: "dashboard table teams home", run: () => { state.activeTeam = null; switchView("dashboard"); } },
    { label: "Compare Teams", sub: "2", kw: "compare charts overlay", run: () => { state.compareSubtab = "teams"; switchView("compare"); } },
    { label: "3v3 Matchup & Partner Finder", sub: "Strategy", kw: "matchup 3v3 synergy partner alliance strategy", run: () => { state.compareSubtab = "strategy"; switchView("compare"); } },
    { label: "Match Log & Video", sub: "3", kw: "matches video youtube schedule predictions", run: () => { state.matchesSubtab = "log"; switchView("matches"); } },
    { label: "Raw Files (.txt)", sub: "Data", kw: "raw txt files records export", run: () => { state.matchesSubtab = "raw"; switchView("matches"); } },
    { label: state.pickDockOpen ? "Hide Pick List" : "Open Pick List", sub: "L", kw: "pick list dock alliance", run: () => document.getElementById("toggle-picklist-btn").click() },
    { label: "Sync FRC Event / Upload Files", sub: "Sync", kw: "sync tba statbotics upload import event", run: () => openUploadModal() },
    { label: "Open Settings", sub: "C", kw: "settings customize weights accent outliers", run: () => openCustomizeDrawer() },
    { label: `Switch to ${state.theme === "dark" ? "Light" : "Dark"} Theme`, sub: "T", kw: "theme dark light mode", run: () => document.getElementById("toggle-theme-btn").click() },
    { label: state.density === "projector" ? "Standard Text Size" : "Big Text (Projector Mode)", sub: "P", kw: "projector big text density compact", run: () => {
      state.density = state.density === "projector" ? "normal" : "projector";
      localStorage.setItem("sc_density", state.density);
      localStorage.setItem("sc_projector", state.density === "projector" ? "on" : "off");
      applyDisplayPrefs();
      renderActiveView();
    } },
  ];
  actions
    .filter((a) => !q || `${a.label} ${a.kw}`.toLowerCase().includes(q))
    .slice(0, q ? 6 : 5)
    .forEach((a) => out.push({ group: "Actions", label: a.label, sub: a.sub, run: a.run }));

  return out;
}

function renderCommandPalette(query) {
  state.cmdItems = buildCommandItems(query);
  if (state.cmdIndex >= state.cmdItems.length) state.cmdIndex = Math.max(0, state.cmdItems.length - 1);
  const listEl = document.getElementById("cmd-list");
  if (state.cmdItems.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:20px;">No matches for "${esc(query)}".</div>`;
    return;
  }
  let lastGroup = "";
  listEl.innerHTML = state.cmdItems.map((item, idx) => {
    const hdr = item.group !== lastGroup ? `<div class="cmd-group-lbl">${esc(item.group)}</div>` : "";
    lastGroup = item.group;
    return `${hdr}<button type="button" class="cmd-item${idx === state.cmdIndex ? " active" : ""}" data-cmd-idx="${idx}" role="option" aria-selected="${idx === state.cmdIndex}">
      <span>${esc(item.label)}</span>
      <span class="cmd-item-sub">${esc(item.sub || "")}</span>
    </button>`;
  }).join("");

  listEl.querySelectorAll("[data-cmd-idx]").forEach((btn) => {
    btn.onmouseenter = () => {
      state.cmdIndex = Number(btn.dataset.cmdIdx);
      listEl.querySelectorAll(".cmd-item").forEach((n, i) => {
        n.classList.toggle("active", i === state.cmdIndex);
        n.setAttribute("aria-selected", String(i === state.cmdIndex));
      });
    };
    btn.onclick = () => {
      const item = state.cmdItems[Number(btn.dataset.cmdIdx)];
      closeCommandPalette();
      item?.run?.();
    };
  });
}

// Settings drawer
function openCustomizeDrawer() {
  state.customizeOpen = true;
  applyDisplayPrefs();
}

function closeCustomizeDrawer() {
  state.customizeOpen = false;
  applyDisplayPrefs();
}

// Event sync and upload modal
function openUploadModal() {
  const sel = document.getElementById("schema-template-select");
  sel.innerHTML = state.templates.map((t) => `<option value="${esc(t.id)}" ${t.seasonId === state.config?.seasonId ? "selected" : ""}>${esc(t.seasonName)}</option>`).join("");
  const curKey = state.event?.eventKey || "";
  document.getElementById("sync-event-key").value = (!curKey || curKey.endsWith("demo")) ? "2026casnv" : curKey;
  document.getElementById("sync-my-team").value = state.myTeam ? String(state.myTeam) : "";
  document.getElementById("sync-tba-key").value = "";
  document.getElementById("sync-tba-key").placeholder = state.hasTbaKey ? "Saved locally (enter new key to replace)" : "Optional X-TBA-Auth-Key";
  document.getElementById("clear-event-btn").style.display = state.event ? "" : "none";
  document.getElementById("sync-current-info").textContent = state.event
    ? `${state.event.eventKey} · ${state.event.teamCount} teams · ${state.event.matchCount} matches · ${state.event.cachedVideos} videos`
    : "No event synced";
  document.getElementById("sync-status").innerHTML = "";
  document.getElementById("upload-status").innerHTML = "";
  document.getElementById("upload-modal").classList.add("open");
}

function closeUploadModal() {
  document.getElementById("upload-modal").classList.remove("open");
}

async function runEventSync(eventKey, myTeam, tbaApiKey, statusTargetId) {
  const statusEl = statusTargetId ? document.getElementById(statusTargetId) : null;
  if (statusEl) statusEl.innerHTML = `<div class="status-box">Syncing ${esc(eventKey)}…</div>`;
  try {
    const res = await apiFetch("/api/event/sync", {
      method: "POST",
      body: { eventKey, myTeam, tbaApiKey, prefetchVideos: true },
    });
    if (statusEl) statusEl.innerHTML = `<div class="status-box ok">${esc(res.message)}</div>`;
    showToast(res.message);
    await refreshAll();
    if (document.getElementById("upload-modal").classList.contains("open")) {
      document.getElementById("clear-event-btn").style.display = state.event ? "" : "none";
      document.getElementById("sync-current-info").textContent = state.event
        ? `${state.event.eventKey} · ${state.event.teamCount} teams · ${state.event.matchCount} matches · ${state.event.cachedVideos} videos`
        : "";
    }
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<div class="status-box err">${esc(err.message)}</div>`;
    showToast(err.message, true);
  }
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  const status = document.getElementById("upload-status");
  if (!files.length) return;
  const form = new FormData();
  files.forEach((f) => form.append("files", f));
  status.innerHTML = `<div class="status-box">Uploading ${files.length} file(s)…</div>`;
  try {
    const res = await apiFetch("/api/upload", { method: "POST", body: form });
    const errs = res.errors?.length ? `<div style="margin-top:4px; color:var(--danger);">${res.errors.map(esc).join("<br>")}</div>` : "";
    status.innerHTML = `<div class="status-box ok">${esc(res.message)}${errs}</div>`;
    await refreshAll();
  } catch (err) {
    status.innerHTML = `<div class="status-box err">${esc(err.message)}</div>`;
  }
}

function setHidePicked(flag) {
  state.hidePicked = Boolean(flag);
  state.synergyHidePicked = state.hidePicked;
  localStorage.setItem("sc_hide_picked", state.hidePicked ? "1" : "0");
  syncCustomizeControls();
  if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
  if (state.view === "compare" && state.compareSubtab === "strategy") renderSynergyTable();
}

// Event bindings and shortcuts
function bindEvents() {
  document.querySelectorAll(".nav-tab").forEach((b) => {
    b.onclick = () => {
      if (b.dataset.view === "dashboard") state.activeTeam = null;
      switchView(b.dataset.view);
    };
  });

  document.getElementById("toggle-picklist-btn").onclick = () => {
    state.pickDockOpen = !state.pickDockOpen;
    localStorage.setItem("sc_pick_open", state.pickDockOpen ? "1" : "0");
    applyDisplayPrefs();
  };
  document.getElementById("pick-close-btn").onclick = () => {
    state.pickDockOpen = false;
    localStorage.setItem("sc_pick_open", "0");
    applyDisplayPrefs();
  };
  document.getElementById("pick-hide-picked").onchange = (e) => setHidePicked(e.target.checked);

  document.getElementById("open-upload-btn").onclick = openUploadModal;
  document.getElementById("upload-close-btn").onclick = closeUploadModal;
  document.getElementById("upload-modal").onclick = (e) => { if (e.target.id === "upload-modal") closeUploadModal(); };

  document.getElementById("open-customize-btn").onclick = () => (state.customizeOpen ? closeCustomizeDrawer() : openCustomizeDrawer());
  document.getElementById("customize-close-btn").onclick = closeCustomizeDrawer;
  document.getElementById("customize-backdrop").onclick = closeCustomizeDrawer;
  document.getElementById("cust-open-sync-btn").onclick = () => {
    closeCustomizeDrawer();
    openUploadModal();
  };

  document.getElementById("video-close-btn").onclick = closeMatchVideoModal;
  document.getElementById("video-modal").onclick = (e) => { if (e.target.id === "video-modal") closeMatchVideoModal(); };

  document.getElementById("raw-viewer-close-btn").onclick = closeRawViewerModal;
  document.getElementById("raw-viewer-modal").onclick = (e) => { if (e.target.id === "raw-viewer-modal") closeRawViewerModal(); };
  document.getElementById("raw-viewer-copy-btn").onclick = async () => {
    const txt = document.getElementById("raw-viewer-content").textContent || "";
    try {
      await navigator.clipboard.writeText(txt);
      showToast("Copied to clipboard");
    } catch {
      showToast("Copy failed — select text manually", true);
    }
  };

  // Command palette bindings
  document.getElementById("cmd-palette").onclick = (e) => { if (e.target.id === "cmd-palette") closeCommandPalette(); };
  const cmdInput = document.getElementById("cmd-input");
  cmdInput.oninput = (e) => {
    state.cmdIndex = 0;
    renderCommandPalette(e.target.value);
  };
  cmdInput.onkeydown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!state.cmdItems.length) return;
      state.cmdIndex = (state.cmdIndex + 1) % state.cmdItems.length;
      renderCommandPalette(cmdInput.value);
      document.querySelector(`#cmd-list [data-cmd-idx="${state.cmdIndex}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!state.cmdItems.length) return;
      state.cmdIndex = (state.cmdIndex - 1 + state.cmdItems.length) % state.cmdItems.length;
      renderCommandPalette(cmdInput.value);
      document.querySelector(`#cmd-list [data-cmd-idx="${state.cmdIndex}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = state.cmdItems[state.cmdIndex];
      closeCommandPalette();
      item?.run?.();
    }
  };

  document.getElementById("toggle-theme-btn").onclick = () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("sc_theme", state.theme);
    state.compareChartSig = "";
    applyDisplayPrefs();
    renderActiveView();
  };

  // Settings drawer controls
  const saveMyTeam = async () => {
    try {
      const raw = document.getElementById("cust-my-team").value.trim();
      const res = await apiFetch("/api/settings/my_team", { method: "POST", body: { myTeam: raw } });
      state.myTeam = res.myTeam || null;
      if (state.myTeam) state.synergyCaptain = state.myTeam;
      state.matchData = null;
      state.synergyData = null;
      showToast(res.message);
      renderHeader();
      renderPickDock();
      renderActiveView();
    } catch (err) {
      showToast(err.message, true);
    }
  };
  document.getElementById("cust-save-team-btn").onclick = saveMyTeam;
  document.getElementById("cust-my-team").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); saveMyTeam(); } };

  document.getElementById("cust-clear-team-btn").onclick = async () => {
    try {
      const res = await apiFetch("/api/settings/my_team", { method: "POST", body: { myTeam: "" } });
      state.myTeam = null;
      state.matchData = null;
      state.synergyData = null;
      document.getElementById("cust-my-team").value = "";
      showToast(res.message);
      renderHeader();
      renderPickDock();
      renderActiveView();
    } catch (err) {
      showToast(err.message, true);
    }
  };
  document.querySelectorAll("#cust-accent-swatches .swatch-btn").forEach((b) => {
    b.onclick = () => {
      state.accent = b.dataset.accent;
      localStorage.setItem("sc_accent", state.accent);
      state.compareChartSig = "";
      applyDisplayPrefs();
      if (state.view === "compare" && state.compareSubtab === "teams") renderCompareView();
    };
  });
  document.querySelectorAll("#cust-density-tabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.density = b.dataset.density;
      localStorage.setItem("sc_density", state.density);
      localStorage.setItem("sc_projector", state.density === "projector" ? "on" : "off");
      state.compareChartSig = "";
      applyDisplayPrefs();
      renderActiveView();
    };
  });
  document.getElementById("cust-exclude-outliers").onchange = async (e) => {
    state.excludeOutliers = e.target.checked;
    localStorage.setItem("sc_excl_outliers", state.excludeOutliers ? "1" : "0");
    await refreshAll();
  };
  document.getElementById("cust-hide-picked").onchange = (e) => setHidePicked(e.target.checked);
  document.getElementById("cust-show-official").onchange = (e) => {
    state.showOfficialCols = e.target.checked;
    localStorage.setItem("sc_show_official", state.showOfficialCols ? "1" : "0");
    if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
  };
  document.getElementById("cust-show-trend").onchange = (e) => {
    state.showTrend = e.target.checked;
    localStorage.setItem("sc_show_trend", state.showTrend ? "1" : "0");
    if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
  };
  document.getElementById("cust-show-fit").onchange = (e) => {
    state.showCustomFit = e.target.checked;
    localStorage.setItem("sc_show_fit", state.showCustomFit ? "1" : "0");
    if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
  };
  document.querySelectorAll("#cust-weight-presets [data-wpreset]").forEach((b) => {
    b.onclick = () => {
      const p = WEIGHT_PRESETS[b.dataset.wpreset];
      if (!p) return;
      state.weights = { ...p };
      state.showCustomFit = true;
      localStorage.setItem("sc_weights", JSON.stringify(state.weights));
      localStorage.setItem("sc_show_fit", "1");
      syncCustomizeControls();
      if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
    };
  });
  ["auto", "tele", "end", "opr"].forEach((id) => {
    const key = id === "tele" ? "teleop" : id === "end" ? "endgame" : id;
    document.getElementById(`w-${id}`).oninput = (e) => {
      state.weights[key] = Number(e.target.value);
      state.showCustomFit = true;
      document.getElementById(`w-${id}-val`).textContent = `${state.weights[key]}%`;
      localStorage.setItem("sc_weights", JSON.stringify(state.weights));
      localStorage.setItem("sc_show_fit", "1");
      document.getElementById("cust-show-fit").checked = true;
      if (state.view === "dashboard" && state.activeTeam === null) renderDashboardTableView();
    };
  });
  document.getElementById("cust-seed-by-fit-btn").onclick = async () => {
    const active = activePickList();
    if (!active) {
      showToast('Create a pick list first ("+ New").', true);
      return;
    }
    const prevItems = (active.items || []).map((it) => ({ ...it }));
    const rows = buildDashboardRows();
    const fMap = computeCustomFitMap(rows);
    const ordered = [...rows]
      .filter((r) => r.tier !== "DNP")
      .sort((a, b) => (fMap.get(b.teamnum) ?? 0) - (fMap.get(a.teamnum) ?? 0));
    const items = ordered.map((r) => ({ teamnum: r.teamnum, picked: false, note: `Fit ${fmtNum(fMap.get(r.teamnum), 1)}` }));
    try {
      await savePickItems(active, items);
      showToast(`Ranked ${active.name} by Fit`, {
        actionLabel: "Undo",
        duration: 5000,
        onAction: async () => {
          try { await savePickItems(active, prevItems); } catch (err) { showToast(err.message, true); }
        },
      });
    } catch (err) {
      showToast(err.message, true);
    }
  };
  document.getElementById("cust-reset-btn").onclick = async () => {
    state.theme = "dark";
    state.accent = "blue";
    state.density = "normal";
    state.excludeOutliers = false;
    state.hidePicked = false;
    state.synergyHidePicked = false;
    state.showOfficialCols = true;
    state.showTrend = true;
    state.showCustomFit = false;
    state.weights = { ...WEIGHT_PRESETS.balanced };
    localStorage.setItem("sc_theme", "dark");
    localStorage.setItem("sc_accent", "blue");
    localStorage.setItem("sc_density", "normal");
    localStorage.setItem("sc_projector", "off");
    localStorage.setItem("sc_excl_outliers", "0");
    localStorage.setItem("sc_hide_picked", "0");
    localStorage.setItem("sc_show_official", "1");
    localStorage.setItem("sc_show_trend", "1");
    localStorage.setItem("sc_show_fit", "0");
    localStorage.setItem("sc_weights", JSON.stringify(state.weights));
    applyDisplayPrefs();
    await refreshAll();
    showToast("Reset settings to defaults");
  };

  // Dashboard controls
  document.querySelectorAll("#stat-mode-tabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.statMode = b.dataset.stat;
      renderDashboardTableView(true);
    };
  });
  document.querySelectorAll("#dash-scope-tabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.dashScope = b.dataset.scope;
      renderDashboardTableView();
    };
  });
  const dashSearch = document.getElementById("dash-search");
  dashSearch.oninput = (e) => {
    state.search = e.target.value;
    state.dashFocusIdx = -1;
    renderDashboardTableView();
  };
  dashSearch.onkeydown = (e) => {
    if (e.key === "Enter") {
      const qNum = Number(dashSearch.value.trim());
      if (Number.isInteger(qNum) && state.dashFilteredTeams.includes(qNum)) {
        e.preventDefault();
        dashSearch.blur();
        openTeamBreakdown(qNum);
      } else if (state.dashFilteredTeams.length === 1) {
        e.preventDefault();
        dashSearch.blur();
        openTeamBreakdown(state.dashFilteredTeams[0]);
      }
    }
  };
  document.getElementById("dash-min-matches").onchange = (e) => { state.minMatches = Number(e.target.value); renderDashboardTableView(); };
  document.getElementById("dash-heat-btn").onclick = (e) => {
    state.heat = !state.heat;
    e.currentTarget.classList.toggle("btn-toggled", state.heat);
    renderDashboardTableView();
  };
  const dashGoCmp = document.getElementById("dash-go-compare-btn");
  if (dashGoCmp) dashGoCmp.onclick = () => switchView("compare");
  document.getElementById("team-back-btn").onclick = () => { state.activeTeam = null; renderDashboardTableView(); };

  // Compare and matchup controls
  document.querySelectorAll("#compare-subtabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.compareSubtab = b.dataset.csub;
      renderCompareSection();
    };
  });
  document.getElementById("compare-add-myteam-btn").onclick = () => {
    if (!state.myTeam) return;
    if (!teamByNum(state.myTeam)) { showToast(`No scouted records for Team ${state.myTeam} yet.`, true); return; }
    if (!state.compareTeams.includes(state.myTeam)) toggleCompareTeam(state.myTeam);
    else showToast(`Team ${state.myTeam} is already in Compare`);
  };
  document.getElementById("compare-top4-btn").onclick = () => {
    state.compareTeams = (state.overview?.teams || []).slice(0, 4).map((t) => t.teamnum);
    localStorage.setItem("sc_compare", JSON.stringify(state.compareTeams));
    renderHeader();
    renderCompareView();
  };
  document.getElementById("compare-picklist-btn").onclick = () => {
    const pl = activePickList();
    if (!pl || !pl.items.length) { showToast("Active pick list is empty.", true); return; }
    state.compareTeams = pl.items.filter((i) => !i.picked && teamByNum(i.teamnum)).slice(0, 6).map((i) => i.teamnum);
    localStorage.setItem("sc_compare", JSON.stringify(state.compareTeams));
    renderHeader();
    renderCompareView();
  };
  document.getElementById("compare-clear-btn").onclick = () => {
    state.compareTeams = [];
    localStorage.setItem("sc_compare", "[]");
    renderHeader();
    renderCompareView();
  };

  // Matchup and synergy controls
  document.getElementById("strategy-match-select").onchange = (e) => {
    state.strategyMatchKey = e.target.value;
    if (state.strategyMatchKey) {
      const m = (state.matchData?.matches || []).find((x) => x.matchKey === state.strategyMatchKey);
      if (m) {
        state.strategyRed = [...m.redTeams];
        state.strategyBlue = [...m.blueTeams];
        for (let i = 0; i < 3; i++) {
          document.getElementById(`strat-red-${i}`).value = String(state.strategyRed[i] || "");
          document.getElementById(`strat-blue-${i}`).value = String(state.strategyBlue[i] || "");
        }
      }
    }
    loadAndRenderStrategyMatchup();
  };
  for (let i = 0; i < 3; i++) {
    document.getElementById(`strat-red-${i}`).onchange = () => {
      state.strategyMatchKey = "";
      document.getElementById("strategy-match-select").value = "";
      state.strategyRed = [0, 1, 2].map((idx) => Number(document.getElementById(`strat-red-${idx}`).value) || 0).filter(Boolean);
      loadAndRenderStrategyMatchup();
    };
    document.getElementById(`strat-blue-${i}`).onchange = () => {
      state.strategyMatchKey = "";
      document.getElementById("strategy-match-select").value = "";
      state.strategyBlue = [0, 1, 2].map((idx) => Number(document.getElementById(`strat-blue-${idx}`).value) || 0).filter(Boolean);
      loadAndRenderStrategyMatchup();
    };
  }
  document.getElementById("strategy-swap-btn").onclick = () => {
    state.strategyMatchKey = "";
    document.getElementById("strategy-match-select").value = "";
    const tmp = [...state.strategyRed];
    state.strategyRed = [...state.strategyBlue];
    state.strategyBlue = tmp;
    for (let i = 0; i < 3; i++) {
      document.getElementById(`strat-red-${i}`).value = String(state.strategyRed[i] || "");
      document.getElementById(`strat-blue-${i}`).value = String(state.strategyBlue[i] || "");
    }
    loadAndRenderStrategyMatchup();
  };
  document.getElementById("synergy-captain-select").onchange = (e) => {
    state.synergyCaptain = Number(e.target.value) || null;
    loadAndRenderSynergy(true);
  };
  document.querySelectorAll("#synergy-mode-tabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.synergyMode = b.dataset.synmode;
      loadAndRenderSynergy(true);
    };
  });
  document.getElementById("synergy-hide-picked").onchange = (e) => setHidePicked(e.target.checked);

  // Matches controls
  document.querySelectorAll("#matches-subtabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.matchesSubtab = b.dataset.subtab;
      renderMatchesView();
    };
  });
  document.querySelectorAll("#match-filter-tabs .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.matchFilter = b.dataset.mfilter;
      renderMatchLogContent();
    };
  });
  document.getElementById("match-search").oninput = (e) => { state.matchSearch = e.target.value; renderMatchLogContent(); };
  document.getElementById("day1-cutoff-select").onchange = (e) => {
    state.day1Cutoff = Number(e.target.value);
    if (state.day1Cutoff > 0 && state.matchFilter === "all") state.matchFilter = "upcoming";
    else if (state.day1Cutoff === 0 && state.matchFilter === "upcoming") state.matchFilter = "all";
    loadAndRenderMatchLog();
  };
  document.getElementById("reveal-actual-check").onchange = (e) => { state.revealActual = e.target.checked; renderMatchLogContent(); };

  const triggerQuickSync = () => {
    runEventSync(document.getElementById("quick-event-key").value.trim(), document.getElementById("quick-my-team").value.trim(), "", null);
  };
  document.getElementById("quick-sync-btn").onclick = triggerQuickSync;
  document.getElementById("quick-event-key").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); triggerQuickSync(); } };
  document.getElementById("quick-my-team").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); triggerQuickSync(); } };

  const prevExportTxt = document.getElementById("preview-export-txt-btn");
  if (prevExportTxt) prevExportTxt.onclick = () => openExportPreviewModal("records_txt");
  const prevExportCsv = document.getElementById("preview-export-csv-btn");
  if (prevExportCsv) prevExportCsv.onclick = () => openExportPreviewModal("teams_csv");
  const pickPrevTxt = document.getElementById("pick-preview-txt-btn");
  if (pickPrevTxt) pickPrevTxt.onclick = () => openExportPreviewModal("pick_lists_txt");
  document.getElementById("modal-preview-exports-btn").onclick = () => {
    closeUploadModal();
    openExportPreviewModal("records_txt");
  };

  // Raw data controls
  document.getElementById("raw-search").oninput = (e) => { state.rawSearch = e.target.value; renderRawTable(); };
  document.getElementById("raw-group-by").onchange = (e) => { state.rawGroupBy = e.target.value; renderRawTable(); };

  // Pick list controls
  const openRenamePickListModal = () => {
    const pl = activePickList();
    if (!pl) return;
    openConfirmModal({
      title: "Rename Pick List",
      message: `Enter a new name for "${pl.name}":`,
      confirmLabel: "Rename",
      confirmClass: "btn-primary",
      extraHtml: `<input type="text" class="field-input" id="rename-pl-modal-input" value="${esc(pl.name)}" style="width:100%;">`,
      onConfirm: async () => {
        const val = (document.getElementById("rename-pl-modal-input")?.value || "").trim();
        if (!val || val === pl.name) return;
        const res = await apiFetch(`/api/pick_lists/${pl.id}`, { method: "PUT", body: { name: val } });
        const idx = state.pickLists.findIndex((l) => l.id === pl.id);
        if (idx >= 0) state.pickLists[idx] = res.pickList;
        renderPickDock();
        showToast(`Renamed to "${val}"`);
      },
    });
    setTimeout(() => {
      const inp = document.getElementById("rename-pl-modal-input");
      if (inp) {
        inp.focus();
        inp.select();
        inp.onkeydown = (ev) => {
          if (ev.key === "Enter") { ev.preventDefault(); document.getElementById("modal-confirm-btn")?.click(); }
        };
      }
    }, 30);
  };
  const openDeletePickListModal = () => {
    const pl = activePickList();
    if (!pl) return;
    openConfirmModal({
      title: "Delete Pick List",
      message: `Delete "${pl.name}" and its ${pl.items.length} team(s)?`,
      confirmLabel: "Delete",
      onConfirm: async () => {
        await apiFetch(`/api/pick_lists/${pl.id}`, { method: "DELETE" });
        state.pickLists = state.pickLists.filter((l) => l.id !== pl.id);
        state.activePickListId = state.pickLists[0]?.id || null;
        renderHeader();
        renderPickDock();
        showToast("Deleted pick list");
      },
    });
  };

  document.getElementById("pick-new-btn").onclick = async () => {
    try {
      const res = await apiFetch("/api/pick_lists", { method: "POST", body: { name: `Pick List ${state.pickLists.length + 1}` } });
      state.pickLists.push(res.pickList);
      state.activePickListId = res.pickList.id;
      renderHeader();
      renderPickDock();
      showToast("Created pick list");
    } catch (err) {
      showToast(err.message, true);
    }
  };
  const pickMoreBtn = document.getElementById("pick-more-btn");
  if (pickMoreBtn) {
    pickMoreBtn.onclick = (e) => {
      const pl = activePickList();
      const rect = pickMoreBtn.getBoundingClientRect();
      const items = [];
      if (pl) {
        items.push({ label: "Rename Pick List…", action: openRenamePickListModal });
      }
      items.push(
        { label: "View pick_lists.txt", hint: "TXT", action: () => openExportPreviewModal("pick_lists_txt") },
        { label: "Download pick_lists.txt", hint: "↓", href: "/api/export/pick_lists.txt" },
      );
      if (pl) {
        items.push({ sep: true }, { label: "Delete Pick List", danger: true, action: openDeletePickListModal });
      }
      openRowContextMenu(e, pl ? pl.name : "Pick Lists", items, { anchorRect: rect });
    };
  }
  const pickRenameIn = document.getElementById("pick-rename-input");
  if (pickRenameIn) {
    pickRenameIn.onchange = async (e) => {
      const pl = activePickList();
      if (!pl) return;
      try {
        const res = await apiFetch(`/api/pick_lists/${pl.id}`, { method: "PUT", body: { name: e.target.value } });
        const idx = state.pickLists.findIndex((l) => l.id === pl.id);
        if (idx >= 0) state.pickLists[idx] = res.pickList;
        renderPickDock();
      } catch (err) {
        showToast(err.message, true);
      }
    };
  }
  document.getElementById("pick-seed-btn").onclick = async () => {
    const pl = activePickList();
    if (!pl) {
      showToast('Create a pick list first ("+ New").', true);
      return;
    }
    const prevItems = (pl.items || []).map((it) => ({ ...it }));
    try {
      const res = await apiFetch(`/api/pick_lists/${pl.id}/seed`, { method: "POST", body: { metric: state.config.primaryMetric, excludeOutliers: state.excludeOutliers } });
      const idx = state.pickLists.findIndex((l) => l.id === pl.id);
      if (idx >= 0) state.pickLists[idx] = res.pickList;
      renderHeader();
      renderPickDock();
      showToast("Ranked by Total Avg", {
        actionLabel: "Undo",
        duration: 5000,
        onAction: async () => {
          try { await savePickItems(pl, prevItems); } catch (err) { showToast(err.message, true); }
        },
      });
    } catch (err) {
      showToast(err.message, true);
    }
  };
  const pickDelBtn = document.getElementById("pick-del-btn");
  if (pickDelBtn) pickDelBtn.onclick = openDeletePickListModal;
  document.getElementById("pool-search").oninput = () => {
    renderPickPool(activePickList());
  };

  // Event sync form
  document.getElementById("event-sync-form").onsubmit = (e) => {
    e.preventDefault();
    runEventSync(
      document.getElementById("sync-event-key").value.trim(),
      document.getElementById("sync-my-team").value.trim(),
      document.getElementById("sync-tba-key").value.trim(),
      "sync-status",
    );
  };
  document.getElementById("clear-event-btn").onclick = async () => {
    try {
      await apiFetch("/api/event/clear", { method: "POST" });
      showToast("Cleared synced event");
      await refreshAll();
      closeUploadModal();
    } catch (err) {
      showToast(err.message, true);
    }
  };

  // Upload controls
  const fileIn = document.getElementById("file-input");
  const folderIn = document.getElementById("folder-input");
  document.getElementById("pick-files-btn").onclick = () => fileIn.click();
  document.getElementById("pick-folder-btn").onclick = () => folderIn.click();
  fileIn.onchange = () => { uploadFiles(fileIn.files); fileIn.value = ""; };
  folderIn.onchange = () => {
    uploadFiles(Array.from(folderIn.files).filter((f) => /\.(txt|csv|json)$/i.test(f.name)));
    folderIn.value = "";
  };

  const dz = document.getElementById("upload-dropzone");
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("dragover"); uploadFiles(e.dataTransfer.files); });

  document.getElementById("rescan-uploads-btn").onclick = async () => {
    try {
      const res = await apiFetch("/api/reload_uploads", { method: "POST" });
      document.getElementById("upload-status").innerHTML = `<div class="status-box ok">${esc(res.message)}</div>`;
      await refreshAll();
    } catch (err) {
      document.getElementById("upload-status").innerHTML = `<div class="status-box err">${esc(err.message)}</div>`;
    }
  };

  document.getElementById("paste-import-btn").onclick = async () => {
    const rawText = document.getElementById("paste-input").value.trim();
    if (!rawText) return;
    try {
      const res = await apiFetch("/api/upload", { method: "POST", body: { rawText } });
      document.getElementById("upload-status").innerHTML = `<div class="status-box ok">${esc(res.message)}</div>`;
      document.getElementById("paste-input").value = "";
      await refreshAll();
    } catch (err) {
      document.getElementById("upload-status").innerHTML = `<div class="status-box err">${esc(err.message)}</div>`;
    }
  };

  document.getElementById("schema-template-select").onchange = (e) => {
    const sel = e.target;
    const tplId = sel.value;
    const restorePrev = () => {
      const cur = state.templates.find((t) => t.seasonId === state.config?.seasonId);
      if (cur) sel.value = cur.id;
    };
    openConfirmModal({
      title: "Switch Season Schema",
      message: `Switch active game_config.json to '${tplId}'? Existing records and pick lists stay saved.`,
      confirmLabel: "Switch",
      onCancel: restorePrev,
      onConfirm: async () => {
        const res = await apiFetch("/api/config/apply_template", { method: "POST", body: { templateId: tplId } });
        showToast(res.message);
        closeUploadModal();
        await bootstrap();
      },
    });
  };

  document.querySelectorAll("#sync-past-presets [data-event-preset]").forEach((btn) => {
    btn.onclick = () => {
      const ek = btn.dataset.eventPreset;
      document.getElementById("sync-event-key").value = ek;
      const myTeam = document.getElementById("sync-my-team").value.trim();
      const tbaKey = document.getElementById("sync-tba-key").value.trim();
      runEventSync(ek, myTeam, tbaKey, "sync-status");
    };
  });

  document.getElementById("point-popover-close").onclick = closePointPopover;
  document.addEventListener("mousedown", (e) => {
    const pop = document.getElementById("point-popover");
    if (pop.classList.contains("open") && !pop.contains(e.target) && e.target.tagName !== "CANVAS") {
      closePointPopover();
    }
    const menu = document.getElementById("row-context-menu");
    if (menu && menu.classList.contains("open") && !menu.contains(e.target)) {
      closeRowContextMenu();
    }
  });
  window.addEventListener("scroll", closeRowContextMenu, true);
}

function isAnyModalOpen() {
  return Boolean(
    state.cmdOpen
    || document.getElementById("confirm-modal")?.classList.contains("open")
    || document.getElementById("raw-viewer-modal")?.classList.contains("open")
    || document.getElementById("video-modal")?.classList.contains("open")
    || document.getElementById("upload-modal")?.classList.contains("open"),
  );
}

function bindShortcuts() {
  document.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();

    // Cmd/Ctrl+K toggles Quick Jump Command Palette anywhere
    if ((e.metaKey || e.ctrlKey) && !e.altKey && k === "k") {
      e.preventDefault();
      if (state.cmdOpen) closeCommandPalette();
      else openCommandPalette();
      return;
    }

    // Strict topmost-only Escape stack
    if (e.key === "Escape") {
      hideTooltip();
      if (state.cmdOpen) { closeCommandPalette(); return; }
      if (document.getElementById("confirm-modal")?.classList.contains("open")) { closeConfirmModal(true); return; }
      if (document.getElementById("row-context-menu")?.classList.contains("open")) { closeRowContextMenu(); return; }
      if (document.getElementById("raw-viewer-modal")?.classList.contains("open")) { closeRawViewerModal(); return; }
      if (document.getElementById("video-modal")?.classList.contains("open")) { closeMatchVideoModal(); return; }
      if (document.getElementById("upload-modal")?.classList.contains("open")) { closeUploadModal(); return; }
      if (state.customizeOpen) { closeCustomizeDrawer(); return; }
      if (document.getElementById("point-popover")?.classList.contains("open")) { closePointPopover(); return; }
      return;
    }

    // Keyboard navigation inside open frosted right-click panel
    const ctxMenu = document.getElementById("row-context-menu");
    if (ctxMenu && ctxMenu.classList.contains("open")) {
      const ctxItems = Array.from(ctxMenu.querySelectorAll(".context-menu-item"));
      if (ctxItems.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        if (ctxMenuFocusIdx < 0) ctxMenuFocusIdx = e.key === "ArrowDown" ? 0 : ctxItems.length - 1;
        else ctxMenuFocusIdx = (ctxMenuFocusIdx + (e.key === "ArrowDown" ? 1 : -1) + ctxItems.length) % ctxItems.length;
        ctxItems.forEach((el, idx) => el.classList.toggle("ctx-focus", idx === ctxMenuFocusIdx));
        return;
      }
      if (e.key === "Enter" && ctxMenuFocusIdx >= 0 && ctxItems[ctxMenuFocusIdx]) {
        e.preventDefault();
        ctxItems[ctxMenuFocusIdx].click();
        return;
      }
    }

    // Never intercept OS/browser modifier combos (Cmd/Ctrl+C/F/L/P/T, Alt+...)
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const tag = (e.target.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select";
    if (typing) return;

    // Inside Video Modal: allow Left/Right arrows to step matches; block all other shortcuts
    if (document.getElementById("video-modal")?.classList.contains("open") && !document.getElementById("raw-viewer-modal")?.classList.contains("open")) {
      if (e.key === "ArrowLeft") { e.preventDefault(); stepVideoMatch(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); stepVideoMatch(1); }
      return;
    }
    if (isAnyModalOpen()) return;

    if (e.key === "/") {
      e.preventDefault();
      if (state.view === "matches") {
        if (state.matchesSubtab === "raw") document.getElementById("raw-search").focus();
        else document.getElementById("match-search").focus();
      } else {
        state.activeTeam = null;
        switchView("dashboard");
        document.getElementById("dash-search").focus();
      }
    } else if (e.key === "1") { state.activeTeam = null; switchView("dashboard"); }
    else if (e.key === "2") switchView("compare");
    else if (e.key === "3") switchView("matches");
    else if (k === "m" && state.myTeam) openTeamBreakdown(state.myTeam);
    else if (k === "c") (state.customizeOpen ? closeCustomizeDrawer() : openCustomizeDrawer());
    else if (k === "l") document.getElementById("toggle-picklist-btn").click();
    else if (k === "p") {
      state.density = state.density === "projector" ? "normal" : "projector";
      localStorage.setItem("sc_density", state.density);
      localStorage.setItem("sc_projector", state.density === "projector" ? "on" : "off");
      state.compareChartSig = "";
      applyDisplayPrefs();
      renderActiveView();
    } else if (k === "t") document.getElementById("toggle-theme-btn").click();
    else if (k === "f") {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
      else document.exitFullscreen?.();
    } else if (state.view === "dashboard" && state.activeTeam !== null) {
      if (e.key === "[") { e.preventDefault(); stepActiveTeam(-1); }
      else if (e.key === "]") { e.preventDefault(); stepActiveTeam(1); }
    } else if (state.view === "dashboard" && state.activeTeam === null && state.dashFilteredTeams.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const len = state.dashFilteredTeams.length;
        if (state.dashFocusIdx < 0) state.dashFocusIdx = e.key === "ArrowDown" ? 0 : len - 1;
        else state.dashFocusIdx = (state.dashFocusIdx + (e.key === "ArrowDown" ? 1 : -1) + len) % len;
        const rows = document.querySelectorAll("#dashboard-table tbody tr[data-team-row]");
        rows.forEach((tr, i) => tr.classList.toggle("kb-focus", i === state.dashFocusIdx));
        rows[state.dashFocusIdx]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && state.dashFocusIdx >= 0 && state.dashFilteredTeams[state.dashFocusIdx] != null) {
        e.preventDefault();
        openTeamBreakdown(state.dashFilteredTeams[state.dashFocusIdx]);
      }
    }
  });
}
