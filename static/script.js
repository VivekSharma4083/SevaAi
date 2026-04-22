/**
 * SEVA AI — script.js
 * Frontend logic for all three views: Guest, NGO Dashboard, Volunteer
 *
 * Responsibilities:
 *  - SocketIO: real-time incident streaming
 *  - View routing (Guest / NGO / Volunteer)
 *  - Leaflet.js: NGO heatmap + Volunteer route map
 *  - Web Speech API: voice-to-text reporting
 *  - Guest form submission with geolocation
 *  - Incident modal with volunteer assignment
 */

/* ══════════════════════════════════════════════════════════════
   STATE
   ══════════════════════════════════════════════════════════════ */
const state = {
  incidents:  [],        // All incidents from server
  volunteers: [],        // All volunteers from server
  filter:     "all",     // Active sidebar filter
  modalIncId: null,      // Currently open modal's incident ID
  volView:    null,      // Volunteer ID being viewed in View C
};

/* ══════════════════════════════════════════════════════════════
   SOCKETIO CONNECTION
   ══════════════════════════════════════════════════════════════ */
const socket = io({ transports: ["websocket", "polling"] });

socket.on("connect", () => {
  console.log("[WS] Connected:", socket.id);
});

socket.on("disconnect", () => {
  console.warn("[WS] Disconnected — attempting reconnect…");
});

/** Full state on page load */
socket.on("init_state", (data) => {
  state.incidents  = data.incidents  || [];
  state.volunteers = data.volunteers || [];
  populateVolunteerSelects();
  renderAll();
  console.log(`[WS] Init: ${state.incidents.length} incidents, ${state.volunteers.length} volunteers`);
});

/** New incident from any source */
socket.on("new_incident", (incident) => {
  state.incidents.unshift(incident);   // newest first
  renderAll();
  addMapMarker(incident);
  showToast(
    `🚨 [${incident.priority}] ${incident.name}: ${incident.message.slice(0, 50)}…`,
    incident.priority === "Critical" ? "critical-toast" : ""
  );
  updateNavCount();
  console.log(`[WS] New incident: ${incident.id} — ${incident.priority}`);
});

/** Incident updated (volunteer assigned, etc.) */
socket.on("incident_updated", (updated) => {
  const idx = state.incidents.findIndex(i => i.id === updated.id);
  if (idx !== -1) state.incidents[idx] = updated;
  renderAll();
  if (state.volView) refreshVolunteerView();
});

/** Incident resolved */
socket.on("incident_resolved", ({ id }) => {
  const inc = state.incidents.find(i => i.id === id);
  if (inc) {
    inc.status = "resolved";
    removeMapMarker(id);
  }
  renderAll();
  if (state.modalIncId === id) closeModal();
  showToast(`✅ Incident ${id} resolved`, "success-toast");
});

/* ══════════════════════════════════════════════════════════════
   VIEW ROUTING
   ══════════════════════════════════════════════════════════════ */
const VIEWS = ["guest", "ngo", "volunteer"];

document.querySelectorAll(".nav-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    const v = btn.dataset.view;
    document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    VIEWS.forEach(name => {
      const el = document.getElementById(`view-${name}`);
      el.classList.toggle("active", name === v);
    });
    // Invalidate Leaflet maps on first show (they need a resize trigger)
    if (v === "ngo" && ngoMap)       setTimeout(() => ngoMap.invalidateSize(), 50);
    if (v === "volunteer" && volMap) setTimeout(() => volMap.invalidateSize(), 50);
  });
});

/* ══════════════════════════════════════════════════════════════
   RENDER ALL — master update function
   ══════════════════════════════════════════════════════════════ */
function renderAll() {
  renderStats();
  renderIncidentList();
  syncAllMapMarkers();
  updateNavCount();
  if (state.volView) refreshVolunteerView();
}

/* ══════════════════════════════════════════════════════════════
   STATS
   ══════════════════════════════════════════════════════════════ */
function renderStats() {
  const incs = state.incidents;
  set("stat-total",      incs.length);
  set("stat-critical",   incs.filter(i => i.priority === "Critical").length);
  set("stat-high",       incs.filter(i => i.priority === "High").length);
  set("stat-medium",     incs.filter(i => i.priority === "Medium").length);
  set("stat-resolved",   incs.filter(i => i.status === "resolved").length);
  set("stat-volunteers", state.volunteers.filter(v => v.status === "on-task").length);
}

function updateNavCount() {
  const open = state.incidents.filter(i => i.status !== "resolved").length;
  document.getElementById("nav-live-count").textContent = `${open} Active`;
}

/* ══════════════════════════════════════════════════════════════
   SIDEBAR INCIDENT LIST
   ══════════════════════════════════════════════════════════════ */
// Filter pills
document.querySelectorAll(".pill").forEach(pill => {
  pill.addEventListener("click", () => {
    document.querySelectorAll(".pill").forEach(p => p.classList.remove("active"));
    pill.classList.add("active");
    state.filter = pill.dataset.filter;
    renderIncidentList();
  });
});

function filteredIncidents() {
  const { filter, incidents } = state;
  if (filter === "all")      return incidents;
  if (filter === "open")     return incidents.filter(i => i.status !== "resolved");
  return incidents.filter(i => i.priority === filter);
}

function renderIncidentList() {
  const list = document.getElementById("incident-list");
  const incs = filteredIncidents();

  if (incs.length === 0) {
    list.innerHTML = '<div class="empty-feed">No incidents yet.<br>Awaiting reports…</div>';
    return;
  }

  list.innerHTML = incs.map(inc => {
    const ts  = new Date(inc.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const cls = `${inc.priority.toLowerCase()}-item${inc.status === "resolved" ? " resolved-item" : ""}`;
    return `
      <div class="inc-item ${cls}" onclick="openModal('${inc.id}')">
        <div class="inc-row">
          <span class="inc-name">${esc(inc.name)}</span>
          <span class="badge badge-${inc.priority}">${inc.priority}</span>
        </div>
        <div class="inc-msg">${esc(inc.message)}</div>
        <div class="inc-meta">
          <span class="inc-area">${inc.area || coordStr(inc.lat, inc.lng)}</span>
          <span class="inc-time">${ts}</span>
        </div>
      </div>
    `;
  }).join("");
}

/* ══════════════════════════════════════════════════════════════
   NGO MAP — Leaflet
   ══════════════════════════════════════════════════════════════ */
let ngoMap     = null;
let ngoMarkers = {};    // id → Leaflet marker

function initNgoMap() {
  if (ngoMap) return;
  ngoMap = L.map("ngo-map", { zoomControl: true, attributionControl: false }).setView([12.9716, 77.5946], 12);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: "© OpenStreetMap",
  }).addTo(ngoMap);

  // Darken the tile layer via CSS filter (defined in style.css)
  ngoMap.on("load", () => {});
  console.log("[MAP] NGO map initialized.");
}

function makeLeafletIcon(priority) {
  const cls = priority.toLowerCase();
  return L.divIcon({
    className: "",
    html: `<div class="pulse-marker-wrapper">
             <div class="pulse-marker-ring ${cls}"></div>
             <div class="pulse-marker-dot ${cls}"></div>
           </div>`,
    iconSize:   [22, 22],
    iconAnchor: [11, 11],
  });
}

function addMapMarker(incident) {
  if (!ngoMap) return;
  if (ngoMarkers[incident.id]) return;   // already exists
  if (incident.status === "resolved")   return;

  const marker = L.marker([incident.lat, incident.lng], {
    icon: makeLeafletIcon(incident.priority),
  }).addTo(ngoMap);

  marker.bindPopup(`
    <strong style="color:#f97316">${incident.name}</strong><br>
    <span style="font-size:11px;color:#94a3b8">${incident.message.slice(0,80)}…</span>
  `);

  marker.on("click", () => openModal(incident.id));
  ngoMarkers[incident.id] = marker;
}

function removeMapMarker(id) {
  if (ngoMarkers[id]) {
    ngoMap.removeLayer(ngoMarkers[id]);
    delete ngoMarkers[id];
  }
}

function syncAllMapMarkers() {
  if (!ngoMap) return;
  state.incidents.forEach(inc => {
    if (inc.status !== "resolved") addMapMarker(inc);
    else removeMapMarker(inc.id);
  });
}

// Initialize NGO map when its view becomes visible
new MutationObserver(() => {
  if (document.getElementById("view-ngo").classList.contains("active")) {
    initNgoMap();
    syncAllMapMarkers();
  }
}).observe(document.getElementById("view-ngo"), { attributes: true });

/* ══════════════════════════════════════════════════════════════
   INCIDENT MODAL (NGO view)
   ══════════════════════════════════════════════════════════════ */
function openModal(id) {
  const inc = state.incidents.find(i => i.id === id);
  if (!inc) return;
  state.modalIncId = id;

  const ts   = new Date(inc.timestamp).toLocaleString();
  const conf = inc.confidence ? `${Math.round(inc.confidence * 100)}%` : "—";
  const meth = inc.ai_method  ? ` via ${inc.ai_method}`                : "";

  set("modal-priority",   inc.priority);
  set("modal-id",         `#${inc.id}`);
  set("modal-name",       inc.name);
  set("modal-ts",         ts);
  set("modal-message",    inc.message);
  set("modal-transcript", inc.voice_transcript || inc.message);
  set("modal-ai-bar",     `AI: Priority → ${inc.priority} · Confidence ${conf}${meth} · Source: ${inc.source}`);

  // Style priority badge
  const badge = document.getElementById("modal-priority");
  badge.className = `modal-priority-badge badge badge-${inc.priority}`;

  // Volunteer select
  const sel = document.getElementById("modal-vol-select");
  sel.innerHTML = `<option value="">— Select volunteer —</option>` +
    state.volunteers.map(v =>
      `<option value="${v.id}" ${v.id === inc.assigned_to ? "selected" : ""}>${v.name} (${v.status}) — ${v.skills.join(", ")}</option>`
    ).join("");

  // Assign button
  document.getElementById("modal-assign-btn").onclick = () => {
    const volId = sel.value;
    if (!volId) return alert("Please select a volunteer.");
    socket.emit("assign_volunteer", { incident_id: id, volunteer_id: volId });
    showToast(`Volunteer assigned to incident ${id}`, "success-toast");
    closeModal();
  };

  // Resolve button
  document.getElementById("modal-resolve-btn").onclick = async () => {
    await fetch(`/resolve/${id}`, { method: "POST" });
    closeModal();
  };

  document.getElementById("incident-modal").classList.add("show");
}

function closeModal() {
  document.getElementById("incident-modal").classList.remove("show");
  state.modalIncId = null;
}

/* ══════════════════════════════════════════════════════════════
   VOLUNTEER VIEW (View C)
   ══════════════════════════════════════════════════════════════ */
let volMap      = null;
let volMarkers  = [];

function initVolMap() {
  if (volMap) return;
  volMap = L.map("vol-map", { zoomControl: true, attributionControl: false }).setView([12.9716, 77.5946], 13);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(volMap);
  console.log("[MAP] Volunteer map initialized.");
}

// Watch volunteer selector
document.getElementById("vol-select").addEventListener("change", (e) => {
  state.volView = e.target.value || null;
  refreshVolunteerView();
});

function populateVolunteerSelects() {
  const opts = state.volunteers.map(v =>
    `<option value="${v.id}">${v.name} (${v.id})</option>`
  ).join("");

  const volSel = document.getElementById("vol-select");
  const curr   = volSel.value;
  volSel.innerHTML = `<option value="">— Select your volunteer ID —</option>` + opts;
  if (curr) volSel.value = curr;

  // Also populate modal select
  const modSel = document.getElementById("modal-vol-select");
  modSel.innerHTML = `<option value="">— Select volunteer —</option>` +
    state.volunteers.map(v =>
      `<option value="${v.id}">${v.name} (${v.status}) — ${v.skills.join(", ")}</option>`
    ).join("");
}

function refreshVolunteerView() {
  if (!state.volView) return;
  initVolMap();

  const vol = state.volunteers.find(v => v.id === state.volView);
  if (!vol) return;

  // Find assigned incident
  const inc = state.incidents.find(i =>
    i.assigned_to === state.volView && i.status !== "resolved"
  );

  // Clear previous markers
  volMarkers.forEach(m => volMap.removeLayer(m));
  volMarkers = [];

  if (!inc) {
    show("vol-no-task");
    hide("vol-task-card");
    volMap.setView([vol.lat, vol.lng], 13);
    return;
  }

  // Show task card
  hide("vol-no-task");
  show("vol-task-card");

  set("task-name",       inc.name);
  set("task-msg",        inc.message);
  set("task-transcript", inc.voice_transcript || inc.message);
  set("task-loc",        `${inc.area || ""} (${inc.lat.toFixed(4)}, ${inc.lng.toFixed(4)})`);
  set("task-id",         inc.id);
  set("task-ai",         `${inc.priority} · ${Math.round((inc.confidence || 0) * 100)}% confidence`);

  const bar = document.getElementById("task-priority-bar");
  bar.textContent = inc.priority.toUpperCase();
  bar.className   = `task-priority-bar ${inc.priority}`;

  // Distance
  const dist = haversine(vol.lat, vol.lng, inc.lat, inc.lng);
  set("task-dist", `${dist.toFixed(1)} km away`);

  // Map: volunteer marker (blue)
  const volIcon = L.divIcon({
    className: "",
    html: `<div style="width:14px;height:14px;border-radius:50%;background:#3b82f6;border:2px solid #fff;"></div>`,
    iconSize: [14, 14], iconAnchor: [7, 7],
  });
  const volMarker = L.marker([vol.lat, vol.lng], { icon: volIcon })
    .addTo(volMap).bindPopup(`<strong>${vol.name}</strong><br>Your location`);
  volMarkers.push(volMarker);

  // Map: incident marker (red pulsing)
  const incMarker = L.marker([inc.lat, inc.lng], { icon: makeLeafletIcon(inc.priority) })
    .addTo(volMap).bindPopup(`<strong>${inc.name}</strong><br>${inc.message.slice(0, 60)}`);
  volMarkers.push(incMarker);

  // Route line
  const routeLine = L.polyline(
    [[vol.lat, vol.lng], [inc.lat, inc.lng]],
    { color: "#f97316", weight: 2.5, dashArray: "6, 6", opacity: 0.8 }
  ).addTo(volMap);
  volMarkers.push(routeLine);

  // Fit map to both points
  volMap.fitBounds([[vol.lat, vol.lng], [inc.lat, inc.lng]], { padding: [50, 50] });

  // Resolve button
  document.getElementById("vol-resolve-btn").onclick = async () => {
    await fetch(`/resolve/${inc.id}`, { method: "POST" });
    showToast(`✅ Incident ${inc.id} marked resolved`, "success-toast");
  };
}

// Initialize vol map when view becomes visible
new MutationObserver(() => {
  if (document.getElementById("view-volunteer").classList.contains("active")) {
    initVolMap();
    if (state.volView) refreshVolunteerView();
  }
}).observe(document.getElementById("view-volunteer"), { attributes: true });

/* ══════════════════════════════════════════════════════════════
   GUEST FORM
   ══════════════════════════════════════════════════════════════ */
// Geolocation
document.getElementById("get-location-btn").addEventListener("click", () => {
  if (!navigator.geolocation) {
    alert("Geolocation is not supported by your browser.");
    return;
  }
  set("location-display", "Detecting…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude: lat, longitude: lng } = pos.coords;
      document.getElementById("guest-lat").value = lat;
      document.getElementById("guest-lng").value = lng;
      set("location-display", `${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    },
    () => {
      set("location-display", "Could not detect — using approximate location");
    }
  );
});

// Form submit
document.getElementById("guest-form").addEventListener("submit", async (e) => {
  e.preventDefault();

  const name    = document.getElementById("guest-name").value.trim() || "Anonymous";
  const area    = document.getElementById("guest-area").value.trim();
  const message = document.getElementById("guest-msg").value.trim();
  const vt      = document.getElementById("voice-transcript").textContent.trim();
  const lat     = parseFloat(document.getElementById("guest-lat").value) || (12.9716 + (Math.random() - 0.5) * 0.08);
  const lng     = parseFloat(document.getElementById("guest-lng").value) || (77.5946 + (Math.random() - 0.5) * 0.08);

  if (!message) { alert("Please describe your emergency."); return; }

  const btn = document.getElementById("guest-submit");
  btn.disabled = true;
  btn.querySelector("span").textContent = "Sending…";

  try {
    const res = await fetch("/submit-guest", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ name, message, lat, lng, voice_transcript: vt || message }),
    });
    const data = await res.json();

    if (data.success) {
      set("confirm-id-val",       data.incident_id);
      set("confirm-priority-val", data.priority);
      set("confirm-vol-val",      data.volunteer_name || "Being assigned…");

      document.getElementById("guest-form").style.display   = "none";
      const confirmEl = document.getElementById("guest-confirm");
      confirmEl.style.display = "flex";
      confirmEl.classList.add("show");
    } else {
      alert("Error: " + (data.error || "Unknown error"));
    }
  } catch (err) {
    alert("Network error. Please try again.");
    console.error(err);
  } finally {
    btn.disabled = false;
    btn.querySelector("span").textContent = "🚨 Send Emergency Report";
  }
});

function resetGuestForm() {
  document.getElementById("guest-form").reset();
  document.getElementById("guest-form").style.display = "";
  const confirmEl = document.getElementById("guest-confirm");
  confirmEl.style.display = "none";
  confirmEl.classList.remove("show");
  document.getElementById("voice-transcript").textContent = "";
  document.getElementById("location-display").textContent = "Not detected yet";
  document.getElementById("guest-lat").value = "";
  document.getElementById("guest-lng").value = "";
}

/* ══════════════════════════════════════════════════════════════
   WEB SPEECH API — Voice-to-Text
   ══════════════════════════════════════════════════════════════ */
let recognition    = null;
let isRecording    = false;
const voiceBtn     = document.getElementById("voice-btn");
const voiceStatus  = document.getElementById("voice-status");
const voiceTransEl = document.getElementById("voice-transcript");

function initSpeechRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    voiceStatus.textContent = "Voice input not supported in this browser (try Chrome).";
    voiceBtn.disabled = true;
    return null;
  }

  const rec = new SpeechRecognition();
  rec.continuous      = true;
  rec.interimResults  = true;
  rec.lang            = "en-IN";   // Prefer Indian English

  rec.onstart = () => {
    isRecording = true;
    voiceBtn.classList.add("recording");
    voiceBtn.querySelector(".voice-label").textContent = "● Recording…";
    voiceStatus.textContent = "Listening — speak clearly about your emergency.";
  };

  rec.onresult = (event) => {
    let interim = "", final = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) final += t;
      else interim += t;
    }
    const transcript = (final || interim).trim();
    voiceTransEl.textContent = transcript;

    // Auto-fill message textarea if it's empty
    const msgTA = document.getElementById("guest-msg");
    if (final && (!msgTA.value || msgTA.value === voiceTransEl._prev)) {
      msgTA.value = final.trim();
      voiceTransEl._prev = final.trim();
    }
  };

  rec.onerror = (event) => {
    console.warn("[Speech] Error:", event.error);
    voiceStatus.textContent = `Voice error: ${event.error}. Try again.`;
    stopRecording();
  };

  rec.onend = () => {
    if (isRecording) rec.start();   // Keep going while button held
  };

  return rec;
}

function startRecording() {
  if (!recognition) recognition = initSpeechRecognition();
  if (!recognition) return;
  try {
    recognition.start();
  } catch (e) { /* already started */ }
}

function stopRecording() {
  isRecording = false;
  voiceBtn.classList.remove("recording");
  voiceBtn.querySelector(".voice-label").textContent = "Hold to Speak";
  voiceStatus.textContent = "Voice captured. Edit in the text box above if needed.";
  try { recognition && recognition.stop(); } catch (e) { /* ok */ }
}

// Hold-to-speak (desktop mouse + touch)
voiceBtn.addEventListener("mousedown",  startRecording);
voiceBtn.addEventListener("mouseup",    stopRecording);
voiceBtn.addEventListener("mouseleave", stopRecording);
voiceBtn.addEventListener("touchstart", (e) => { e.preventDefault(); startRecording(); });
voiceBtn.addEventListener("touchend",   stopRecording);

// Initialize on page load
recognition = initSpeechRecognition();

/* ══════════════════════════════════════════════════════════════
   TOAST NOTIFICATIONS
   ══════════════════════════════════════════════════════════════ */
// Create container
const toastContainer = document.createElement("div");
toastContainer.className = "toast-container";
document.body.appendChild(toastContainer);

function showToast(msg, extraClass = "", duration = 3500) {
  const t = document.createElement("div");
  t.className = `toast ${extraClass}`;
  t.textContent = msg;
  toastContainer.appendChild(t);
  setTimeout(() => {
    t.style.opacity = "0";
    t.style.transition = "opacity 0.3s";
    setTimeout(() => t.remove(), 350);
  }, duration);
}

/* ══════════════════════════════════════════════════════════════
   UTILITIES
   ══════════════════════════════════════════════════════════════ */
function set(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}
function show(id) { document.getElementById(id).classList.remove("hidden"); }
function hide(id) { document.getElementById(id).classList.add("hidden"); }
function esc(str) {
  return str.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}
function coordStr(lat, lng) {
  return `${(+lat).toFixed(3)}, ${(+lng).toFixed(3)}`;
}

/** Haversine distance in km */
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
            Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) *
            Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

/* ══════════════════════════════════════════════════════════════
   INIT
   ══════════════════════════════════════════════════════════════ */
console.log("[SEVA AI] Frontend initialized. Connecting to server…");
