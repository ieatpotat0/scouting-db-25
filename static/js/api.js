export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function apiFetch(url, options = {}) {
  const opts = { ...options };
  if (opts.body && !(opts.body instanceof FormData) && typeof opts.body === "object") {
    opts.headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  const contentType = res.headers.get("content-type") || "";
  const data = contentType.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const message = (data && data.error) ? data.error : `Request failed (${res.status})`;
    const err = new Error(message);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

export function fmtNum(value, decimals = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n - Math.round(n)) < 0.001 && decimals > 0) {
    return n.toFixed(decimals);
  }
  return n.toFixed(decimals);
}

export function fmtSmart(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1);
}

export function pctBandClass(percentile) {
  const p = Number(percentile);
  if (!Number.isFinite(p)) return "pct-2";
  if (p >= 80) return "pct-4";
  if (p >= 60) return "pct-3";
  if (p >= 40) return "pct-2";
  if (p >= 20) return "pct-1";
  return "pct-0";
}

export function pctColorHex(percentile) {
  const p = Number(percentile);
  if (p >= 80) return "#0F7B5F";
  if (p >= 60) return "#2E9A74";
  if (p >= 40) return "#7E838C";
  if (p >= 20) return "#D47A4C";
  return "#C42B1C";
}

export function showToast(message, isError = false) {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

export function openConfirmModal({ title, message, confirmLabel = "Confirm", extraHtml = "", onConfirm }) {
  const backdrop = document.getElementById("confirm-modal");
  document.getElementById("modal-title").textContent = title || "Confirm";
  document.getElementById("modal-message").textContent = message || "";
  document.getElementById("modal-extra").innerHTML = extraHtml;
  const confirmBtn = document.getElementById("modal-confirm-btn");
  const cancelBtn = document.getElementById("modal-cancel-btn");
  confirmBtn.textContent = confirmLabel;
  backdrop.classList.add("open");

  const cleanup = () => {
    backdrop.classList.remove("open");
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    backdrop.onclick = null;
  };

  confirmBtn.onclick = async () => {
    const keepOpen = await onConfirm(backdrop);
    if (keepOpen !== true) cleanup();
  };
  cancelBtn.onclick = cleanup;
  backdrop.onclick = (e) => {
    if (e.target === backdrop) cleanup();
  };
}
