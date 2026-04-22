"""
SEVA AI — Full-Stack Crisis Intelligence Platform
app.py — Flask + SocketIO backend with AI triage & background simulator

Author: SEVA AI Team
Stack:  Flask, Flask-SocketIO, Hugging Face Transformers
"""

import os
import uuid
import time
import random
import threading
from datetime import datetime

from flask import Flask, request, jsonify, render_template, send_from_directory
from flask_socketio import SocketIO, emit
from flask_cors import CORS

# ── AI: Hugging Face Zero-Shot Classification ──────────────────────────────
# We lazy-load the model so the server starts quickly.
# On first triage call, the model downloads (~1.6 GB) and caches locally.
_classifier = None
_classifier_lock = threading.Lock()

AI_LABELS = ["Critical", "High", "Medium", "Low"]

# Hypothesis template fed to the BART MNLI model
HYPOTHESIS_TEMPLATE = "This emergency situation is {} priority."


def get_classifier():
    """Lazy-load the zero-shot classification pipeline (thread-safe)."""
    global _classifier
    if _classifier is None:
        with _classifier_lock:
            if _classifier is None:
                print("[AI] Loading facebook/bart-large-mnli …")
                try:
                    from transformers import pipeline
                    _classifier = pipeline(
                        "zero-shot-classification",
                        model="facebook/bart-large-mnli",
                        device=-1,          # CPU; change to 0 for GPU
                    )
                    print("[AI] Model loaded successfully.")
                except Exception as e:
                    print(f"[AI] Model load failed: {e}. Falling back to keyword rules.")
                    _classifier = "fallback"
    return _classifier


# ── AI: Keyword-based fallback (fast, no model required) ──────────────────
CRITICAL_KW = [
    "dying", "dead", "bleeding", "drowning", "fire", "explosion",
    "collapsed", "unconscious", "critical", "heart attack", "stroke",
    "trapped", "buried", "surrounded", "no pulse", "can't breathe",
]
HIGH_KW = [
    "stuck", "flood", "rising water", "injured", "medical", "emergency",
    "urgent", "help", "hospital", "broken", "accident", "shelter",
    "missing person", "no food", "no water",
]
MEDIUM_KW = [
    "elderly", "sick", "fever", "lost", "stranded", "road block",
    "power outage", "minor injury", "displaced", "family",
]


def keyword_triage(text: str) -> str:
    """Rule-based fallback when model is unavailable."""
    t = text.lower()
    for kw in CRITICAL_KW:
        if kw in t:
            return "Critical"
    for kw in HIGH_KW:
        if kw in t:
            return "High"
    for kw in MEDIUM_KW:
        if kw in t:
            return "Medium"
    return "Low"


def ai_triage(text: str) -> dict:
    """
    Classify emergency text into Critical / High / Medium / Low.
    Uses BART MNLI if available, falls back to keyword rules.

    Returns:
        {
            "priority":   "Critical" | "High" | "Medium" | "Low",
            "confidence": 0.0–1.0,
            "method":     "ai" | "rules",
            "scores":     { label: score, … }
        }
    """
    clf = get_classifier()

    if clf == "fallback" or clf is None:
        p = keyword_triage(text)
        return {
            "priority":   p,
            "confidence": 0.85,
            "method":     "rules",
            "scores":     {l: 0.0 for l in AI_LABELS},
        }

    try:
        result = clf(
            text,
            candidate_labels=AI_LABELS,
            hypothesis_template=HYPOTHESIS_TEMPLATE,
            multi_label=False,
        )
        top_label = result["labels"][0]
        scores    = dict(zip(result["labels"], result["scores"]))
        return {
            "priority":   top_label,
            "confidence": round(scores[top_label], 3),
            "method":     "ai",
            "scores":     {l: round(scores.get(l, 0.0), 3) for l in AI_LABELS},
        }
    except Exception as e:
        print(f"[AI] Inference error: {e}. Falling back to rules.")
        p = keyword_triage(text)
        return {
            "priority":   p,
            "confidence": 0.75,
            "method":     "rules",
            "scores":     {l: 0.0 for l in AI_LABELS},
        }


# ── Volunteer pool (mock) ──────────────────────────────────────────────────
VOLUNTEERS = [
    {"id": "v001", "name": "Rahul S.",   "lat": 12.9350, "lng": 77.6100, "skills": ["Medical", "Rescue"],    "status": "available"},
    {"id": "v002", "name": "Priya M.",   "lat": 12.9716, "lng": 77.5946, "skills": ["Food", "Shelter"],      "status": "available"},
    {"id": "v003", "name": "Arjun K.",   "lat": 12.9800, "lng": 77.6200, "skills": ["Rescue", "Transport"],  "status": "available"},
    {"id": "v004", "name": "Divya N.",   "lat": 12.9550, "lng": 77.6350, "skills": ["Medical", "Food"],      "status": "available"},
    {"id": "v005", "name": "Sunitha K.", "lat": 12.9200, "lng": 77.5800, "skills": ["Medical", "Shelter"],   "status": "available"},
    {"id": "v006", "name": "Vijay M.",   "lat": 12.9900, "lng": 77.5600, "skills": ["Transport", "Rescue"],  "status": "available"},
]

# ── Simulator message templates ────────────────────────────────────────────
SIM_NAMES    = ["Meera T.", "Kiran D.", "Anita R.", "Ravi P.", "Lakshmi B.", "Suresh J.", "Nisha K.", "Mohan R."]
SIM_AREAS    = ["Koramangala", "Indiranagar", "HSR Layout", "Whitefield", "Hebbal", "Jayanagar", "Rajajinagar", "Bellandur"]
SIM_MESSAGES = [
    "Stuck on rooftop, water level rising fast. 4 people including 2 children.",
    "Elderly parent collapsed, no ambulance available. Need medical help urgently.",
    "House completely flooded, family of 5 stranded. No food since yesterday.",
    "Building wall cracked after rain. Unsafe to stay inside. Need shelter.",
    "Child with high fever, roads blocked, can't reach hospital.",
    "No drinking water for 3 families for 2 days. Please send supplies.",
    "Person trapped under debris near main road. Unconscious.",
    "Lost contact with family members in flooded area. Need search team.",
    "Minor road accident, someone is bleeding. Need first aid.",
    "Fire in adjacent building, residents evacuating. Need coordination.",
]

# ── In-memory store ────────────────────────────────────────────────────────
# In production: replace with a proper database (PostgreSQL, Redis, etc.)
incidents: list[dict] = []
assigned_tasks: dict  = {}   # volunteer_id → incident_id


# ── Flask + SocketIO app ───────────────────────────────────────────────────
app     = Flask(__name__, template_folder="templates", static_folder="static")
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "seva-ai-secret-2024")
CORS(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading")


# ── Helper ─────────────────────────────────────────────────────────────────
def make_incident(
    name: str,
    message: str,
    lat: float,
    lng: float,
    source: str = "web",
    voice_transcript: str = "",
) -> dict:
    """Build an incident dict, run AI triage, and assign a volunteer."""
    triage = ai_triage(message)

    # Nearest available volunteer (naïve: first available in list)
    assigned_vol = None
    for v in VOLUNTEERS:
        if v["status"] == "available":
            assigned_vol = v
            break

    incident = {
        "id":              str(uuid.uuid4())[:8].upper(),
        "name":            name,
        "message":         message,
        "voice_transcript": voice_transcript or message,
        "lat":             lat,
        "lng":             lng,
        "source":          source,          # web | whatsapp | simulated
        "priority":        triage["priority"],
        "confidence":      triage["confidence"],
        "ai_method":       triage["method"],
        "ai_scores":       triage["scores"],
        "status":          "open",          # open | assigned | resolved
        "assigned_to":     assigned_vol["id"] if assigned_vol else None,
        "volunteer_name":  assigned_vol["name"] if assigned_vol else "Unassigned",
        "timestamp":       datetime.utcnow().isoformat() + "Z",
        "area":            "",
    }

    # Update volunteer status
    if assigned_vol:
        assigned_vol["status"] = "on-task"
        assigned_tasks[assigned_vol["id"]] = incident["id"]

    return incident


# ═══════════════════════════════════════════
#  ROUTES
# ═══════════════════════════════════════════

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/static/<path:path>")
def static_files(path):
    return send_from_directory("static", path)


# ── Guest submission endpoint ──────────────────────────────────────────────
@app.route("/submit-guest", methods=["POST"])
def submit_guest():
    """
    Accepts JSON:  { name, message, lat, lng, voice_transcript? }
    Returns JSON:  { success, incident_id, priority, volunteer_name }
    """
    data = request.get_json(silent=True) or {}

    name    = str(data.get("name",    "Anonymous")).strip() or "Anonymous"
    message = str(data.get("message", "")).strip()
    if not message:
        return jsonify({"success": False, "error": "message is required"}), 400

    lat = float(data.get("lat", 12.9716 + random.uniform(-0.05, 0.05)))
    lng = float(data.get("lng", 77.5946 + random.uniform(-0.05, 0.05)))
    vt  = str(data.get("voice_transcript", "")).strip()

    incident = make_incident(name, message, lat, lng, source="web", voice_transcript=vt)
    incidents.append(incident)

    # Broadcast to all connected dashboards
    socketio.emit("new_incident", incident)
    print(f"[GUEST] {incident['id']} — {incident['priority']} — {name}: {message[:60]}")

    return jsonify({
        "success":       True,
        "incident_id":   incident["id"],
        "priority":      incident["priority"],
        "volunteer_name": incident["volunteer_name"],
    })


# ── WhatsApp webhook (Twilio / Meta Cloud API format) ─────────────────────
@app.route("/whatsapp", methods=["POST"])
def whatsapp_webhook():
    """
    Accepts Twilio-style form-encoded POST:
      Body = message text
      From = sender phone number
      Latitude / Longitude (optional, from location share)
    """
    body = request.form.get("Body", "").strip()
    sender = request.form.get("From", "WhatsApp User")
    lat = float(request.form.get("Latitude",  12.9716 + random.uniform(-0.05, 0.05)))
    lng = float(request.form.get("Longitude", 77.5946 + random.uniform(-0.05, 0.05)))

    if not body:
        return "<Response></Response>", 200   # Empty Twilio TwiML ack

    incident = make_incident(sender, body, lat, lng, source="whatsapp")
    incidents.append(incident)
    socketio.emit("new_incident", incident)
    print(f"[WHATSAPP] {incident['id']} — {incident['priority']} — {sender}: {body[:60]}")

    # Respond to sender (TwiML)
    reply = (
        f"<?xml version='1.0' encoding='UTF-8'?>"
        f"<Response><Message>SEVA AI: Your request [{incident['id']}] received. "
        f"Priority: {incident['priority']}. Help is on the way.</Message></Response>"
    )
    return reply, 200, {"Content-Type": "text/xml"}


# ── Resolve incident ───────────────────────────────────────────────────────
@app.route("/resolve/<incident_id>", methods=["POST"])
def resolve_incident(incident_id: str):
    for inc in incidents:
        if inc["id"] == incident_id:
            inc["status"] = "resolved"
            # Free up volunteer
            for v in VOLUNTEERS:
                if v["id"] == inc.get("assigned_to"):
                    v["status"] = "available"
                    assigned_tasks.pop(v["id"], None)
            socketio.emit("incident_resolved", {"id": incident_id})
            return jsonify({"success": True})
    return jsonify({"success": False, "error": "not found"}), 404


# ── Data endpoints ─────────────────────────────────────────────────────────
@app.route("/incidents")
def get_incidents():
    return jsonify(incidents)


@app.route("/volunteers")
def get_volunteers():
    return jsonify(VOLUNTEERS)


@app.route("/stats")
def get_stats():
    total    = len(incidents)
    critical = sum(1 for i in incidents if i["priority"] == "Critical")
    high     = sum(1 for i in incidents if i["priority"] == "High")
    medium   = sum(1 for i in incidents if i["priority"] == "Medium")
    low      = sum(1 for i in incidents if i["priority"] == "Low")
    resolved = sum(1 for i in incidents if i["status"] == "resolved")
    active_v = sum(1 for v in VOLUNTEERS if v["status"] == "on-task")

    return jsonify({
        "total": total, "critical": critical, "high": high,
        "medium": medium, "low": low, "resolved": resolved,
        "active_volunteers": active_v,
    })


# ═══════════════════════════════════════════
#  SOCKETIO EVENTS
# ═══════════════════════════════════════════

@socketio.on("connect")
def on_connect():
    """Send full state to newly connected client."""
    emit("init_state", {
        "incidents":  incidents,
        "volunteers": VOLUNTEERS,
        "stats":      {
            "total":            len(incidents),
            "critical":         sum(1 for i in incidents if i["priority"] == "Critical"),
            "active_volunteers": sum(1 for v in VOLUNTEERS if v["status"] == "on-task"),
        },
    })
    print(f"[WS] Client connected. Sent {len(incidents)} incidents.")


@socketio.on("assign_volunteer")
def on_assign(data):
    """
    Client emits: { incident_id, volunteer_id }
    Server updates state and re-broadcasts.
    """
    inc_id = data.get("incident_id")
    vol_id = data.get("volunteer_id")

    inc = next((i for i in incidents if i["id"] == inc_id), None)
    vol = next((v for v in VOLUNTEERS if v["id"] == vol_id), None)
    if not inc or not vol:
        return

    # Free previous volunteer if any
    prev_vol_id = inc.get("assigned_to")
    if prev_vol_id:
        for v in VOLUNTEERS:
            if v["id"] == prev_vol_id:
                v["status"] = "available"
                assigned_tasks.pop(v["id"], None)

    inc["assigned_to"]    = vol_id
    inc["volunteer_name"] = vol["name"]
    inc["status"]         = "assigned"
    vol["status"]         = "on-task"
    assigned_tasks[vol_id] = inc_id

    emit("incident_updated", inc, broadcast=True)
    print(f"[WS] Assigned {inc_id} → {vol['name']}")


# ═══════════════════════════════════════════
#  BACKGROUND SIMULATOR THREAD
# ═══════════════════════════════════════════

def simulator_thread():
    """
    Generates a realistic simulated incident every 45 seconds.
    Keeps the dashboard alive during demos without manual clicks.
    """
    time.sleep(15)   # Initial delay to let the server fully start
    print("[SIM] Background simulator started (every 45 s).")

    while True:
        time.sleep(45)
        try:
            name    = random.choice(SIM_NAMES)
            message = random.choice(SIM_MESSAGES)
            area    = random.choice(SIM_AREAS)
            lat     = 12.9716 + random.uniform(-0.08, 0.08)
            lng     = 77.5946 + random.uniform(-0.08, 0.08)

            incident = make_incident(
                name    = name,
                message = message,
                lat     = lat,
                lng     = lng,
                source  = "simulated",
            )
            incident["area"] = area
            incidents.append(incident)

            socketio.emit("new_incident", incident)
            print(f"[SIM] Auto-generated: {incident['id']} — {incident['priority']} — {name}")
        except Exception as e:
            print(f"[SIM] Error: {e}")


# ═══════════════════════════════════════════
#  ENTRY POINT
# ═══════════════════════════════════════════

if __name__ == "__main__":
    # Start background simulator in a daemon thread
    sim = threading.Thread(target=simulator_thread, daemon=True)
    sim.start()

    print("=" * 55)
    print("  SEVA AI — Crisis Intelligence Platform")
    print("  http://localhost:5000")
    print("=" * 55)

    # Optionally pre-warm AI model (comment out to skip slow startup)
    # print("[AI] Pre-warming model…")
    # ai_triage("test")

    socketio.run(app, host="0.0.0.0", port=5000, debug=True, use_reloader=False)
