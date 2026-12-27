"""AI Quiz Generator from Notes - Backend API (Flask + SQLite).

Run:  python app.py
Then open http://127.0.0.1:5000  (the backend also serves the frontend)

API:
  GET  /api/health    service status
  GET  /api/sample    sample notes for a quick demo
  POST /api/analyze   {notes} -> content analysis
  POST /api/generate  {notes, difficulty, count, shuffle} -> quiz (answers hidden)
  POST /api/submit    {quiz_id, answers, time_taken_seconds} -> result + review
  GET  /api/history   recent attempts
"""
import os

from flask import Flask, jsonify, request, send_from_directory

import database
from quiz_engine import SAMPLE_NOTES, analyze_notes, evaluate, generate_quiz

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# Absolute, normalised path so the frontend is found no matter which
# folder the server is started from (project root or backend/).
FRONTEND_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "frontend"))

app = Flask(__name__)
database.init_db()

# Fail loudly in the terminal if frontend assets are missing (for example
# an incomplete download), instead of silently serving an unstyled page.
for _asset in ("index.html", os.path.join("css", "style.css"),
               os.path.join("js", "app.js")):
    if not os.path.isfile(os.path.join(FRONTEND_DIR, _asset)):
        print(f"WARNING: frontend file missing: frontend/{_asset} "
              f"(looked in {FRONTEND_DIR})")


@app.after_request
def add_cors(response):
    # Never let browsers/proxies serve a stale page or script after a deploy.
    if request.path == "/" or request.path.startswith(("/js/", "/css/")):
        response.headers["Cache-Control"] = "no-cache"
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return response


@app.get("/")
def serve_index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.get("/css/<path:filename>")
def serve_css(filename):
    return send_from_directory(os.path.join(FRONTEND_DIR, "css"), filename)


@app.get("/js/<path:filename>")
def serve_js(filename):
    return send_from_directory(os.path.join(FRONTEND_DIR, "js"), filename)


@app.get("/api/health")
def health():
    return jsonify({"status": "ok", "service": "AI Quiz Generator API"})


@app.get("/api/sample")
def sample():
    return jsonify({"notes": SAMPLE_NOTES})


@app.post("/api/analyze")
def analyze():
    notes = (request.get_json(silent=True) or {}).get("notes", "").strip()
    if not notes:
        return jsonify({"error": "Please provide notes to analyze."}), 400
    return jsonify(analyze_notes(notes))


@app.post("/api/generate")
def generate():
    data = request.get_json(silent=True) or {}
    notes = (data.get("notes") or "").strip()
    difficulty = data.get("difficulty", "medium")
    if difficulty not in ("easy", "medium", "hard"):
        difficulty = "medium"
    try:
        count = max(1, min(20, int(data.get("count", 5))))
    except (TypeError, ValueError):
        count = 5
    if not notes:
        return jsonify({"error": "Please provide notes to generate a quiz."}), 400
    try:
        questions = generate_quiz(notes, difficulty, count, bool(data.get("shuffle", True)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    quiz_id = database.save_quiz(difficulty, questions)
    # Answers are never sent to the browser; scoring happens on the server.
    public = [{"question": q["question"], "options": q["options"]} for q in questions]
    return jsonify({"quiz_id": quiz_id, "difficulty": difficulty, "questions": public})


@app.post("/api/submit")
def submit():
    data = request.get_json(silent=True) or {}
    quiz = database.get_quiz(data.get("quiz_id", ""))
    if not quiz:
        return jsonify({"error": "Quiz not found. Please generate a new quiz."}), 404
    result = evaluate(quiz["questions"], data.get("answers") or [])
    database.save_attempt(quiz["id"], result, data.get("time_taken_seconds"))
    return jsonify(result)


@app.get("/api/history")
def history():
    return jsonify({"attempts": database.recent_attempts()})


if __name__ == "__main__":
    # Local: http://127.0.0.1:5000 ; hosted platforms set PORT.
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False)
