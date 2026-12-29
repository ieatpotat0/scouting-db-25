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
  return n.toFixed(decimals);
}

export function fmtSmart(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1);
}

export function pctBandClass(percentile) {
  const p = Number(percentile);
  if (!Number.isFinite(p)) return "pct-mid";
  if (p >= 70) return "pct-high";
  if (p >= 30) return "pct-mid";
  return "pct-low";
}

function ordinal(n) {
  const r = Math.round(n);
  const mod100 = r % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${r}th`;
  const mod10 = r % 10;
  if (mod10 === 1) return `${r}st`;
  if (mod10 === 2) return `${r}nd`;
  if (mod10 === 3) return `${r}rd`;
  return `${r}th`;
}

export function pctBandLabel(percentile) {
  const p = Number(percentile);
  if (!Number.isFinite(p)) return "Middle";
  const ord = ordinal(p);
  if (p >= 70) return `Top ${Math.max(1, 100 - Math.round(p))}% (${ord} %ile)`;
  if (p >= 30) return `Middle (${ord} %ile)`;
  return `Bottom ${Math.max(1, Math.round(p))}% (${ord} %ile)`;
}

export function showToast(message, isErrorOrOpts = false) {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const opts = typeof isErrorOrOpts === "object" && isErrorOrOpts !== null
    ? isErrorOrOpts
    : { isError: Boolean(isErrorOrOpts) };
  const el = document.createElement("div");
  el.className = `toast${opts.isError ? " error" : ""}`;

  const msgSpan = document.createElement("span");
  msgSpan.textContent = message;
  el.appendChild(msgSpan);

  let timerId = null;
  const dismiss = () => {
    if (timerId) clearTimeout(timerId);
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 180);
  };

  if (opts.actionLabel && typeof opts.onAction === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = opts.actionLabel;
    btn.onclick = async () => {
      btn.disabled = true;
      dismiss();
      try {
        await opts.onAction();
      } catch (err) {
        showToast(err?.message || "Undo failed", true);
      }
    };
    el.appendChild(btn);
  }

  stack.appendChild(el);
  const ttl = opts.duration || (opts.actionLabel ? 5500 : 3200);
  timerId = setTimeout(dismiss, ttl);
}

let activeConfirmCleanup = null;

export function closeConfirmModal() {
  if (activeConfirmCleanup) activeConfirmCleanup(true);
}

export function openConfirmModal({ title, message, confirmLabel = "Confirm", confirmClass = "btn-danger", extraHtml = "", onConfirm, onCancel }) {
  const backdrop = document.getElementById("confirm-modal");
  document.getElementById("modal-title").textContent = title || "Confirm";
  document.getElementById("modal-message").textContent = message || "";
  document.getElementById("modal-extra").innerHTML = extraHtml;
  const confirmBtn = document.getElementById("modal-confirm-btn");
  const cancelBtn = document.getElementById("modal-cancel-btn");
  confirmBtn.className = `btn ${confirmClass}`;
  confirmBtn.textContent = confirmLabel;
  backdrop.classList.add("open");

  const cleanup = (wasCanceled = false) => {
    backdrop.classList.remove("open");
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    backdrop.onclick = null;
    activeConfirmCleanup = null;
    if (wasCanceled && typeof onCancel === "function") onCancel();
  };
  activeConfirmCleanup = cleanup;

  confirmBtn.onclick = async () => {
    try {
      const keepOpen = await onConfirm(backdrop);
      if (keepOpen !== true) cleanup(false);
    } catch (err) {
      showToast(err?.message || "Action failed", true);
    }
  };
  cancelBtn.onclick = () => cleanup(true);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) cleanup(true);
  };
}
