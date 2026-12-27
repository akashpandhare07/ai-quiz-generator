"""SQLite persistence for generated quizzes and attempt history."""
import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone

DB_PATH = os.environ.get(
    "DATABASE_PATH", os.path.join(os.path.dirname(__file__), "quiz.db")
)


def _connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with _connect() as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS quizzes (
                id TEXT PRIMARY KEY,
                difficulty TEXT,
                questions TEXT,
                created_at TEXT
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quiz_id TEXT,
                score REAL,
                correct INTEGER,
                total INTEGER,
                time_taken_seconds INTEGER,
                created_at TEXT
            )"""
        )


def save_quiz(difficulty, questions):
    quiz_id = uuid.uuid4().hex[:12]
    with _connect() as conn:
        conn.execute(
            "INSERT INTO quizzes VALUES (?, ?, ?, ?)",
            (quiz_id, difficulty, json.dumps(questions),
             datetime.now(timezone.utc).isoformat()),
        )
    return quiz_id


def get_quiz(quiz_id):
    with _connect() as conn:
        row = conn.execute("SELECT * FROM quizzes WHERE id = ?", (quiz_id,)).fetchone()
    if not row:
        return None
    return {"id": row["id"], "difficulty": row["difficulty"],
            "questions": json.loads(row["questions"])}


def save_attempt(quiz_id, result, time_taken_seconds):
    with _connect() as conn:
        conn.execute(
            "INSERT INTO attempts (quiz_id, score, correct, total, time_taken_seconds, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (quiz_id, result["percentage"], result["correct"], result["total"],
             int(time_taken_seconds or 0), datetime.now(timezone.utc).isoformat()),
        )


def recent_attempts(limit=10):
    with _connect() as conn:
        rows = conn.execute(
            "SELECT score, correct, total, time_taken_seconds, created_at"
            " FROM attempts ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
    return [dict(r) for r in rows]
