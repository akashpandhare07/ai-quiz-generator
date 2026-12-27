"""SQLite persistence for users, generated quizzes and attempt history."""
import json
import os
import secrets
import sqlite3
import uuid
from datetime import datetime, timezone

from werkzeug.security import check_password_hash, generate_password_hash

DB_PATH = os.environ.get(
    "DATABASE_PATH", os.path.join(os.path.dirname(__file__), "quiz.db")
)

# Demo accounts for classroom demonstration. Passwords are only ever
# stored as salted hashes in the database.
DEMO_USERS = (
    ("admin", "admin123", "admin", "Administrator"),
    ("student", "student123", "student", "Demo Student"),
)

# Primary Admin account (the demo admin above is kept as a fallback).
PRIMARY_ADMIN_USERS = (
    ("akashpandhare8530@gmail.com", "Akash@8530", "admin",
     "Akash Rajendra Pandhare"),
)

# Group member student accounts: PRN is the user ID, password is the
# member's first name followed by @123 (e.g. Akash@123).
GROUP_MEMBER_USERS = (
    ("2125UCEM2048", "Akash@123", "student", "Akash Rajendra Pandhare"),
    ("2125UCEM2049", "Tanmay@123", "student", "Tanmay Manik Masal"),
    ("2125UCEM2092", "Abhiraj@123", "student", "Abhiraj Sandip Rahane"),
    ("2125UCEM2035", "Rushikesh@123", "student", "Rushikesh Mothyabhau Pansare"),
)


def _connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _add_column_if_missing(conn, table, column, definition):
    columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in columns:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def init_db():
    with _connect() as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('admin', 'student')),
                display_name TEXT
            )"""
        )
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
        # Columns added for login panels / published quizzes. The checks
        # make this safe on databases created by earlier versions.
        _add_column_if_missing(conn, "quizzes", "title", "TEXT")
        _add_column_if_missing(conn, "quizzes", "created_by", "TEXT")
        _add_column_if_missing(conn, "quizzes", "timer_per_question", "INTEGER DEFAULT 0")
        _add_column_if_missing(conn, "quizzes", "proctored", "INTEGER DEFAULT 1")
        _add_column_if_missing(conn, "quizzes", "access_code", "TEXT")
        _add_column_if_missing(conn, "attempts", "student", "TEXT")
        # Backfill an access code for quizzes published before this feature.
        for row in conn.execute(
                "SELECT id FROM quizzes WHERE access_code IS NULL OR access_code = ''"):
            conn.execute("UPDATE quizzes SET access_code = ? WHERE id = ?",
                         (_new_access_code(conn), row["id"]))
        # INSERT OR IGNORE keeps seeding idempotent: restarting the
        # server never duplicates accounts or resets their passwords.
        for username, password, role, display_name in DEMO_USERS:
            conn.execute(
                "INSERT OR IGNORE INTO users (username, password_hash, role, display_name)"
                " VALUES (?, ?, ?, ?)",
                (username, generate_password_hash(password), role, display_name),
            )
        # The primary Admin and group members are upserted so their
        # user IDs and passwords are always in place, even on a
        # database seeded by an earlier version.
        for username, password, role, display_name in (
                PRIMARY_ADMIN_USERS + GROUP_MEMBER_USERS):
            conn.execute(
                "INSERT INTO users (username, password_hash, role, display_name)"
                " VALUES (?, ?, ?, ?)"
                " ON CONFLICT(username) DO UPDATE SET"
                " password_hash = excluded.password_hash,"
                " role = excluded.role,"
                " display_name = excluded.display_name",
                (username, generate_password_hash(password), role, display_name),
            )


def verify_user(username, password):
    """Return the public user dict if the credentials are correct."""
    with _connect() as conn:
        row = conn.execute(
            # COLLATE NOCASE so a PRN typed in any case (2125UCEM2048
            # or 2125ucem2048) matches the stored user ID.
            "SELECT username, password_hash, role, display_name FROM users"
            " WHERE username = ? COLLATE NOCASE",
            (username,),
        ).fetchone()
    if not row or not check_password_hash(row["password_hash"], password):
        return None
    return {"username": row["username"], "role": row["role"],
            "display_name": row["display_name"]}


# Unambiguous alphabet (no 0/O or 1/I) so codes are easy to read aloud
# and type. 8 characters = about a trillion combinations.
_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _new_access_code(conn):
    while True:
        raw = "".join(secrets.choice(_CODE_ALPHABET) for _ in range(8))
        code = f"{raw[:4]}-{raw[4:]}"
        exists = conn.execute(
            "SELECT 1 FROM quizzes WHERE access_code = ?", (code,)).fetchone()
        if not exists:
            return code


def normalize_access_code(code):
    """Accept codes with/without the hyphen, spaces, in any case."""
    raw = "".join(ch for ch in str(code or "").upper() if ch.isalnum())
    return f"{raw[:4]}-{raw[4:]}" if len(raw) == 8 else raw


def save_quiz(difficulty, questions, title=None, created_by=None,
              timer_per_question=0, proctored=True):
    quiz_id = uuid.uuid4().hex[:12]
    with _connect() as conn:
        access_code = _new_access_code(conn)
        conn.execute(
            "INSERT INTO quizzes (id, difficulty, questions, created_at, title,"
            " created_by, timer_per_question, proctored, access_code)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (quiz_id, difficulty, json.dumps(questions),
             datetime.now(timezone.utc).isoformat(),
             title or f"Quiz ({difficulty.title()})", created_by,
             int(timer_per_question or 0), 1 if proctored else 0, access_code),
        )
    return quiz_id


def _quiz_summary(row, include_access_code=False):
    summary = {
        "quiz_id": row["id"],
        "title": row["title"] or f"Quiz ({(row['difficulty'] or 'medium').title()})",
        "difficulty": row["difficulty"],
        "question_count": len(json.loads(row["questions"])),
        "timer_per_question": row["timer_per_question"] or 0,
        "proctored": bool(row["proctored"]),
        "created_by": row["created_by"],
        "created_at": row["created_at"],
    }
    # The access code is Admin-only: it is never sent to students, who
    # must receive it from the Admin and type it in to start the quiz.
    if include_access_code:
        summary["access_code"] = row["access_code"]
    return summary


def list_quizzes(limit=50, include_access_code=False):
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM quizzes ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
    return [_quiz_summary(r, include_access_code) for r in rows]


def get_quiz(quiz_id):
    with _connect() as conn:
        row = conn.execute("SELECT * FROM quizzes WHERE id = ?", (quiz_id,)).fetchone()
    if not row:
        return None
    quiz = _quiz_summary(row, include_access_code=True)
    quiz["id"] = row["id"]
    quiz["questions"] = json.loads(row["questions"])
    return quiz


def save_attempt(quiz_id, result, time_taken_seconds, student=None):
    with _connect() as conn:
        conn.execute(
            "INSERT INTO attempts (quiz_id, score, correct, total, time_taken_seconds, created_at, student)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (quiz_id, result["percentage"], result["correct"], result["total"],
             int(time_taken_seconds or 0), datetime.now(timezone.utc).isoformat(), student),
        )


def recent_attempts(limit=10, student=None):
    query = ("SELECT quiz_id, score, correct, total, time_taken_seconds, created_at, student"
             " FROM attempts")
    params = []
    if student:
        query += " WHERE student = ?"
        params.append(student)
    query += " ORDER BY id DESC LIMIT ?"
    params.append(limit)
    with _connect() as conn:
        rows = conn.execute(query, params).fetchall()
    return [dict(r) for r in rows]
