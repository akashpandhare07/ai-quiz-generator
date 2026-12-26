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
FRONTEND_DIR = os.path.join(BASE_DIR, "..", "frontend")

app = Flask(__name__)
database.init_db()


@app.after_request
def add_cors(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return response


@app.route("/", defaults={"path": "index.html"})
@app.route("/<path:path>")
def serve_frontend(path):
    return send_from_directory(FRONTEND_DIR, path)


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
    app.run(host="127.0.0.1", port=5000, debug=True)
