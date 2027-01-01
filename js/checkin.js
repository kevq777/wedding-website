/**
 * Kevin & Shannel — Protocol & Usher Check-In App
 * Features:
 * - PIN-2003 PBKDF2 + AES-256-GCM decryption of encrypted guest vault
 * - Full offline support (Service Worker + localStorage queue)
 * - Live Camera QR Code Scanner (scans Pass IDs KS-001..KS-180)
 * - Partial & full party check-in (+ / - stepper + 1-tap Check In All)
 * - Walk-In Guest registration
 * - Multi-device real-time sync via Google Apps Script Web App
 */

(function () {
  "use strict";

  // Optional: Hardcode your deployed Google Apps Script Check-In Sync Web App URL here
  // so every usher phone syncs automatically without manual setup!
  const DEFAULT_SYNC_URL = "";

  const STORAGE_GUESTS = "ks_checkin_guests_v1";
  const STORAGE_STATE = "ks_checkin_state_v1";
  const STORAGE_WALKINS = "ks_checkin_walkins_v1";
  const STORAGE_QUEUE = "ks_checkin_queue_v1";
  const STORAGE_SYNC_URL = "ks_checkin_sync_url_v1";
  const STORAGE_DEVICE = "ks_checkin_device_v1";
  const STORAGE_PIN_OK = "ks_checkin_pin_v1";

  let masterGuests = [];
  let walkIns = [];
  let checkinState = {}; // { [id]: { arrived: number, updatedAt: number, device: string } }
  let syncQueue = [];
  let currentPin = "";
  let currentFilter = "all";
  let syncTimer = null;
  let lastSyncAt = 0;
  let qrScanner = null;
  let scannerRunning = false;

  // Register offline Service Worker
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw-checkin.js").catch((err) => {
      console.warn("SW registration note:", err);
    });
  }

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getDeviceLabel() {
    let lbl = localStorage.getItem(STORAGE_DEVICE);
    if (!lbl) {
      lbl = "Usher-" + Math.random().toString(36).slice(2, 6).toUpperCase();
      localStorage.setItem(STORAGE_DEVICE, lbl);
    }
    return lbl;
  }

  function getSyncUrl() {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = params.get("sync");
    if (paramUrl && paramUrl.startsWith("https://script.google.com/")) {
      localStorage.setItem(STORAGE_SYNC_URL, paramUrl);
      return paramUrl;
    }
    return localStorage.getItem(STORAGE_SYNC_URL) || DEFAULT_SYNC_URL;
  }

  // ===== CRYPTO: Decrypt data/checkin-vault.json with PIN =====
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function decryptVault(pin) {
    const res = await fetch("./data/checkin-vault.json", { cache: "no-store" }).catch(() => null);
    if (!res || !res.ok) {
      // Fallback to cached decrypted list if offline & previously unlocked
      const cached = localStorage.getItem(STORAGE_GUESTS);
      if (cached && sessionStorage.getItem(STORAGE_PIN_OK) === pin) {
        return JSON.parse(cached);
      }
      throw new Error("Could not load guest vault");
    }
    const vault = await res.json();
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      "raw",
      enc.encode(pin),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );
    const aesKey = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: b64ToBytes(vault.salt),
        iterations: vault.iterations || 120000,
        hash: "SHA-256"
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(vault.iv) },
      aesKey,
      b64ToBytes(vault.data)
    );
    const jsonStr = new TextDecoder("utf-8").decode(plainBuf);
    return JSON.parse(jsonStr);
  }

  // ===== PIN KEYPAD LOGIC =====
  let enteredPin = "";

  function updatePinDots() {
    const dots = document.querySelectorAll("#pinDots .pin-dot");
    dots.forEach((d, i) => d.classList.toggle("filled", i < enteredPin.length));
  }

  async function tryUnlock(pin) {
    const errEl = $("pinError");
    errEl.textContent = "Unlocking...";
    try {
      const guests = await decryptVault(pin);
      currentPin = pin;
      masterGuests = guests;
      localStorage.setItem(STORAGE_GUESTS, JSON.stringify(guests));
      sessionStorage.setItem(STORAGE_PIN_OK, pin);
      errEl.textContent = "";
      launchApp();
    } catch (err) {
      enteredPin = "";
      updatePinDots();
      errEl.textContent = "Incorrect PIN. Please try again.";
      if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
    }
  }

  $("keypad").addEventListener("click", (e) => {
    const btn = e.target.closest(".key-btn");
    if (!btn) return;
    const key = btn.dataset.key;
    $("pinError").textContent = "";
    if (key === "clear") {
      enteredPin = "";
    } else if (key === "back") {
      enteredPin = enteredPin.slice(0, -1);
    } else if (enteredPin.length < 4) {
      enteredPin += key;
    }
    updatePinDots();
    if (enteredPin.length === 4) {
      tryUnlock(enteredPin);
    }
  });

  // Also allow desktop keyboard PIN entry
  document.addEventListener("keydown", (e) => {
    if ($("pinScreen").classList.contains("hidden")) return;
    if (/^\d$/.test(e.key) && enteredPin.length < 4) {
      enteredPin += e.key;
      updatePinDots();
      if (enteredPin.length === 4) tryUnlock(enteredPin);
    } else if (e.key === "Backspace") {
      enteredPin = enteredPin.slice(0, -1);
      updatePinDots();
    }
  });

  // ===== STATE PERSISTENCE =====
  function loadLocalState() {
    try { checkinState = JSON.parse(localStorage.getItem(STORAGE_STATE) || "{}"); } catch { checkinState = {}; }
    try { walkIns = JSON.parse(localStorage.getItem(STORAGE_WALKINS) || "[]"); } catch { walkIns = []; }
    try { syncQueue = JSON.parse(localStorage.getItem(STORAGE_QUEUE) || "[]"); } catch { syncQueue = []; }
  }

  function saveLocalState() {
    localStorage.setItem(STORAGE_STATE, JSON.stringify(checkinState));
    localStorage.setItem(STORAGE_WALKINS, JSON.stringify(walkIns));
    localStorage.setItem(STORAGE_QUEUE, JSON.stringify(syncQueue));
  }

  function allGuests() {
    return [...masterGuests, ...walkIns].sort((a, b) => a.name.localeCompare(b.name));
  }

  function getArrived(id) {
    return checkinState[id] ? Number(checkinState[id].arrived) || 0 : 0;
  }

  function formatTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  // ===== CHECK-IN MUTATIONS =====
  function setGuestArrived(guest, count) {
    const clamped = Math.max(0, Math.min(guest.seats, count));
    const now = Date.now();
    const device = getDeviceLabel();
    checkinState[guest.id] = { arrived: clamped, updatedAt: now, device };

    syncQueue.push({
      type: "checkin",
      id: guest.id,
      name: guest.name,
      seats: guest.seats,
      arrived: clamped,
      updatedAt: now,
      device
    });
    saveLocalState();
    render();
    flushSyncQueue();

    if (clamped === guest.seats) {
      showToast(`✓ ${guest.name} checked in (${clamped}/${guest.seats})`);
    } else if (clamped === 0) {
      showToast(`Check-in cleared for ${guest.name}`);
    } else {
      showToast(`${guest.name}: ${clamped}/${guest.seats} arrived`);
    }
  }

  function addWalkInGuest(name, seats, accompanying, attendance, dietary) {
    const now = Date.now();
    const device = getDeviceLabel();
    const id = "WI-" + String(walkIns.length + 1).padStart(3, "0") + "-" + Math.random().toString(36).slice(2, 4).toUpperCase();
    const guest = {
      id,
      name: name.trim(),
      accompanying: accompanying.trim(),
      seats: Number(seats) || 1,
      attendance: attendance || "Full Day",
      dietary: dietary.trim(),
      isWalkIn: true,
      createdAt: now,
      device
    };
    walkIns.push(guest);
    checkinState[id] = { arrived: guest.seats, updatedAt: now, device };
    syncQueue.push({
      type: "walkin",
      id,
      name: guest.name,
      seats: guest.seats,
      arrived: guest.seats,
      updatedAt: now,
      device,
      guest
    });
    saveLocalState();
    render();
    flushSyncQueue();
    showToast(`✓ Walk-in added & checked in: ${guest.name}`);
  }

  // ===== MULTI-DEVICE LIVE SYNC =====
  function updateSyncBadge() {
    const pill = $("syncStatusBtn");
    const txt = $("syncStatusText");
    const url = getSyncUrl();

    pill.classList.remove("offline", "local");
    if (!navigator.onLine) {
      pill.classList.add("offline");
      txt.textContent = syncQueue.length ? `Offline (${syncQueue.length} queued)` : "Offline Mode";
    } else if (!url) {
      pill.classList.add("local");
      txt.textContent = "Local • Set Sync";
    } else if (syncQueue.length > 0) {
      pill.classList.add("offline");
      txt.textContent = `Syncing (${syncQueue.length})...`;
    } else {
      txt.textContent = "Live Synced";
    }

    const metaEl = $("syncMetaInfo");
    if (metaEl) {
      metaEl.textContent = lastSyncAt
        ? `Last synced at ${formatTime(lastSyncAt)} • Pending queue: ${syncQueue.length}`
        : url
          ? "Live sync configured — waiting for first sync."
          : "No sync URL set yet — all check-ins are safely saved offline on this device.";
    }
  }

  async function flushSyncQueue() {
    updateSyncBadge();
    const url = getSyncUrl();
    if (!url || !navigator.onLine || syncQueue.length === 0) return;

    const batch = [...syncQueue];
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ pin: currentPin, events: batch })
      });
      if (res.ok) {
        syncQueue = syncQueue.slice(batch.length);
        lastSyncAt = Date.now();
        saveLocalState();
      }
    } catch (err) {
      console.warn("Sync push queued for retry:", err);
    }
    updateSyncBadge();
  }

  async function pullRemoteState() {
    const url = getSyncUrl();
    if (!url || !navigator.onLine) {
      updateSyncBadge();
      return;
    }
    try {
      await flushSyncQueue();
      const res = await fetch(`${url}?pin=${encodeURIComponent(currentPin)}&t=${Date.now()}`, {
        cache: "no-store"
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;

      let changed = false;
      // Merge check-in states (newer timestamp wins)
      if (data.checkins) {
        for (const [id, remote] of Object.entries(data.checkins)) {
          const local = checkinState[id];
          if (!local || (remote.updatedAt || 0) > (local.updatedAt || 0)) {
            checkinState[id] = remote;
            changed = true;
          }
        }
      }
      // Merge walk-ins from other usher devices
      if (Array.isArray(data.walkins)) {
        const existingIds = new Set(walkIns.map((w) => w.id));
        data.walkins.forEach((w) => {
          if (w && w.id && !existingIds.has(w.id)) {
            walkIns.push({ ...w, isWalkIn: true });
            existingIds.add(w.id);
            changed = true;
          }
        });
      }

      lastSyncAt = Date.now();
      if (changed) {
        saveLocalState();
        render();
      }
    } catch (err) {
      console.warn("Sync pull note:", err);
    }
    updateSyncBadge();
  }

  window.addEventListener("online", () => {
    showToast("Back online — syncing check-ins...");
    pullRemoteState();
  });
  window.addEventListener("offline", () => {
    showToast("Offline mode active — check-ins saved locally");
    updateSyncBadge();
  });

  // ===== RENDER UI =====
  function render() {
    const guests = allGuests();
    let totalSeats = 0, arrivedSeats = 0, arrivedParties = 0;
    let cntPending = 0, cntArrived = 0, cntPartial = 0, cntDietary = 0, cntWalkins = 0;

    guests.forEach((g) => {
      const a = getArrived(g.id);
      totalSeats += g.seats;
      arrivedSeats += a;
      if (a > 0) arrivedParties += 1;
      if (a === 0) cntPending += 1;
      else if (a >= g.seats) cntArrived += 1;
      else cntPartial += 1;
      if (g.dietary) cntDietary += 1;
      if (g.isWalkIn) cntWalkins += 1;
    });

    $("statArrivedGuests").textContent = arrivedSeats;
    $("statTotalGuests").textContent = totalSeats;
    $("statArrivedParties").textContent = arrivedParties;
    $("statTotalParties").textContent = guests.length;
    $("statWalkIns").textContent = cntWalkins;
    const pct = totalSeats > 0 ? Math.round((arrivedSeats / totalSeats) * 100) : 0;
    $("progressFill").style.width = `${pct}%`;

    $("cntAll").textContent = guests.length;
    $("cntPending").textContent = cntPending;
    $("cntArrived").textContent = cntArrived + cntPartial;
    $("cntPartial").textContent = cntPartial;
    $("cntDietary").textContent = cntDietary;
    $("cntWalkins").textContent = cntWalkins;

    const q = $("searchInput").value.trim().toLowerCase();
    $("searchClear").classList.toggle("visible", q.length > 0);

    const filtered = guests.filter((g) => {
      const a = getArrived(g.id);
      if (currentFilter === "pending" && a > 0) return false;
      if (currentFilter === "arrived" && a === 0) return false;
      if (currentFilter === "partial" && !(a > 0 && a < g.seats)) return false;
      if (currentFilter === "dietary" && !g.dietary) return false;
      if (currentFilter === "walkins" && !g.isWalkIn) return false;
      if (!q) return true;
      const hay = `${g.name} ${g.accompanying} ${g.id} ${g.dietary} ${g.attendance}`.toLowerCase();
      return hay.includes(q);
    });

    const listEl = $("guestList");
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No matching guests found. Tap <strong>+ Add Walk-In</strong> if this is an unlisted guest.</div>`;
      return;
    }

    listEl.innerHTML = filtered.map((g) => {
      const a = getArrived(g.id);
      const st = checkinState[g.id];
      const isFull = a >= g.seats;
      const isPartial = a > 0 && a < g.seats;
      const cardCls = isFull ? "g-card arrived-full" : isPartial ? "g-card arrived-partial" : "g-card";
      const btnLabel = isFull
        ? `Arrived ✓`
        : isPartial
          ? `Check In All (${g.seats})`
          : g.seats > 1
            ? `Check In All (${g.seats})`
            : `Check In`;

      return `
        <div class="${cardCls}" data-id="${escapeHtml(g.id)}">
          <div class="g-info">
            <div class="g-top">
              <span class="g-id">${escapeHtml(g.id)}</span>
              ${g.isWalkIn ? '<span class="g-walkin-tag">Walk-In</span>' : ""}
              <span class="g-att">${escapeHtml(g.attendance)} &bull; ${g.seats} ${g.seats === 1 ? "Seat" : "Seats"}</span>
            </div>
            <div class="g-name">${escapeHtml(g.name)}</div>
            ${g.accompanying ? `<div class="g-acc">With: ${escapeHtml(g.accompanying)}</div>` : ""}
            <div class="g-badges">
              ${g.dietary ? `<span class="diet-pill">🍽 ${escapeHtml(g.dietary)}</span>` : ""}
              ${a > 0 && st && st.updatedAt ? `<span class="time-pill">${a}/${g.seats} checked in at ${formatTime(st.updatedAt)}</span>` : ""}
            </div>
          </div>
          <div class="g-controls">
            <button type="button" class="btn-checkin ${isFull ? "checked" : ""}" data-action="toggle-full" data-id="${escapeHtml(g.id)}">${btnLabel}</button>
            ${g.seats > 1 ? `
              <div class="stepper" aria-label="Partial arrival count">
                <button type="button" class="step-btn" data-action="dec" data-id="${escapeHtml(g.id)}">&minus;</button>
                <span class="step-val">${a} / ${g.seats}</span>
                <button type="button" class="step-btn" data-action="inc" data-id="${escapeHtml(g.id)}">+</button>
              </div>
            ` : ""}
          </div>
        </div>
      `;
    }).join("");
  }

  // Event delegation on guest list
  $("guestList").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    const guest = allGuests().find((g) => g.id === id);
    if (!guest) return;

    const current = getArrived(id);
    if (action === "toggle-full") {
      if (current >= guest.seats) {
        if (confirm(`Undo check-in for ${guest.name}?`)) {
          setGuestArrived(guest, 0);
        }
      } else {
        setGuestArrived(guest, guest.seats);
      }
    } else if (action === "inc") {
      setGuestArrived(guest, current + 1);
    } else if (action === "dec") {
      setGuestArrived(guest, current - 1);
    }
  });

  // Search & filters
  $("searchInput").addEventListener("input", render);
  $("searchClear").addEventListener("click", () => {
    $("searchInput").value = "";
    render();
    $("searchInput").focus();
  });
  $("filterRow").addEventListener("click", (e) => {
    const chip = e.target.closest(".f-chip");
    if (!chip) return;
    document.querySelectorAll(".f-chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    currentFilter = chip.dataset.filter;
    render();
  });

  // ===== QR SCANNER =====
  function extractPassId(decodedText) {
    const txt = (decodedText || "").trim();
    // Direct Pass ID: KS-001 or WI-001-XX
    const direct = txt.match(/\b(KS-\d{3}|WI-\d{3}-[A-Z0-9]+)\b/i);
    if (direct) return direct[1].toUpperCase();
    // Or full pass URL ?t=...
    try {
      const u = new URL(txt);
      const tok = u.searchParams.get("t");
      if (tok) {
        let b64 = tok.replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4) b64 += "=";
        const parsed = JSON.parse(atob(b64));
        if (parsed && parsed.id) return String(parsed.id).toUpperCase();
      }
    } catch {}
    return txt.toUpperCase();
  }

  function showScanResult(rawText) {
    const passId = extractPassId(rawText);
    const guest = allGuests().find((g) => g.id.toUpperCase() === passId);
    const box = $("scanResultBox");
    box.className = "scan-result-box visible";

    if (!guest) {
      box.classList.add("status-err");
      box.innerHTML = `
        <div class="scan-status-pill">Unrecognized Pass</div>
        <h4 style="margin:6px 0 4px; font-size:1.05rem;">Code "${escapeHtml(passId)}" Not Found</h4>
        <p style="font-size:0.84rem; color:var(--muted); margin:0;">Please search the guest by name manually or add them as a Walk-In.</p>
      `;
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
      $("resumeScanBtn").style.display = "block";
      return;
    }

    const arrived = getArrived(guest.id);
    const st = checkinState[guest.id];
    const alreadyFull = arrived >= guest.seats;
    const isPartial = arrived > 0 && arrived < guest.seats;

    if (alreadyFull) {
      box.classList.add("status-warn");
      box.innerHTML = `
        <div class="scan-status-pill">Already Checked In</div>
        <h4 style="margin:6px 0 4px; font-family:'Playfair Display',serif; font-size:1.35rem;">${escapeHtml(guest.name)}</h4>
        ${guest.accompanying ? `<p style="margin:0 0 6px; font-size:0.86rem; color:var(--muted);">With: ${escapeHtml(guest.accompanying)}</p>` : ""}
        <p style="margin:6px 0 0; font-size:0.86rem; font-weight:600; color:var(--amber);">
          ${arrived} / ${guest.seats} arrived${st && st.updatedAt ? ` at ${formatTime(st.updatedAt)}` : ""}
        </p>
      `;
      if (navigator.vibrate) navigator.vibrate([80, 50, 80]);
    } else {
      box.classList.add("status-ok");
      box.innerHTML = `
        <div class="scan-status-pill">${isPartial ? `Partial (${arrived}/${guest.seats})` : "Valid Pass ✓"}</div>
        <h4 style="margin:6px 0 4px; font-family:'Playfair Display',serif; font-size:1.4rem;">${escapeHtml(guest.name)}</h4>
        ${guest.accompanying ? `<p style="margin:0 0 6px; font-size:0.88rem; color:var(--muted);">With: <strong>${escapeHtml(guest.accompanying)}</strong></p>` : ""}
        <p style="margin:4px 0 10px; font-size:0.88rem; font-weight:700; color:var(--charcoal);">
          Admits ${guest.seats} ${guest.seats === 1 ? "Guest" : "Guests"} &bull; ${escapeHtml(guest.attendance)}
        </p>
        ${guest.dietary ? `<div style="margin-bottom:12px;"><span class="diet-pill">🍽 ${escapeHtml(guest.dietary)}</span></div>` : ""}
        <div style="display:grid; gap:8px;">
          <button type="button" class="btn-full gold" id="scanConfirmAllBtn">
            Confirm Check-In (${guest.seats}/${guest.seats}) ✓
          </button>
          ${guest.seats > 1 ? `
            <button type="button" class="btn-full outline" id="scanConfirmOneBtn">
              Check In +1 Guest (${arrived + 1}/${guest.seats})
            </button>
          ` : ""}
        </div>
      `;
      if (navigator.vibrate) navigator.vibrate(70);

      $("scanConfirmAllBtn").addEventListener("click", () => {
        setGuestArrived(guest, guest.seats);
        showScanResult(guest.id);
      });
      if ($("scanConfirmOneBtn")) {
        $("scanConfirmOneBtn").addEventListener("click", () => {
          setGuestArrived(guest, arrived + 1);
          showScanResult(guest.id);
        });
      }
    }
    $("resumeScanBtn").style.display = "block";
  }

  async function startScanner() {
    const box = $("scanResultBox");
    box.className = "scan-result-box";
    box.innerHTML = "";
    $("resumeScanBtn").style.display = "none";

    if (typeof Html5Qrcode === "undefined") {
      box.className = "scan-result-box visible status-err";
      box.innerHTML = `<p style="margin:0;">QR Scanner library is still loading. Please try again in a second.</p>`;
      return;
    }

    try {
      if (!qrScanner) {
        qrScanner = new Html5Qrcode("qrReader");
      }
      if (scannerRunning) {
        await qrScanner.stop();
        scannerRunning = false;
      }
      await qrScanner.start(
        { facingMode: "environment" },
        { fps: 12, qrbox: { width: 230, height: 230 } },
        async (decodedText) => {
          if (qrScanner && scannerRunning) {
            try { await qrScanner.stop(); } catch {}
            scannerRunning = false;
          }
          showScanResult(decodedText);
        },
        () => {}
      );
      scannerRunning = true;
    } catch (err) {
      box.className = "scan-result-box visible status-err";
      box.innerHTML = `<p style="margin:0; font-size:0.86rem;">Camera permission required to scan QR codes. Please allow camera access or search by name.</p>`;
    }
  }

  async function stopScanner() {
    if (qrScanner && scannerRunning) {
      try { await qrScanner.stop(); } catch {}
      scannerRunning = false;
    }
  }

  $("openScannerBtn").addEventListener("click", () => {
    $("scannerModal").classList.add("open");
    startScanner();
  });
  $("closeScannerBtn").addEventListener("click", async () => {
    await stopScanner();
    $("scannerModal").classList.remove("open");
  });
  $("resumeScanBtn").addEventListener("click", startScanner);

  // ===== WALK-IN MODAL =====
  $("openWalkInBtn").addEventListener("click", () => {
    $("walkInForm").reset();
    $("walkInModal").classList.add("open");
    setTimeout(() => $("wiName").focus(), 100);
  });
  $("closeWalkInBtn").addEventListener("click", () => $("walkInModal").classList.remove("open"));
  $("walkInForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("wiName").value.trim();
    const seats = parseInt($("wiSeats").value, 10) || 1;
    if (!name) return;
    addWalkInGuest(name, seats, $("wiAcc").value, $("wiAtt").value, $("wiDietary").value);
    $("walkInModal").classList.remove("open");
  });

  // ===== SETTINGS & CSV EXPORT =====
  function openSettings() {
    $("usherLabelInput").value = getDeviceLabel();
    $("syncUrlInput").value = getSyncUrl();
    updateSyncBadge();
    $("settingsModal").classList.add("open");
  }
  $("settingsBtn").addEventListener("click", openSettings);
  $("syncStatusBtn").addEventListener("click", openSettings);
  $("closeSettingsBtn").addEventListener("click", () => $("settingsModal").classList.remove("open"));

  $("saveSettingsBtn").addEventListener("click", async () => {
    const lbl = $("usherLabelInput").value.trim();
    const url = $("syncUrlInput").value.trim();
    if (lbl) localStorage.setItem(STORAGE_DEVICE, lbl);
    if (url) localStorage.setItem(STORAGE_SYNC_URL, url);
    else localStorage.removeItem(STORAGE_SYNC_URL);
    $("settingsModal").classList.remove("open");
    showToast("Settings saved — syncing...");
    await pullRemoteState();
  });

  $("exportCsvBtn").addEventListener("click", () => {
    const guests = allGuests();
    const headers = ["PassID", "GuestName", "Accompanying", "TotalSeats", "ArrivedCount", "Attendance", "Dietary", "WalkIn", "LastCheckedIn"];
    const rows = guests.map((g) => {
      const a = getArrived(g.id);
      const st = checkinState[g.id];
      const t = st && st.updatedAt ? new Date(st.updatedAt).toISOString() : "";
      return [
        g.id, g.name, g.accompanying, g.seats, a, g.attendance, g.dietary, g.isWalkIn ? "Yes" : "No", t
      ].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
    });
    const csv = [headers.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `KS_Wedding_Attendance_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    showToast("Attendance CSV exported");
  });

  // Lock button
  $("lockBtn").addEventListener("click", () => {
    sessionStorage.removeItem(STORAGE_PIN_OK);
    clearInterval(syncTimer);
    enteredPin = "";
    updatePinDots();
    $("appShell").classList.remove("active");
    $("pinScreen").classList.remove("hidden");
  });

  // ===== APP LAUNCH =====
  function launchApp() {
    loadLocalState();
    $("pinScreen").classList.add("hidden");
    $("appShell").classList.add("active");
    render();
    updateSyncBadge();
    pullRemoteState();
    clearInterval(syncTimer);
    syncTimer = setInterval(pullRemoteState, 8000);
  }

  // Auto-unlock if PIN already verified in this browser session
  const savedPin = sessionStorage.getItem(STORAGE_PIN_OK);
  if (savedPin) {
    tryUnlock(savedPin);
  }
})();
