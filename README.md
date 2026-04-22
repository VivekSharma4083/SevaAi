# SEVA AI — Full-Stack Crisis Intelligence Platform
### Flask · SocketIO · Hugging Face · Leaflet.js · Web Speech API

---

## Project Structure

```
seva-ai-full/
├── app.py                  ← Flask backend: AI triage, SocketIO, simulator, routes
├── requirements.txt        ← Python dependencies
├── templates/
│   └── index.html          ← Single-page app: all 3 views (Guest, NGO, Volunteer)
└── static/
    ├── style.css           ← Dark cyber-crisis theme + all animations
    └── script.js           ← Frontend: Leaflet, SocketIO, Speech API, forms
```

---

## Prerequisites

- Python 3.10+ (3.11 recommended)
- pip
- Internet connection (for map tiles + first-time model download)
- Chrome or Edge browser (for Web Speech API)

---

## Setup & Run

### 1. Create a virtual environment (recommended)

```bash
python3 -m venv venv
source venv/bin/activate          # macOS/Linux
venv\Scripts\activate             # Windows
```

### 2. Install dependencies

```bash
pip install -r requirements.txt
```

> ⚠️ First run: the Hugging Face model (`facebook/bart-large-mnli`, ~1.6 GB)
> downloads automatically on the first AI triage call and caches in `~/.cache/huggingface/`.
> Subsequent runs are instant.

### 3. Run the server

```bash
python app.py
```

Open your browser: **http://localhost:5000**

---

## The Three Views

### 🆘 View A — Guest Reporter
- Any citizen can report an emergency (no login)
- Type or **hold the microphone button to speak** (Web Speech API)
- Detects your GPS location automatically
- On submit: shows a confirmation card with Incident ID + assigned volunteer

### 🗺 View B — NGO Dashboard
- Full-screen **Leaflet.js map** with pulsing red markers for Critical incidents
- Live sidebar showing incoming requests in real-time via **SocketIO**
- Filter by priority (Critical / High / open)
- Click any marker → detail modal with voice transcript, AI analysis scores, and volunteer assignment
- Mark incidents as resolved

### 👤 View C — Volunteer
- Select your volunteer ID from the dropdown
- See your assigned task card with victim name, message, and location
- Leaflet map shows a **dashed route line** from your position to the incident
- "Mark as Resolved" button updates the system in real-time

---

## AI Triage Logic

The priority engine in `app.py` uses **two layers**:

### Layer 1 — Hugging Face Zero-Shot Classification
- Model: `facebook/bart-large-mnli`
- Labels: `Critical`, `High`, `Medium`, `Low`
- Hypothesis: `"This emergency situation is {} priority."`
- Returns confidence scores for each label

### Layer 2 — Keyword fallback (instant, no model needed)
Activates automatically if the model hasn't loaded yet:

| Priority | Keywords |
|----------|----------|
| Critical | dying, bleeding, trapped, collapsed, unconscious, fire, explosion… |
| High     | stuck, flood, injured, medical, urgent, hospital, accident… |
| Medium   | elderly, fever, stranded, road block, power outage… |
| Low      | everything else |

**For judges:** Say *"We use zero-shot NLP classification with a BART MNLI model.
In production we'd fine-tune a BERT model on labelled disaster response data."*

---

## Endpoints

| Method | Route | Description |
|--------|-------|-------------|
| GET  | `/`              | Main SPA |
| POST | `/submit-guest`  | Guest form submission (JSON) |
| POST | `/whatsapp`      | Twilio WhatsApp webhook (form-encoded) |
| POST | `/resolve/<id>`  | Mark incident as resolved |
| GET  | `/incidents`     | All incidents (JSON) |
| GET  | `/volunteers`    | All volunteers (JSON) |
| GET  | `/stats`         | Summary stats (JSON) |

---

## SocketIO Events

### Server → Client

| Event | Payload | Description |
|-------|---------|-------------|
| `init_state`       | `{incidents, volunteers, stats}` | Full state on connect |
| `new_incident`     | incident object | New report received |
| `incident_updated` | incident object | Volunteer assigned |
| `incident_resolved`| `{id}`          | Incident resolved |

### Client → Server

| Event | Payload | Description |
|-------|---------|-------------|
| `assign_volunteer` | `{incident_id, volunteer_id}` | Assign a volunteer |

---

## Background Simulator

A background thread in `app.py` auto-generates a simulated incident every **45 seconds**
using realistic Bengaluru names, locations, and crisis messages. This keeps the dashboard
live during demos without manual input.

To change the interval, edit:
```python
time.sleep(45)   # line in simulator_thread()
```

---

## Demo Script (2 minutes)

> "SEVA AI solves a real problem: during disasters, NGOs get flooded with messages
> and can't tell which ones are life-threatening.
>
> [Switch to Guest view] — Any victim opens this page and describes their emergency
> — or just holds the microphone button and speaks. No login, no app download.
>
> [Submit] — The request hits our Flask backend. The AI reads it, classifies it as
> Critical, and assigns the nearest available volunteer — all in under 2 seconds.
>
> [Switch to NGO view] — The NGO coordinator sees it instantly on this live map.
> Critical incidents pulse red. They can click, see the voice transcript, and
> manually reassign if needed.
>
> [Switch to Volunteer view] — The volunteer sees their task card and a route
> to the victim on their phone.
>
> We reduce decision time from hours to seconds."

---

## Production Deployment

```bash
# Install gunicorn + eventlet
pip install gunicorn eventlet

# Run with gunicorn
gunicorn --worker-class eventlet -w 1 -b 0.0.0.0:5000 app:app
```

For **WhatsApp integration**, configure your Twilio sandbox to POST to:
```
https://your-domain.com/whatsapp
```

---

## Customization

**Add volunteers:** Edit `VOLUNTEERS` list in `app.py`

**Add crisis message templates:** Edit `SIM_MESSAGES` in `app.py`

**Change map center:** In `script.js`, change `[12.9716, 77.5946]` (currently Bengaluru)

**Disable model download (use rules only):** In `get_classifier()`, change the model
line to return `"fallback"` immediately

**Change accent color:** Find-replace `#f97316` in `style.css`

---

Built for SEVA AI Hackathon Demo.
