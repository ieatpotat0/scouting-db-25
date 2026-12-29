import { fmtNum } from "./api.js";

const chartRegistry = new Map();

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function getThemeTokens() {
  const big = document.documentElement.dataset.projector === "on";
  const isDark = document.documentElement.dataset.theme === "dark";
  return {
    isDark,
    ink: cssVar("--ink") || "#141413",
    axis: cssVar("--chart-axis") || "#43413B",
    grid: cssVar("--chart-grid") || "#DFDCD2",
    ref: cssVar("--chart-ref") || "#66635B",
    surface: cssVar("--chart-surface") || "#FFFFFF",
    tooltipBg: isDark ? "#1E2430" : "#141413",
    tooltipFg: isDark ? "#F2F4F7" : "#FFFFFF",
    tooltipBorder: isDark ? "#3A4456" : "#43413B",
    danger: cssVar("--red") || "#C42B1C",
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    monoFamily: '"IBM Plex Mono", ui-monospace, Menlo, monospace',
    fontSize: big ? 13 : 11,
    titleSize: big ? 13.5 : 11.5,
    lineWidth: big ? 2.8 : 2.2,
    pointRadius: big ? 5.5 : 4.5,
    series: [
      cssVar("--chart-series-1") || "#0052CC",
      cssVar("--chart-series-2") || "#D9381E",
      cssVar("--chart-series-3") || "#0F7B5F",
      cssVar("--chart-series-4") || "#C26D00",
      cssVar("--chart-series-5") || "#2D3748",
      cssVar("--chart-series-6") || "#9F2B68",
    ],
  };
}

export const POINT_STYLES = ["circle", "rect", "triangle", "rectRot", "star", "crossRot"];

export function destroyChart(key) {
  const chart = chartRegistry.get(key);
  if (chart) {
    chart.destroy();
    chartRegistry.delete(key);
  }
}

export function destroyChartsByPrefix(prefix) {
  for (const [key, chart] of Array.from(chartRegistry.entries())) {
    if (key.startsWith(prefix)) {
      chart.destroy();
      chartRegistry.delete(key);
    }
  }
}

function prepareCanvas(key, canvas) {
  destroyChart(key);
  if (canvas && typeof Chart !== "undefined" && Chart.getChart) {
    const attached = Chart.getChart(canvas);
    if (attached) attached.destroy();
  }
}

function register(key, instance) {
  chartRegistry.set(key, instance);
  return instance;
}

function tooltipStyle(tokens) {
  return {
    backgroundColor: tokens.tooltipBg,
    titleColor: tokens.tooltipFg,
    bodyColor: tokens.tooltipFg,
    borderColor: tokens.tooltipBorder,
    borderWidth: 1,
    padding: 9,
    cornerRadius: 4,
    titleFont: { family: tokens.monoFamily, size: tokens.fontSize, weight: "600" },
    bodyFont: { family: tokens.fontFamily, size: tokens.fontSize },
    boxPadding: 4,
  };
}

// Draw count badges directly on canvas when 2+ points share identical (x, y) coordinates.
function makeStackBadgePlugin(tokens) {
  return {
    id: "stackBadgePlugin",
    afterDatasetsDraw(chart) {
      const counts = new Map();
      chart.data.datasets.forEach((ds, dsi) => {
        const meta = chart.getDatasetMeta(dsi);
        if (meta.hidden) return;
        ds.data.forEach((pt, pi) => {
          const k = `${pt.x}|${pt.y}`;
          const el = meta.data[pi];
          if (!el) return;
          if (!counts.has(k)) counts.set(k, { x: el.x, y: el.y, n: 0 });
          counts.get(k).n += 1;
        });
      });

      const { ctx } = chart;
      ctx.save();
      counts.forEach((info) => {
        if (info.n < 2) return;
        const r = 9;
        const bx = info.x + 8;
        const by = info.y - 8;
        ctx.beginPath();
        ctx.arc(bx, by, r, 0, Math.PI * 2);
        ctx.fillStyle = tokens.danger;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = tokens.surface;
        ctx.stroke();

        ctx.fillStyle = "#FFFFFF";
        ctx.font = `700 10px ${tokens.monoFamily}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(info.n), bx, by + 0.5);
      });
      ctx.restore();
    },
  };
}

function collectStackedPoints(chart, xVal, yVal) {
  const hits = [];
  chart.data.datasets.forEach((ds, dsi) => {
    const meta = chart.getDatasetMeta(dsi);
    if (meta.hidden) return;
    ds.data.forEach((pt) => {
      if (pt.x === xVal && pt.y === yVal) {
        hits.push({ ...pt, colorHex: ds.borderColor });
      }
    });
  });
  return hits;
}

// Compare: multi-team line chart
export function renderCompareMetricLine(key, canvas, teams, metricKey, metricLabel, eventAvg, onPointClick) {
  prepareCanvas(key, canvas);
  const tokens = getThemeTokens();

  const datasets = teams.map((t, i) => ({
    label: `Team ${t.teamnum}`,
    data: (t.matchHistory || []).map((m) => {
      let y = 0;
      if (metricKey in m.computed) y = Number(m.computed[metricKey]);
      else if (typeof m.values[metricKey] === "boolean") y = m.values[metricKey] ? 1 : 0;
      else y = Number(m.values[metricKey] ?? 0);
      return {
        x: m.matchnum,
        y,
        teamnum: t.teamnum,
        alliance: m.color,
        scouter: m.scoutername,
        notes: m.notes || "",
        metricLabel,
      };
    }),
    borderColor: tokens.series[i % tokens.series.length],
    backgroundColor: tokens.series[i % tokens.series.length],
    pointStyle: POINT_STYLES[i % POINT_STYLES.length],
    pointRadius: tokens.pointRadius,
    pointHoverRadius: tokens.pointRadius + 2.5,
    borderWidth: tokens.lineWidth,
    tension: 0.14,
  }));

  const avgLinePlugin = {
    id: "avgRefLine",
    afterDatasetsDraw(chart) {
      if (!Number.isFinite(eventAvg)) return;
      const { ctx, chartArea, scales } = chart;
      const y = scales.y.getPixelForValue(eventAvg);
      if (y < chartArea.top || y > chartArea.bottom) return;
      ctx.save();
      ctx.strokeStyle = tokens.ref;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(chartArea.left, y);
      ctx.lineTo(chartArea.right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const labelText = `Evt Avg ${fmtNum(eventAvg)}`;
      ctx.font = `600 10px ${tokens.monoFamily}`;
      const tw = ctx.measureText(labelText).width;
      const lx = chartArea.right - tw - 10;
      const ly = y - 16;
      ctx.fillStyle = tokens.surface;
      ctx.globalAlpha = 0.92;
      ctx.fillRect(lx, ly, tw + 8, 13);
      ctx.globalAlpha = 1;
      ctx.fillStyle = tokens.ref;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(labelText, lx + 4, ly + 2);
      ctx.restore();
    },
  };

  const chart = new Chart(canvas, {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 320, easing: "easeOutQuart" },
      onHover: (evt, elements) => {
        evt.native.target.style.cursor = elements.length ? "pointer" : "default";
      },
      onClick: (evt, elements, ch) => {
        if (!elements.length || !onPointClick) return;
        const el = elements[0];
        const pt = ch.data.datasets[el.datasetIndex].data[el.index];
        const stacked = collectStackedPoints(ch, pt.x, pt.y);
        onPointClick(evt.native, stacked, metricLabel);
      },
      plugins: {
        legend: {
          position: "top",
          align: "end",
          labels: {
            color: tokens.ink,
            usePointStyle: true,
            boxWidth: 8,
            padding: 10,
            font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5, weight: "600" },
          },
        },
        tooltip: {
          ...tooltipStyle(tokens),
          callbacks: {
            title: (items) => `Match ${items[0].raw.x}`,
            label: (item) => {
              const r = item.raw;
              return ` Team ${r.teamnum}: ${fmtNum(r.y)} (${r.scouter})`;
            },
            afterBody: (items) => {
              const notes = items.map((it) => it.raw.notes).filter(Boolean);
              return notes.length ? [`Click point for notes`] : [];
            },
          },
        },
      },
      scales: {
        x: {
          type: "linear",
          min: 0,
          title: { display: true, text: "Match #", color: tokens.axis, font: { size: tokens.fontSize, weight: "600" } },
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
          grace: "4%",
        },
        y: {
          beginAtZero: true,
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
          grace: "10%",
        },
      },
    },
    plugins: [avgLinePlugin, makeStackBadgePlugin(tokens)],
  });
  return register(key, chart);
}

// Compare: multi-team enum bar chart
export function renderCompareEnumBar(key, canvas, teams, enumKey, enumValues) {
  prepareCanvas(key, canvas);
  const tokens = getThemeTokens();

  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: enumValues,
      datasets: teams.map((t, i) => ({
        label: `Team ${t.teamnum}`,
        data: enumValues.map((ev) => t.enums[enumKey]?.counts[ev] ?? 0),
        backgroundColor: tokens.series[i % tokens.series.length],
        borderRadius: 2,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 320, easing: "easeOutQuart" },
      plugins: {
        legend: {
          position: "top",
          align: "end",
          labels: { color: tokens.ink, boxWidth: 10, padding: 10, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5, weight: "600" } },
        },
        tooltip: {
          ...tooltipStyle(tokens),
          callbacks: {
            label: (c) => {
              const t = teams[c.datasetIndex];
              const pct = t.enums[enumKey]?.rates[c.label] ?? 0;
              return ` Team ${t.teamnum}: ${c.parsed.y} match(es) (${Math.round(pct)}%)`;
            },
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: tokens.ink, font: { size: tokens.fontSize, weight: "600" } } },
        y: {
          beginAtZero: true,
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, stepSize: 1, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
        },
      },
    },
  });
  return register(key, chart);
}

// Team breakdown: stacked phase bar per match
export function renderTeamPhaseBar(key, canvas, team, config, onBarClick) {
  prepareCanvas(key, canvas);
  const tokens = getThemeTokens();
  const phases = config.phases || [];
  const hist = team.matchHistory || [];
  const darkPhasePalette = [tokens.series[0], tokens.series[2], tokens.series[3], tokens.series[5]];

  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: hist.map((m) => `M${m.matchnum}`),
      datasets: phases.map((ph, idx) => ({
        label: ph.label,
        data: hist.map((m) => m.phasePoints[ph.key] || 0),
        backgroundColor: tokens.isDark ? darkPhasePalette[idx % darkPhasePalette.length] : ph.color,
        borderRadius: idx === phases.length - 1 ? 2 : 0,
        maxBarThickness: 42,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 320, easing: "easeOutQuart" },
      onHover: (evt, elements) => {
        if (onBarClick) evt.native.target.style.cursor = elements.length ? "pointer" : "default";
      },
      onClick: (evt, elements, ch) => {
        if (!elements.length || !onBarClick) return;
        const m = hist[elements[0].index];
        ch.tooltip?.setActiveElements([], { x: 0, y: 0 });
        ch.update("none");
        if (m) onBarClick(m);
      },
      plugins: {
        legend: {
          position: "top",
          align: "end",
          labels: { color: tokens.ink, boxWidth: 10, font: { size: tokens.fontSize - 0.5, weight: "600" } },
        },
        tooltip: {
          ...tooltipStyle(tokens),
          mode: "index",
          intersect: false,
          callbacks: {
            title: (items) => {
              const m = hist[items[0].dataIndex];
              return `Match ${m.matchnum} · Total ${fmtNum(m.computed[config.primaryMetric] ?? 0, 0)} pts`;
            },
            afterBody: (items) => {
              const m = hist[items[0].dataIndex];
              const lines = [];
              if (m.notes) lines.push(`Note: ${m.notes}`);
              if (onBarClick) lines.push("Click bar to open match video / .txt");
              return lines;
            },
          },
        },
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: tokens.ink, font: { family: tokens.monoFamily, size: tokens.fontSize, weight: "600" } } },
        y: { stacked: true, beginAtZero: true, grid: { color: tokens.grid }, ticks: { color: tokens.axis, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } } },
      },
    },
  });
  return register(key, chart);
}

// Team breakdown: multi-series lines per match
export function renderTeamLinesChart(key, canvas, team, metricDefs, onPointClick) {
  prepareCanvas(key, canvas);
  const tokens = getThemeTokens();
  const hist = team.matchHistory || [];

  const datasets = metricDefs.map((mdef, i) => ({
    label: mdef.shortLabel || mdef.label,
    data: hist.map((m) => {
      const y = mdef.key in m.computed ? Number(m.computed[mdef.key]) : Number(m.values[mdef.key] ?? 0);
      return {
        x: m.matchnum,
        y,
        teamnum: team.teamnum,
        alliance: m.color,
        scouter: m.scoutername,
        notes: m.notes || "",
        metricLabel: mdef.label,
      };
    }),
    borderColor: tokens.series[i % tokens.series.length],
    backgroundColor: tokens.series[i % tokens.series.length],
    pointStyle: POINT_STYLES[i % POINT_STYLES.length],
    pointRadius: tokens.pointRadius,
    pointHoverRadius: tokens.pointRadius + 2.5,
    borderWidth: tokens.lineWidth,
    tension: 0.14,
  }));

  const chart = new Chart(canvas, {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 320, easing: "easeOutQuart" },
      onHover: (evt, elements) => {
        evt.native.target.style.cursor = elements.length ? "pointer" : "default";
      },
      onClick: (evt, elements, ch) => {
        if (!elements.length || !onPointClick) return;
        const el = elements[0];
        const pt = ch.data.datasets[el.datasetIndex].data[el.index];
        const stacked = collectStackedPoints(ch, pt.x, pt.y);
        onPointClick(evt.native, stacked.length ? stacked : [{ ...pt, colorHex: ch.data.datasets[el.datasetIndex].borderColor }], pt.metricLabel);
      },
      plugins: {
        legend: {
          position: "top",
          align: "end",
          labels: { color: tokens.ink, usePointStyle: true, boxWidth: 10, boxHeight: 8, padding: 16, font: { size: tokens.fontSize - 0.5, weight: "600" } },
        },
        tooltip: tooltipStyle(tokens),
      },
      scales: {
        x: {
          type: "linear",
          min: 0,
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
          grace: "5%",
        },
        y: {
          beginAtZero: true,
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, stepSize: 1, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
          grace: "10%",
        },
      },
    },
    plugins: [makeStackBadgePlugin(tokens)],
  });
  return register(key, chart);
}

// Team breakdown: single team enum bar
export function renderTeamEnumBar(key, canvas, team, enumKey, enumValues) {
  prepareCanvas(key, canvas);
  const tokens = getThemeTokens();
  const enumData = team.enums[enumKey] || { counts: {}, rates: {} };

  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: enumValues,
      datasets: [{
        label: "Matches",
        data: enumValues.map((ev) => enumData.counts[ev] ?? 0),
        backgroundColor: [tokens.series[2], tokens.series[0], tokens.series[3], tokens.ref],
        borderRadius: 2,
        maxBarThickness: 56,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 320, easing: "easeOutQuart" },
      plugins: {
        legend: { display: false },
        tooltip: {
          ...tooltipStyle(tokens),
          callbacks: {
            label: (c) => ` ${c.parsed.y} match(es) (${Math.round(enumData.rates[c.label] ?? 0)}%)`,
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: tokens.ink, font: { size: tokens.fontSize, weight: "600" } } },
        y: {
          beginAtZero: true,
          grid: { color: tokens.grid },
          ticks: { color: tokens.axis, stepSize: 1, precision: 0, font: { family: tokens.monoFamily, size: tokens.fontSize - 0.5 } },
        },
      },
    },
  });
  return register(key, chart);
}
