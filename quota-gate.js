/**
 * quota-gate.js — Production-ready client-side daily quota (5/day) & Pro license gate.
 * Drop into repo root and load with: <script src="./quota-gate.js" defer></script>
 * Before any export/download, call: if (!window.QuotaGate.canExportAndConsume()) return;
 */
(function () {
  "use strict";

  const CONFIG = {
    dailyLimit: 100,
    quotaStorageKey: "wm_daily_quota_v1",
    licenseStorageKey: "wm_pro_license_v1",
    // Replace with your live checkout URL (Dodo Payments, Gumroad, Paddle, etc.)
    checkoutUrl: "https://YOUR-CHECKOUT-LINK",
    // Live Dodo Payments license validation endpoint
    validateEndpoint: "https://live.dodopayments.com/licenses/validate",
    revalidateEveryMs: 72 * 60 * 60 * 1000, // 72 hours
    badgeContainerSelector: "#quota-badge-slot", // Optional mount point
  };

  function todayKey() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota / private-mode errors
    }
  }

  function getSavedLicense() {
    const saved = readJSON(CONFIG.licenseStorageKey, null);
    return saved && saved.key ? saved : null;
  }

  function isPro() {
    return Boolean(getSavedLicense());
  }

  function getQuota() {
    const today = todayKey();
    const saved = readJSON(CONFIG.quotaStorageKey, null);
    if (saved && saved.date === today && Number.isInteger(saved.used) && saved.used >= 0) {
      return saved;
    }
    return { date: today, used: 0 };
  }

  function getRemaining() {
    if (isPro()) return Infinity;
    return Math.max(0, CONFIG.dailyLimit - getQuota().used);
  }

  function injectStyles() {
    if (document.getElementById("qg-styles")) return;
    const style = document.createElement("style");
    style.id = "qg-styles";
    style.textContent = `
      .qg-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-family: 'Poppins', system-ui, -apple-system, sans-serif;
        font-size: 12px;
        font-weight: 500;
        padding: 6px 12px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.75);
        border: 1px solid rgba(148, 163, 184, 0.22);
        backdrop-filter: blur(10px);
        color: #e2e8f0;
        cursor: pointer;
        transition: border-color 0.2s, transform 0.15s;
      }
      .qg-badge:hover { border-color: rgba(34, 211, 238, 0.6); }
      .qg-badge.qg-pro { color: #4ade80; border-color: rgba(74, 222, 128, 0.35); }
      .qg-badge.qg-empty { color: #f87171; border-color: rgba(248, 113, 113, 0.45); }
      .qg-floating {
        position: fixed;
        bottom: 18px;
        right: 18px;
        z-index: 9990;
      }
      .qg-backdrop {
        display: none;
        position: fixed;
        inset: 0;
        z-index: 9999;
        background: rgba(2, 6, 23, 0.78);
        backdrop-filter: blur(8px);
        align-items: center;
        justify-content: center;
        padding: 16px;
        font-family: 'Poppins', system-ui, -apple-system, sans-serif;
      }
      .qg-backdrop.qg-open { display: flex; }
      .qg-card {
        width: 100%;
        max-width: 410px;
        background: linear-gradient(180deg, rgba(15, 23, 42, 0.96), rgba(8, 11, 18, 0.98));
        border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 18px;
        padding: 26px;
        color: #f8fafc;
        box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
      }
      .qg-card h3 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
      .qg-card p { margin: 0 0 18px; font-size: 13.5px; line-height: 1.55; color: #94a3b8; }
      .qg-cta {
        display: block;
        text-align: center;
        padding: 12px 16px;
        border-radius: 11px;
        background: linear-gradient(90deg, #06b6d4, #8b5cf6);
        color: #fff;
        font-size: 14px;
        font-weight: 600;
        text-decoration: none;
        margin-bottom: 16px;
        transition: opacity 0.2s;
      }
      .qg-cta:hover { opacity: 0.92; }
      .qg-row { display: flex; gap: 8px; margin-bottom: 10px; }
      .qg-input {
        flex: 1;
        padding: 10px 12px;
        border-radius: 10px;
        border: 1px solid #334155;
        background: #020617;
        color: #f8fafc;
        font-size: 13.5px;
        outline: none;
      }
      .qg-input:focus { border-color: #22d3ee; }
      .qg-btn {
        padding: 10px 16px;
        border-radius: 10px;
        border: none;
        background: #22c55e;
        color: #052e16;
        font-weight: 600;
        font-size: 13.5px;
        cursor: pointer;
      }
      .qg-btn:disabled { opacity: 0.6; cursor: not-allowed; }
      .qg-msg { margin: 0 0 12px; font-size: 12px; min-height: 16px; color: #f87171; }
      .qg-close {
        width: 100%;
        padding: 9px;
        border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: transparent;
        color: #94a3b8;
        font-size: 13px;
        cursor: pointer;
      }
      .qg-close:hover { color: #f8fafc; border-color: rgba(148, 163, 184, 0.45); }
    `;
    document.head.appendChild(style);
  }

  function injectUI() {
    if (!document.getElementById("qg-modal")) {
      const backdrop = document.createElement("div");
      backdrop.id = "qg-modal";
      backdrop.className = "qg-backdrop";
      backdrop.innerHTML = `
        <div class="qg-card" role="dialog" aria-modal="true" aria-labelledby="qg-title">
          <h3 id="qg-title">Daily Limit Reached</h3>
          <p id="qg-desc">
            You have used all <strong>${CONFIG.dailyLimit} free exports</strong> for today.
            Your quota resets at midnight, or unlock unlimited high-quality exports with a Pro key.
          </p>
          <a class="qg-cta" href="${CONFIG.checkoutUrl}" target="_blank" rel="noopener noreferrer">
            Unlock Unlimited Exports
          </a>
          <div class="qg-row">
            <input id="qg-input" class="qg-input" type="text" placeholder="Paste license key..." autocomplete="off" />
            <button id="qg-unlock" class="qg-btn" type="button">Unlock</button>
          </div>
          <p id="qg-msg" class="qg-msg"></p>
          <button id="qg-close" class="qg-close" type="button">Close</button>
        </div>
      `;
      document.body.appendChild(backdrop);
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeModal();
      });
      document.getElementById("qg-close").addEventListener("click", closeModal);
      document.getElementById("qg-unlock").addEventListener("click", handleUnlock);
    }

    if (!document.getElementById("qg-badge")) {
      const badge = document.createElement("button");
      badge.id = "qg-badge";
      badge.type = "button";
      badge.className = "qg-badge";
      badge.addEventListener("click", () => {
        if (!isPro()) openModal(false);
      });
      const slot = document.querySelector(CONFIG.badgeContainerSelector);
      if (slot) {
        slot.appendChild(badge);
      } else {
        badge.classList.add("qg-floating");
        document.body.appendChild(badge);
      }
    }

    updateBadge();
  }

  function updateBadge() {
    const badge = document.getElementById("qg-badge");
    if (!badge) return;
    badge.classList.remove("qg-pro", "qg-empty");
    if (isPro()) {
      badge.textContent = "Pro · Unlimited";
      badge.classList.add("qg-pro");
      return;
    }
    const left = getRemaining();
    badge.textContent = `${left} / ${CONFIG.dailyLimit} free left today`;
    if (left === 0) badge.classList.add("qg-empty");
  }

  function openModal(limitHit = true) {
    const modal = document.getElementById("qg-modal");
    const title = document.getElementById("qg-title");
    const desc = document.getElementById("qg-desc");
    const msg = document.getElementById("qg-msg");
    if (!modal) return;
    title.textContent = limitHit ? "Daily Limit Reached" : "Upgrade to Pro";
    desc.innerHTML = limitHit
      ? `You have used all <strong>${CONFIG.dailyLimit} free exports</strong> for today. Your quota resets at midnight, or enter a Pro license key for unlimited exports.`
      : `You have <strong>${getRemaining()} of ${CONFIG.dailyLimit}</strong> free exports left today. Enter a Pro license key to unlock unlimited exports.`;
    msg.textContent = "";
    modal.classList.add("qg-open");
  }

  function closeModal() {
    const modal = document.getElementById("qg-modal");
    if (modal) modal.classList.remove("qg-open");
  }

  async function validateKeyRemote(licenseKey) {
    const res = await fetch(CONFIG.validateEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: licenseKey }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return Boolean(data && data.valid);
  }

  async function handleUnlock() {
    const input = document.getElementById("qg-input");
    const btn = document.getElementById("qg-unlock");
    const msg = document.getElementById("qg-msg");
    const key = (input.value || "").trim();
    if (!key) {
      msg.style.color = "#f87171";
      msg.textContent = "Please enter a license key.";
      return;
    }
    btn.disabled = true;
    msg.style.color = "#94a3b8";
    msg.textContent = "Verifying key...";
    try {
      const valid = await validateKeyRemote(key);
      if (valid) {
        writeJSON(CONFIG.licenseStorageKey, { key, checkedAt: Date.now() });
        updateBadge();
        closeModal();
      } else {
        msg.style.color = "#f87171";
        msg.textContent = "Invalid or expired license key.";
      }
    } catch {
      msg.style.color = "#f87171";
      msg.textContent = "Could not verify right now. Please try again.";
    } finally {
      btn.disabled = false;
    }
  }

  async function backgroundRevalidate() {
    const saved = getSavedLicense();
    if (!saved) return;
    if (Date.now() - (saved.checkedAt || 0) < CONFIG.revalidateEveryMs) return;
    try {
      const valid = await validateKeyRemote(saved.key);
      if (valid) {
        saved.checkedAt = Date.now();
        writeJSON(CONFIG.licenseStorageKey, saved);
      } else {
        localStorage.removeItem(CONFIG.licenseStorageKey);
        updateBadge();
      }
    } catch {
      // Keep cached access if user is temporarily offline
    }
  }

  function canExportAndConsume() {
    if (isPro()) return true;
    const quota = getQuota();
    if (quota.used >= CONFIG.dailyLimit) {
      openModal(true);
      return false;
    }
    quota.used += 1;
    writeJSON(CONFIG.quotaStorageKey, quota);
    updateBadge();
    return true;
  }

  function init() {
    injectStyles();
    injectUI();
    backgroundRevalidate();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.QuotaGate = {
    canExportAndConsume,
    getRemaining,
    isPro,
    openModal,
    closeModal,
    updateBadge,
  };
})();
