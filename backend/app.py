"""AI Quiz Generator from Notes - Backend API (Flask + SQLite).

Run:  python app.py
Then open http://127.0.0.1:5000  (the backend also serves the frontend)

Login panels (demo accounts, passwords stored hashed in SQLite):
  Admin    username: admin    password: admin123
  Student  username: student  password: student123

Roles:
  Admin    adds notes, analyzes them and generates/publishes quizzes.
           Each published quiz gets a unique access code (e.g. AB3D-EF7H)
           that only the Admin can see; the Admin shares it with students.
  Student  sees published quizzes, but must enter that quiz's access code
           before starting. A wrong code blocks the attempt.

API:
  GET  /api/health          service status (public)
  POST /api/login           {username, password, role} -> session login
  POST /api/logout          end the session
  GET  /api/me              current logged-in user
  GET  /api/sample          sample notes (admin)
  POST /api/analyze         {notes} -> content analysis (admin)
  POST /api/generate        {notes, title, difficulty, count, shuffle,
                             timer_per_question, proctored} -> published
                             quiz summary (admin)
  GET  /api/quizzes         published quizzes (admin sees access codes,
                             student never does)
  POST /api/quizzes/<id>/start  {access_code} -> quiz questions, answers
                             hidden (student; wrong code is rejected)
  POST /api/submit          {quiz_id, answers, time_taken_seconds}
                            -> result + review (student)
  GET  /api/history         attempts (admin: all, student: own only)
"""
import os
from functools import wraps

from flask import Flask, jsonify, request, send_from_directory, session

import database
from quiz_engine import SAMPLE_NOTES, analyze_notes, evaluate, generate_quiz

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# Absolute, normalised path so the frontend is found no matter which
# folder the server is started from (project root or backend/).
FRONTEND_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "frontend"))

app = Flask(__name__)
# Set SECRET_KEY in the hosting environment for production. The fallback
# keeps the classroom demo working with zero configuration.
app.secret_key = os.environ.get("SECRET_KEY", "ai-quiz-generator-demo-secret")
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
)
database.init_db()

# Fail loudly in the terminal if frontend assets are missing (for example
# an incomplete download), instead of silently serving an unstyled page.
for _asset in ("index.html", os.path.join("css", "style.css"),
               os.path.join("js", "app.js")):
    if not os.path.isfile(os.path.join(FRONTEND_DIR, _asset)):
        print(f"WARNING: frontend file missing: frontend/{_asset} "
              f"(looked in {FRONTEND_DIR})")


def current_user():
    user = session.get("user")
    return user if isinstance(user, dict) and user.get("username") else None


def login_required(*roles):
    """Protect an endpoint: 401 if not logged in, 403 for the wrong role."""
    def decorator(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            user = current_user()
            if not user:
                return jsonify({"error": "Please log in first."}), 401
            if roles and user.get("role") not in roles:
                return jsonify(
                    {"error": "This action is not allowed for your role."}), 403
            return view(*args, **kwargs)
        return wrapped
    return decorator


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


@app.post("/api/login")
def login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""
    role = (data.get("role") or "").strip().lower()
    if not username or not password:
        return jsonify({"error": "Please enter your username and password."}), 400
    user = database.verify_user(username, password)
    if not user:
        return jsonify({"error": "Invalid username or password."}), 401
    if role in ("admin", "student") and user["role"] != role:
        return jsonify(
            {"error": f"This account is not a {role} account. "
                      f"Please use the {user['role'].title()} Login panel."}), 403
    session.clear()
    session["user"] = user
    return jsonify({"user": user})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"status": "logged_out"})


@app.get("/api/me")
def me():
    return jsonify({"user": current_user()})


@app.get("/api/sample")
@login_required("admin")
def sample():
    return jsonify({"notes": SAMPLE_NOTES})


@app.post("/api/analyze")
@login_required("admin")
def analyze():
    notes = (request.get_json(silent=True) or {}).get("notes", "").strip()
    if not notes:
        return jsonify({"error": "Please provide notes to analyze."}), 400
    return jsonify(analyze_notes(notes))


@app.post("/api/generate")
@login_required("admin")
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
    try:
        timer = int(data.get("timer_per_question", 0))
    except (TypeError, ValueError):
        timer = 0
    timer = timer if timer in (0, 30, 60) else 0
    title = (data.get("title") or "").strip()[:120] or None
    if not notes:
        return jsonify({"error": "Please provide notes to generate a quiz."}), 400
    try:
        questions = generate_quiz(notes, difficulty, count, bool(data.get("shuffle", True)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    quiz_id = database.save_quiz(
        difficulty, questions, title=title,
        created_by=current_user()["username"],
        timer_per_question=timer,
        proctored=bool(data.get("proctored", True)),
    )
    # The quiz is now published for students. Answers stay on the server.
    # The access code is returned only here and in the Admin's quiz list,
    # so the Admin can share it with the intended students.
    quiz = database.get_quiz(quiz_id)
    return jsonify({k: quiz[k] for k in
                    ("quiz_id", "title", "difficulty", "question_count",
                     "timer_per_question", "proctored", "created_at",
                     "access_code")})


@app.get("/api/quizzes")
@login_required("admin", "student")
def quizzes():
    # Only the Admin's list includes each quiz's access code.
    is_admin = current_user()["role"] == "admin"
    return jsonify({"quizzes": database.list_quizzes(
        include_access_code=is_admin)})


@app.post("/api/quizzes/<quiz_id>/start")
@login_required("student")
def start_quiz(quiz_id):
    quiz = database.get_quiz(quiz_id)
    if not quiz:
        return jsonify({"error": "Quiz not found. Please refresh the quiz list."}), 404
    code = database.normalize_access_code(
        (request.get_json(silent=True) or {}).get("access_code"))
    if not code:
        return jsonify(
            {"error": "Please enter the quiz access code given by your Admin."}), 400
    if code != database.normalize_access_code(quiz.get("access_code")):
        return jsonify(
            {"error": "Incorrect quiz access code. Please check the code "
                      "given by your Admin and try again."}), 403
    # Remember the unlock in the session so /api/submit cannot be used
    # for a quiz the student never unlocked with the correct code.
    unlocked = session.get("unlocked_quizzes") or []
    if quiz_id not in unlocked:
        session["unlocked_quizzes"] = unlocked + [quiz_id]
    # Answers are never sent to the browser; scoring happens on the server.
    return jsonify({
        "quiz_id": quiz["quiz_id"], "title": quiz["title"],
        "difficulty": quiz["difficulty"],
        "timer_per_question": quiz["timer_per_question"],
        "proctored": quiz["proctored"],
        "questions": [{"question": q["question"], "options": q["options"]}
                      for q in quiz["questions"]],
    })


@app.post("/api/submit")
@login_required("student")
def submit():
    data = request.get_json(silent=True) or {}
    quiz = database.get_quiz(data.get("quiz_id", ""))
    if not quiz:
        return jsonify({"error": "Quiz not found. Please choose a quiz from the list."}), 404
    if quiz["id"] not in (session.get("unlocked_quizzes") or []):
        return jsonify(
            {"error": "Please enter the quiz access code before starting this quiz."}), 403
    result = evaluate(quiz["questions"], data.get("answers") or [])
    database.save_attempt(quiz["id"], result, data.get("time_taken_seconds"),
                          student=current_user()["username"])
    return jsonify(result)


@app.get("/api/history")
@login_required("admin", "student")
def history():
    user = current_user()
    if user["role"] == "admin":
        return jsonify({"attempts": database.recent_attempts(limit=20)})
    return jsonify({"attempts": database.recent_attempts(
        limit=20, student=user["username"])})


if __name__ == "__main__":
    # Local: http://127.0.0.1:5000 ; hosted platforms set PORT.
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False)
