"""SQLite persistence for users, generated quizzes and attempt history."""
import json
import os
import secrets
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone

from werkzeug.security import check_password_hash, generate_password_hash

DB_PATH = os.environ.get(
    "DATABASE_PATH", os.path.join(os.path.dirname(__file__), "quiz.db")
)

# SECURITY: no passwords in source code (this repo is public).
# Seed-account passwords come from environment variables only:
#   PRIMARY_ADMIN_PASSWORD   primary Admin password
#   DEMO_ADMIN_PASSWORD      optional demo Admin ("admin"); if unset,
#                            the demo Admin account is removed
#   GROUP_MEMBER_PASSWORDS   JSON object {PRN: password} for the
#                            group-member student accounts below
# An existing account keeps its current password when its env var is
# unset (so a deploy never locks anyone out); when the env var IS set
# it is the source of truth, so rotating a password = change the env
# var and restart. A missing account is created only if its env
# password is set. Set these on the host BEFORE the database is ever
# reset, or seed accounts cannot be recreated.
# Exception: if the Admin changes their own username/password in
# Admin Settings, that choice is stored in app_settings and wins over
# the env values on restart (otherwise seeding would recreate the old
# Admin login / revert the new password). A database reset loses
# app_settings too, so the env values take over again after a reset.
DEMO_ADMIN_USERNAME = "admin"
PRIMARY_ADMIN_USERNAME = os.environ.get(
    "PRIMARY_ADMIN_USERNAME", "akashpandhare8530@gmail.com")
# Registered email for Forgot Password OTPs. Set this on the host
# when the Admin username itself is not an email address.
PRIMARY_ADMIN_EMAIL = (os.environ.get("PRIMARY_ADMIN_EMAIL") or "").strip().lower() or None
PRIMARY_ADMIN_NAME = "Akash Rajendra Pandhare"

# Group member student accounts (PRN = user ID, CSE branch, TE class,
# so quizzes scheduled for CSE/TE reach them). Names/PRNs are not
# secret; their passwords are (see GROUP_MEMBER_PASSWORDS above).
GROUP_MEMBER_BRANCH = "CSE"
GROUP_MEMBER_CLASS = "TE"
GROUP_MEMBER_USERS = (
    ("2125UCEM2048", "Akash Rajendra Pandhare"),
    ("2125UCEM2049", "Tanmay Manik Masal"),
    ("2125UCEM2092", "Abhiraj Sandip Rahane"),
    ("2125UCEM2035", "Rushikesh Mothyabhau Pansare"),
)


def _group_member_passwords():
    try:
        data = json.loads(os.environ.get("GROUP_MEMBER_PASSWORDS") or "{}")
    except ValueError:
        print("WARNING: GROUP_MEMBER_PASSWORDS is not valid JSON; ignored.")
        return {}
    return data if isinstance(data, dict) else {}


def _hash_password(password):
    # scrypt with N=16384 (half Werkzeug's default cost): verifying
    # 200 students logging in at the same moment is the one CPU-bound
    # burst on free hosting, and the default made logins queue ~10s.
    # Still a salted, memory-hard hash; existing hashes keep
    # verifying at their original cost.
    return generate_password_hash(password, method="scrypt:16384:8:1")


# Precomputed-format dummy hash for constant-time-ish login failures
# (value is not a credential; it only burns the same CPU as a check).
_DUMMY_HASH = generate_password_hash("not-a-real-password",
                                     method="scrypt:16384:8:1")


class DuplicateAttemptError(Exception):
    """Raised when a student tries to submit a quiz a second time."""

    def __init__(self, attempt):
        super().__init__("Quiz already submitted by this student.")
        self.attempt = attempt


def _connect():
    # timeout/busy_timeout: with 100-200 students submitting at once,
    # writers queue briefly instead of failing "database is locked".
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 15000")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA cache_size = -8000")
    conn.execute("PRAGMA temp_store = MEMORY")
    return conn


# Parsed-quiz cache: a published quiz never changes, so start/submit
# for 200 students should not re-read + re-parse its questions JSON
# from SQLite every time. Small and bounded; cleared on delete.
_quiz_cache = {}
_quiz_cache_lock = threading.Lock()
_QUIZ_CACHE_MAX = 20


def _add_column_if_missing(conn, table, column, definition):
    columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in columns:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _get_setting(conn, key):
    row = conn.execute(
        "SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else None


def _set_setting(conn, key, value):
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?, ?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value))


def init_db():
    with _connect() as conn:
        # WAL: readers never block the one writer (and vice versa),
        # which is what keeps the site responsive when a whole class
        # logs in / submits together. Persistent for the DB file.
        conn.execute("PRAGMA journal_mode = WAL")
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
        # Admin proctoring checklist (JSON list). NULL = legacy quiz,
        # all checks on (the previous behaviour).
        _add_column_if_missing(conn, "quizzes", "proctor_options", "TEXT")
        _add_column_if_missing(conn, "quizzes", "access_code", "TEXT")
        # Soft delete: a deleted quiz disappears for students/Admin list
        # and can no longer be started, but past attempts stay in history.
        _add_column_if_missing(conn, "quizzes", "deleted_at", "TEXT")
        _add_column_if_missing(conn, "attempts", "student", "TEXT")
        # Admin reschedule/retake: a reset attempt stays in Admin
        # history (marked reset) but no longer counts as the student's
        # one attempt, so they can attempt the quiz once again.
        _add_column_if_missing(conn, "attempts", "reset_at", "TEXT")
        _add_column_if_missing(conn, "attempts", "warnings", "INTEGER DEFAULT 0")
        _add_column_if_missing(conn, "attempts", "auto_submitted", "INTEGER DEFAULT 0")
        # Student signup / Admin approval columns. Existing accounts are
        # approved by default so seeded logins keep working.
        _add_column_if_missing(conn, "users", "email", "TEXT")
        _add_column_if_missing(conn, "users", "status", "TEXT DEFAULT 'approved'")
        _add_column_if_missing(conn, "users", "created_at", "TEXT")
        _add_column_if_missing(conn, "users", "notification_status", "TEXT")
        _add_column_if_missing(conn, "users", "notification_message", "TEXT")
        # Branch + Class cohort for quiz scheduling.
        _add_column_if_missing(conn, "users", "branch", "TEXT")
        _add_column_if_missing(conn, "users", "class_name", "TEXT")
        _add_column_if_missing(conn, "users", "contact_number", "TEXT")
        # Bumped on every password reset/change so sessions opened
        # with the old password stop working immediately.
        _add_column_if_missing(
            conn, "users", "session_version", "INTEGER DEFAULT 0")
        # Soft delete for student removal: a removed student can no
        # longer log in and disappears from the Admin's student list,
        # but the row is kept so past attempts and warning photo proof
        # stay in Admin history with the student's name. The seeded
        # group-member upsert below deliberately does not clear
        # deleted_at, so a removed group member is not resurrected on
        # restart; the Admin can re-create the account to restore it.
        _add_column_if_missing(conn, "users", "deleted_at", "TEXT")
        _add_column_if_missing(conn, "quizzes", "branch", "TEXT")
        _add_column_if_missing(conn, "quizzes", "class_name", "TEXT")
        # Quiz schedule window (ISO 8601 UTC). NULL = no bound, so
        # quizzes published before scheduling stay open at any time.
        _add_column_if_missing(conn, "quizzes", "allow_previous", "INTEGER DEFAULT 0")
        _add_column_if_missing(conn, "quizzes", "per_question_timer", "INTEGER")
        _add_column_if_missing(conn, "quizzes", "starts_at", "TEXT")
        _add_column_if_missing(conn, "quizzes", "ends_at", "TEXT")
        # Remove the old seeded demo student (group members are kept).
        conn.execute("DELETE FROM users WHERE username = 'student'"
                     " AND role = 'student'")
        # Invalid-activity photo proof: one row per proctoring warning.
        # A snapshot is captured in the student's browser ONLY when a
        # warning is detected (never continuously) and stored here so
        # the Admin can review it. photo is a small JPEG data URL, or
        # NULL when no camera frame was available (e.g. tab switch with
        # the camera off).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS warning_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quiz_id TEXT,
                student TEXT,
                warning_type TEXT,
                reason TEXT,
                photo TEXT,
                attempt_id INTEGER,
                created_at TEXT
            )"""
        )
        # Key/value settings. Used to remember an Admin Settings
        # username/password change for a seeded Admin account so a
        # restart does not recreate/revert the env-seeded login.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT
            )"""
        )
        # Forgot Password OTPs: only a salted hash of the 6-digit
        # code is stored, with expiry + attempt cap enforced in
        # reset_password_with_code(). One live code per account.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS password_reset_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                code_hash TEXT NOT NULL,
                expires_at REAL NOT NULL,
                attempts INTEGER DEFAULT 0,
                created_at REAL NOT NULL,
                used_at REAL,
                purpose TEXT DEFAULT 'forgot'
            )"""
        )
        # OTP purpose separation: a Forgot-Password code must not work
        # for Admin/Student Settings password change, and vice versa.
        _add_column_if_missing(
            conn, "password_reset_codes", "purpose",
            "TEXT DEFAULT 'forgot'")
        # Per-student quiz reschedule: the Admin can give ONE student
        # a personal start/end window for a quiz (e.g. they missed
        # the class window). It overrides the quiz's global schedule
        # and Branch/Class targeting for that student only; NULL
        # bounds mean open at any time for that student.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS quiz_student_schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quiz_id TEXT NOT NULL,
                student TEXT NOT NULL,
                starts_at TEXT,
                ends_at TEXT,
                created_by TEXT,
                created_at TEXT,
                updated_at TEXT
            )""")
        conn.execute("UPDATE users SET status = 'approved'"
                     " WHERE status IS NULL OR status = ''")
        conn.execute("UPDATE users SET session_version = 0"
                     " WHERE session_version IS NULL")
        # Indexes for the hot paths (login, quiz list, one-attempt
        # check, history, warnings, notification counts). COLLATE
        # NOCASE matches the case-insensitive PRN/email lookups.
        for stmt in (
            "CREATE INDEX IF NOT EXISTS idx_users_username_nocase"
            " ON users(username COLLATE NOCASE)",
            "CREATE INDEX IF NOT EXISTS idx_users_email_nocase"
            " ON users(email COLLATE NOCASE)",
            "CREATE INDEX IF NOT EXISTS idx_users_role_status"
            " ON users(role, status, deleted_at)",
            "CREATE INDEX IF NOT EXISTS idx_quizzes_list"
            " ON quizzes(deleted_at, created_at DESC)",
            "CREATE INDEX IF NOT EXISTS idx_quizzes_access_code"
            " ON quizzes(access_code)",
            "CREATE INDEX IF NOT EXISTS idx_attempts_quiz_student"
            " ON attempts(quiz_id, student COLLATE NOCASE)",
            "CREATE INDEX IF NOT EXISTS idx_attempts_student"
            " ON attempts(student COLLATE NOCASE, id DESC)",
            "CREATE INDEX IF NOT EXISTS idx_warnings_student"
            " ON warning_events(student COLLATE NOCASE, id DESC)",
            "CREATE INDEX IF NOT EXISTS idx_warnings_quiz_student"
            " ON warning_events(quiz_id, student COLLATE NOCASE, attempt_id)",
            "CREATE INDEX IF NOT EXISTS idx_password_reset_user"
            " ON password_reset_codes(user_id, used_at, id DESC)",
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_student_schedule"
            " ON quiz_student_schedules(quiz_id, student COLLATE NOCASE)",
        ):
            conn.execute(stmt)
        # Backfill an access code for quizzes published before this feature.
        for row in conn.execute(
                "SELECT id FROM quizzes WHERE access_code IS NULL OR access_code = ''"):
            conn.execute("UPDATE quizzes SET access_code = ? WHERE id = ?",
                         (_new_access_code(conn), row["id"]))
        # Seed accounts only when missing. Password hashing is
        # deliberately expensive; re-hashing 6 seed passwords on every
        # restart made free-hosting cold starts (after spin-down)
        # slow, and resetting them would undo any password change.
        # Existing rows keep their password; role/status are repaired.
        def _seed(username, password, role, display_name,
                  branch=None, class_name=None, keep_display=False,
                  seed_key=None, email=None):
            # A seeded Admin who changed their username in Admin
            # Settings keeps the new username: seeding must find that
            # row instead of recreating the old env username as a
            # second Admin account.
            effective_username = username
            password_overridden = False
            if seed_key:
                stored = _get_setting(conn, f"seed_username:{seed_key}")
                if stored:
                    effective_username = stored
                password_overridden = _get_setting(
                    conn, f"seed_password_overridden:{seed_key}") == "1"
            # A password set via Forgot Password (any seeded account,
            # incl. group-member students) must not be reverted to
            # the env seed password on restart.
            if _get_setting(
                    conn, "password_overridden:"
                    + effective_username.lower()) == "1":
                password_overridden = True
            row = conn.execute(
                "SELECT id, password_hash FROM users"
                " WHERE username = ? COLLATE NOCASE",
                (effective_username,)).fetchone()
            if row is None and effective_username != username:
                row = conn.execute(
                    "SELECT id, password_hash FROM users"
                    " WHERE username = ? COLLATE NOCASE",
                    (username,)).fetchone()
                if row is not None:
                    effective_username = username
            if row:
                # Env password (when set) is the source of truth:
                # this is how a leaked/known seed password is rotated.
                # Unless the Admin set a new password in Admin
                # Settings - that newer choice must not be reverted.
                if password and not password_overridden \
                        and not check_password_hash(
                        row["password_hash"], password):
                    conn.execute(
                        "UPDATE users SET password_hash = ? WHERE id = ?",
                        (_hash_password(password), row["id"]))
                conn.execute(
                    "UPDATE users SET role = ?, status = 'approved'"
                    + ("" if keep_display else ", display_name = ?")
                    + " WHERE id = ?",
                    (role, row["id"]) if keep_display
                    else (role, display_name, row["id"]))
                if email:
                    # Fill a missing registered email (Forgot
                    # Password needs one); never overwrite an email
                    # the Admin set in Admin Settings.
                    conn.execute(
                        "UPDATE users SET email = ? WHERE id = ?"
                        " AND (email IS NULL OR email = '')",
                        (email, row["id"]))
            elif not password:
                print(f"WARNING: seed account {effective_username} not "
                      "created: its password env var is not set.")
            else:
                conn.execute(
                    "INSERT INTO users (username, password_hash, role,"
                    " display_name, status, branch, class_name, email)"
                    " VALUES (?, ?, ?, ?, 'approved', ?, ?, ?)",
                    (effective_username, _hash_password(password), role,
                     display_name, branch, class_name, email))
        demo_password = os.environ.get("DEMO_ADMIN_PASSWORD")
        if demo_password:
            _seed(DEMO_ADMIN_USERNAME, demo_password,
                  "admin", "Administrator", seed_key="demo_admin")
        else:
            # No demo password configured: remove the well-known demo
            # Admin account entirely instead of leaving it guessable
            # (including under a username changed in Admin Settings).
            demo_username = _get_setting(
                conn, "seed_username:demo_admin") or DEMO_ADMIN_USERNAME
            conn.execute("DELETE FROM users WHERE role = 'admin'"
                         " AND (username = ? COLLATE NOCASE"
                         " OR username = ? COLLATE NOCASE)",
                         (DEMO_ADMIN_USERNAME, demo_username))
        _seed(PRIMARY_ADMIN_USERNAME,
              os.environ.get("PRIMARY_ADMIN_PASSWORD"),
              "admin", PRIMARY_ADMIN_NAME, seed_key="primary_admin",
              email=PRIMARY_ADMIN_EMAIL or (
                  PRIMARY_ADMIN_USERNAME.lower()
                  if "@" in PRIMARY_ADMIN_USERNAME else None))
        group_passwords = _group_member_passwords()
        for username, display_name in GROUP_MEMBER_USERS:
            # keep_display: Admin edits to a member's name/branch/class
            # survive restarts (branch/class only set on first seed).
            _seed(username, group_passwords.get(username),
                  "student", display_name,
                  GROUP_MEMBER_BRANCH, GROUP_MEMBER_CLASS,
                  keep_display=True)


def _public_user(row):
    return {"username": row["username"], "role": row["role"],
            "display_name": row["display_name"],
            "email": row["email"], "status": row["status"] or "approved",
            "branch": row["branch"], "class_name": row["class_name"],
            "contact_number": row["contact_number"],
            "session_version": (row["session_version"]
                                if "session_version" in row.keys() else 0) or 0,
            "created_at": row["created_at"],
            "notification_status": row["notification_status"],
            "notification_message": row["notification_message"]}


def authenticate(username, password):
    """Return the user (incl. approval status) if the password is correct.

    The caller decides whether a pending/rejected student may log in.
    """
    with _connect() as conn:
        row = conn.execute(
            # Login ID may be the PRN/user ID OR the email address; the
            # password is the same either way. COLLATE NOCASE so a PRN
            # or email typed in any case matches. An exact user-ID match
            # wins over an email match if both somehow exist.
            "SELECT username, password_hash, role, display_name, email,"
            " status, created_at, notification_status, notification_message,"
            " branch, class_name, contact_number, session_version"
            " FROM users WHERE deleted_at IS NULL"
            " AND (username = ? COLLATE NOCASE"
            " OR email = ? COLLATE NOCASE)"
            " ORDER BY CASE WHEN username = ? COLLATE NOCASE THEN 0 ELSE 1 END"
            " LIMIT 1",
            (username, username, username),
        ).fetchone()
    if not row:
        # Spend the same hashing time as a real check so response
        # timing does not reveal whether the account exists.
        check_password_hash(_DUMMY_HASH, password or "")
        return None
    if not check_password_hash(row["password_hash"], password):
        return None
    return _public_user(row)


def verify_user(username, password):
    """Return the public user dict only for an approved account."""
    user = authenticate(username, password)
    if not user or user["status"] != "approved":
        return None
    return user


def get_user(username):
    with _connect() as conn:
        row = conn.execute(
            "SELECT username, role, display_name, email,"
            " status, created_at, notification_status, notification_message,"
            " branch, class_name, contact_number, session_version"
            " FROM users WHERE username = ? COLLATE NOCASE"
            " AND deleted_at IS NULL",
            (username,),
        ).fetchone()
    return _public_user(row) if row else None


class InvalidCurrentPasswordError(Exception):
    """Raised when Admin Settings is saved with a wrong password."""


class InvalidOtpError(Exception):
    """Raised when a settings password-change OTP is wrong/expired."""


def update_admin_account(current_username, current_password,
                         new_username, new_email, new_password=None,
                         otp_code=None):
    """Admin changes their own username/email and optionally password.

    The current password must be correct. Raises
    InvalidCurrentPasswordError for a wrong current password and
    ValueError if the new username/email collides with another
    account (login accepts username OR email, so neither may match
    another account's username or email). Returns the updated user,
    or None if the Admin account no longer exists.

    Changing the password additionally requires a valid OTP sent to
    the Admin's registered email (purpose 'admin-settings'); it is
    verified and consumed in this same transaction, after the
    current-password and collision checks, so a failed save does not
    burn the code. Username/email-only changes need no OTP.

    For a seeded Admin (primary/demo) the new username - and that the
    password was changed here - is remembered in app_settings so
    restart seeding neither recreates the old login nor reverts the
    new password to the env value.
    """
    new_username = (new_username or "").strip().lower()
    new_email = (new_email or "").strip().lower() or None
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id, username, password_hash FROM users"
            " WHERE username = ? COLLATE NOCASE AND role = 'admin'"
            " AND deleted_at IS NULL", (current_username,)).fetchone()
        if not row:
            return None
        if not check_password_hash(row["password_hash"],
                                   current_password or ""):
            raise InvalidCurrentPasswordError(
                "Current password is incorrect.")
        for value, label in ((new_username, "username"),
                             (new_email, "email")):
            if value and conn.execute(
                    "SELECT 1 FROM users WHERE id != ?"
                    " AND (username = ? COLLATE NOCASE"
                    " OR (deleted_at IS NULL"
                    " AND email = ? COLLATE NOCASE))",
                    (row["id"], value, value)).fetchone():
                raise ValueError(
                    f"This {label} is already used by another account.")
        if new_password:
            if not _verify_otp(conn, row["id"], otp_code,
                               "admin-settings"):
                conn.commit()  # persist the wrong-guess attempt count
                raise InvalidOtpError(
                    "The OTP is invalid or has expired. Please request "
                    "a new OTP and try again.")
            conn.execute(
                "UPDATE users SET username = ?, email = ?,"
                " password_hash = ?,"
                " session_version = COALESCE(session_version, 0) + 1"
                " WHERE id = ?",
                (new_username, new_email, _hash_password(new_password),
                 row["id"]))
            _set_setting(conn, "password_overridden:"
                         + new_username.lower(), "1")
        else:
            conn.execute(
                "UPDATE users SET username = ?, email = ? WHERE id = ?",
                (new_username, new_email, row["id"]))
        # Keep quiz ownership pointing at the renamed Admin.
        conn.execute(
            "UPDATE quizzes SET created_by = ?"
            " WHERE created_by = ? COLLATE NOCASE",
            (new_username, row["username"]))
        # Which seeded Admin is this (if any)? Match the env username
        # or the username stored by an earlier Admin Settings change.
        seed_key = None
        for key, env_username in (
                ("primary_admin", PRIMARY_ADMIN_USERNAME),
                ("demo_admin", DEMO_ADMIN_USERNAME)):
            stored = _get_setting(conn, f"seed_username:{key}")
            if row["username"].lower() in (
                    env_username.lower(), (stored or "").lower()):
                seed_key = key
                break
        if seed_key:
            _set_setting(conn, f"seed_username:{seed_key}", new_username)
            if new_password:
                _set_setting(
                    conn, f"seed_password_overridden:{seed_key}", "1")
    return get_user(new_username)


RESET_CODE_TTL_SECONDS = 600       # OTP valid for 10 minutes
RESET_CODE_MAX_ATTEMPTS = 5        # wrong guesses before it dies


def find_password_reset_user(identifier, role=None):
    """Internal lookup for Forgot Password (never returned to client).

    Only an approved, non-removed account WITH a registered email
    can receive an OTP. Identifier may be username/PRN or email;
    role, when given, must match the login panel used. Returns None
    otherwise - the caller answers generically either way, so this
    cannot be used to enumerate accounts.
    """
    identifier = (identifier or "").strip()
    if not identifier:
        return None
    query = (
        "SELECT id, username, role, display_name, email FROM users"
        " WHERE deleted_at IS NULL AND status = 'approved'"
        " AND email IS NOT NULL AND email != ''"
        " AND (username = ? COLLATE NOCASE"
        " OR email = ? COLLATE NOCASE)")
    params = [identifier, identifier]
    if role in ("admin", "student"):
        query += " AND role = ?"
        params.append(role)
    query += (" ORDER BY CASE WHEN username = ? COLLATE NOCASE"
              " THEN 0 ELSE 1 END LIMIT 1")
    params.append(identifier)
    with _connect() as conn:
        row = conn.execute(query, params).fetchone()
    if not row:
        return None
    return {"id": row["id"], "username": row["username"],
            "role": row["role"], "display_name": row["display_name"],
            "email": row["email"]}


def create_password_reset_code(user_id, code, purpose="forgot"):
    """Store a hashed OTP for one purpose, invalidating earlier ones.

    Purposes: 'forgot' (Forgot Password), 'admin-settings' and
    'student-settings' (own password change while logged in). A code
    only ever works for its own purpose.
    """
    now = time.time()
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "UPDATE password_reset_codes SET used_at = ?"
            " WHERE user_id = ? AND used_at IS NULL"
            " AND COALESCE(purpose, 'forgot') = ?",
            (now, user_id, purpose))
        # Opportunistic cleanup so the table cannot grow unbounded.
        conn.execute(
            "DELETE FROM password_reset_codes WHERE expires_at < ?",
            (now - 86400,))
        conn.execute(
            "INSERT INTO password_reset_codes"
            " (user_id, code_hash, expires_at, attempts, created_at,"
            " purpose) VALUES (?, ?, ?, 0, ?, ?)",
            (user_id, _hash_password(code),
             now + RESET_CODE_TTL_SECONDS, now, purpose))


def _verify_otp(conn, user_id, code, purpose):
    """Verify + consume an OTP inside the caller's transaction.

    True only for a correct, unexpired, unused code of this purpose.
    Wrong guesses count toward the cap; a correct code is consumed
    (and every other outstanding code for the account dies too, so a
    password change leaves no live OTP behind).
    """
    now = time.time()
    row = conn.execute(
        "SELECT id, code_hash, expires_at, attempts"
        " FROM password_reset_codes"
        " WHERE user_id = ? AND used_at IS NULL"
        " AND COALESCE(purpose, 'forgot') = ?"
        " ORDER BY id DESC LIMIT 1", (user_id, purpose)).fetchone()
    if not row:
        check_password_hash(_DUMMY_HASH, code or "")
        return False
    if row["expires_at"] < now \
            or (row["attempts"] or 0) >= RESET_CODE_MAX_ATTEMPTS:
        conn.execute(
            "UPDATE password_reset_codes SET used_at = ? WHERE id = ?",
            (now, row["id"]))
        return False
    if not check_password_hash(row["code_hash"], code or ""):
        attempts = (row["attempts"] or 0) + 1
        conn.execute(
            "UPDATE password_reset_codes SET attempts = ?,"
            " used_at = CASE WHEN ? >= ? THEN ? ELSE used_at END"
            " WHERE id = ?",
            (attempts, attempts, RESET_CODE_MAX_ATTEMPTS, now,
             row["id"]))
        return False
    conn.execute(
        "UPDATE password_reset_codes SET used_at = ?"
        " WHERE user_id = ? AND used_at IS NULL", (now, user_id))
    return True


def get_otp_account(username):
    """Internal: id/email for sending a settings OTP (never to client
    beyond a masked email). None if no such approved account."""
    with _connect() as conn:
        row = conn.execute(
            "SELECT id, username, role, display_name, email FROM users"
            " WHERE username = ? COLLATE NOCASE AND deleted_at IS NULL"
            " AND status = 'approved'", (username,)).fetchone()
    if not row:
        return None
    return {"id": row["id"], "username": row["username"],
            "role": row["role"], "display_name": row["display_name"],
            "email": row["email"]}


def change_own_password(username, role, current_password, new_password,
                        otp_code, purpose):
    """Logged-in user changes their own password with email OTP.

    Current password AND a valid OTP (sent to the registered email,
    purpose-separated) are both required. Returns the updated public
    user (session_version bumped: other logins are signed out), or
    None if the account no longer exists. Raises
    InvalidCurrentPasswordError / InvalidOtpError.
    """
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id, username, password_hash FROM users"
            " WHERE username = ? COLLATE NOCASE AND role = ?"
            " AND deleted_at IS NULL AND status = 'approved'",
            (username, role)).fetchone()
        if not row:
            return None
        if not check_password_hash(row["password_hash"],
                                   current_password or ""):
            raise InvalidCurrentPasswordError(
                "Current password is incorrect.")
        if not _verify_otp(conn, row["id"], otp_code, purpose):
            conn.commit()  # persist the wrong-guess attempt count
            raise InvalidOtpError(
                "The OTP is invalid or has expired. Please request "
                "a new OTP and try again.")
        conn.execute(
            "UPDATE users SET password_hash = ?,"
            " session_version = COALESCE(session_version, 0) + 1"
            " WHERE id = ?",
            (_hash_password(new_password), row["id"]))
        _set_setting(conn, "password_overridden:"
                     + row["username"].lower(), "1")
    return get_user(row["username"])


def reset_password_with_code(identifier, role, code, new_password):
    """Verify the OTP and set the new password. True on success.

    Every failure (no such account, no/expired/used code, wrong
    code, too many guesses) returns the same False. A correct code
    works once only; the password change bumps session_version so
    existing logins are signed out, and is remembered so restart
    seeding does not revert a seeded account to its env password.
    """
    user = find_password_reset_user(identifier, role)
    if not user:
        # Burn similar hashing time as a real code check.
        check_password_hash(_DUMMY_HASH, code or "")
        return False
    now = time.time()
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id, code_hash, expires_at, attempts"
            " FROM password_reset_codes"
            " WHERE user_id = ? AND used_at IS NULL"
            " AND COALESCE(purpose, 'forgot') = 'forgot'"
            " ORDER BY id DESC LIMIT 1", (user["id"],)).fetchone()
        if not row:
            check_password_hash(_DUMMY_HASH, code or "")
            return False
        if row["expires_at"] < now \
                or (row["attempts"] or 0) >= RESET_CODE_MAX_ATTEMPTS:
            conn.execute(
                "UPDATE password_reset_codes SET used_at = ?"
                " WHERE id = ?", (now, row["id"]))
            return False
        if not check_password_hash(row["code_hash"], code or ""):
            attempts = (row["attempts"] or 0) + 1
            conn.execute(
                "UPDATE password_reset_codes SET attempts = ?,"
                " used_at = CASE WHEN ? >= ? THEN ? ELSE used_at END"
                " WHERE id = ?",
                (attempts, attempts, RESET_CODE_MAX_ATTEMPTS, now,
                 row["id"]))
            return False
        conn.execute(
            "UPDATE password_reset_codes SET used_at = ?"
            " WHERE user_id = ? AND used_at IS NULL", (now, user["id"]))
        conn.execute(
            "UPDATE users SET password_hash = ?,"
            " session_version = COALESCE(session_version, 0) + 1"
            " WHERE id = ? AND deleted_at IS NULL"
            " AND status = 'approved'",
            (_hash_password(new_password), user["id"]))
        _set_setting(conn, "password_overridden:"
                     + user["username"].lower(), "1")
        # Seeded Admin: also set the seed-key flag Admin Settings
        # uses, in case the username later changes there.
        if user["role"] == "admin":
            for key, env_username in (
                    ("primary_admin", PRIMARY_ADMIN_USERNAME),
                    ("demo_admin", DEMO_ADMIN_USERNAME)):
                stored = _get_setting(conn, f"seed_username:{key}")
                if user["username"].lower() in (
                        env_username.lower(), (stored or "").lower()):
                    _set_setting(
                        conn, f"seed_password_overridden:{key}", "1")
                    break
    return True


def create_student(username, password, display_name, email=None,
                   status="approved", branch=None, class_name=None,
                   contact_number=None):
    """Create a student account. Raises ValueError on duplicates.

    If this user ID belongs to a student the Admin previously removed
    (soft-deleted), the account is restored with the new details and
    password instead of failing as a duplicate; that student's past
    attempts and warning proof (kept on removal) belong to the
    restored account again.
    """
    username = (username or "").strip()
    email = (email or "").strip().lower() or None
    branch = (branch or "").strip() or None
    class_name = (class_name or "").strip() or None
    contact_number = (contact_number or "").strip() or None
    now = datetime.now(timezone.utc).isoformat()
    with _connect() as conn:
        existing = conn.execute(
            "SELECT id, role, deleted_at FROM users"
            " WHERE username = ? COLLATE NOCASE", (username,)).fetchone()
        if existing and not existing["deleted_at"]:
            raise ValueError(
                "This user ID is already registered. Please log in, or "
                "contact the Admin if you forgot your password.")
        # Login accepts user ID or email, so neither may collide with
        # another active account's other identifier. Removed accounts
        # do not block reuse of their email by a different user ID.
        exclude_id = existing["id"] if existing else -1
        if email and conn.execute(
                "SELECT 1 FROM users WHERE deleted_at IS NULL AND id != ?"
                " AND email = ? COLLATE NOCASE",
                (exclude_id, email)).fetchone():
            raise ValueError("This email is already registered with another account.")
        if conn.execute(
                "SELECT 1 FROM users WHERE deleted_at IS NULL AND id != ?"
                " AND email = ? COLLATE NOCASE",
                (exclude_id, username)).fetchone():
            raise ValueError(
                "This user ID is already registered. Please log in, or "
                "contact the Admin if you forgot your password.")
        if email and conn.execute(
                "SELECT 1 FROM users WHERE deleted_at IS NULL AND id != ?"
                " AND username = ? COLLATE NOCASE",
                (exclude_id, email)).fetchone():
            raise ValueError("This email is already registered with another account.")
        if existing:
            # Restore the removed account with the new details.
            conn.execute(
                "UPDATE users SET username = ?, password_hash = ?,"
                " role = 'student', display_name = ?, email = ?,"
                " status = ?, created_at = ?, branch = ?, class_name = ?,"
                " contact_number = ?,"
                " deleted_at = NULL, notification_status = NULL,"
                " notification_message = NULL WHERE id = ?",
                (username, _hash_password(password), display_name,
                 email, status, now, branch, class_name, contact_number,
                 existing["id"]))
        else:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, display_name,"
                " email, status, created_at, branch, class_name, contact_number)"
                " VALUES (?, ?, 'student', ?, ?, ?, ?, ?, ?, ?)",
                (username, _hash_password(password), display_name,
                 email, status, now, branch, class_name, contact_number),
            )
    return get_user(username)

def list_students(status=None):
    query = ("SELECT username, role, display_name, email,"
             " status, created_at, notification_status, notification_message,"
            " branch, class_name, contact_number, session_version"
             " FROM users WHERE role = 'student' AND deleted_at IS NULL")
    params = []
    if status:
        query += " AND status = ?"
        params.append(status)
    query += " ORDER BY created_at DESC, username"
    with _connect() as conn:
        rows = conn.execute(query, params).fetchall()
    return [_public_user(r) for r in rows]


def update_student(username, display_name, email=None, contact_number=None,
                   branch=None, class_name=None, new_password=None):
    """Admin edits student info, optionally resetting the password.

    The current password is stored only as a hash and can never be
    shown; new_password (when given) replaces it, bumps
    session_version so the student's existing logins are signed out,
    and is remembered so restart seeding does not revert a seeded
    (group-member) student to the env password. Returns the updated
    user or None. Raises ValueError if the new email collides with
    another account."""
    email = (email or "").strip().lower() or None
    contact_number = (contact_number or "").strip() or None
    branch = (branch or "").strip() or None
    class_name = (class_name or "").strip() or None
    with _connect() as conn:
        row = conn.execute(
            "SELECT id, username FROM users WHERE username = ? COLLATE NOCASE"
            " AND role = 'student' AND deleted_at IS NULL",
            (username,)).fetchone()
        if not row:
            return None
        if email and conn.execute(
                "SELECT 1 FROM users WHERE deleted_at IS NULL AND id != ?"
                " AND (email = ? COLLATE NOCASE"
                " OR username = ? COLLATE NOCASE)",
                (row["id"], email, email)).fetchone():
            raise ValueError(
                "This email is already registered with another account.")
        if new_password:
            conn.execute(
                "UPDATE users SET display_name = ?, email = ?,"
                " contact_number = ?, branch = ?, class_name = ?,"
                " password_hash = ?,"
                " session_version = COALESCE(session_version, 0) + 1"
                " WHERE id = ?",
                (display_name, email, contact_number, branch, class_name,
                 _hash_password(new_password), row["id"]))
            _set_setting(conn, "password_overridden:"
                         + row["username"].lower(), "1")
            # Any outstanding Forgot-Password OTP dies with the old
            # password.
            conn.execute(
                "UPDATE password_reset_codes SET used_at = ?"
                " WHERE user_id = ? AND used_at IS NULL",
                (time.time(), row["id"]))
        else:
            conn.execute(
                "UPDATE users SET display_name = ?, email = ?,"
                " contact_number = ?, branch = ?, class_name = ?"
                " WHERE id = ?",
                (display_name, email, contact_number, branch, class_name,
                 row["id"]))
    return get_user(row["username"])


def set_student_status(username, status):
    """Approve/reject a pending student. Returns the user or None."""
    with _connect() as conn:
        cur = conn.execute(
            "UPDATE users SET status = ? WHERE username = ? COLLATE NOCASE"
            " AND role = 'student' AND status = 'pending'"
            " AND deleted_at IS NULL",
            (status, username))
        if cur.rowcount == 0:
            return None
    return get_user(username)


def set_notification(username, notification_status, notification_message):
    with _connect() as conn:
        conn.execute(
            "UPDATE users SET notification_status = ?, notification_message = ?"
            " WHERE username = ? COLLATE NOCASE AND deleted_at IS NULL",
            (notification_status, notification_message, username))
    return get_user(username)


def delete_student(username):
    """Remove a student account (soft delete). Returns summary or None.

    Only student accounts can be removed this way (Admin accounts are
    never matched). The student disappears from the Admin's student
    list and can no longer log in (an already-open session is also
    rejected, because the session user is re-checked against the
    database). Past attempts and warning photo proof are kept, so
    Admin history still shows who attempted which quiz; re-creating
    the same user ID restores the account. Removing an unknown or
    already-removed student returns None.
    """
    with _connect() as conn:
        row = conn.execute(
            "SELECT username, display_name FROM users"
            " WHERE username = ? COLLATE NOCASE AND role = 'student'"
            " AND deleted_at IS NULL", (username,)).fetchone()
        if not row:
            return None
        attempts = conn.execute(
            "SELECT COUNT(*) AS n FROM attempts"
            " WHERE student = ? COLLATE NOCASE",
            (row["username"],)).fetchone()["n"]
        warnings = conn.execute(
            "SELECT COUNT(*) AS n FROM warning_events"
            " WHERE student = ? COLLATE NOCASE",
            (row["username"],)).fetchone()["n"]
        conn.execute(
            "UPDATE users SET deleted_at = ? WHERE username = ?",
            (datetime.now(timezone.utc).isoformat(), row["username"]))
    return {"username": row["username"],
            "display_name": row["display_name"],
            "attempts_kept": attempts, "warnings_kept": warnings}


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


def parse_schedule_time(value):
    """Parse an ISO 8601 date/time to an aware UTC datetime or None.

    Accepts a trailing Z and explicit offsets; a value without an
    offset is treated as UTC. Raises ValueError on bad input.
    """
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    text = str(value).strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def normalize_schedule_time(value):
    parsed = parse_schedule_time(value)
    return parsed.isoformat() if parsed else None


def quiz_schedule_status(quiz, now=None):
    """upcoming | live | ended | open (no window set)."""
    starts = parse_schedule_time(quiz.get("starts_at"))
    ends = parse_schedule_time(quiz.get("ends_at"))
    if not starts and not ends:
        return "open"
    now = now or datetime.now(timezone.utc)
    if starts and now < starts:
        return "upcoming"
    if ends and now > ends:
        return "ended"
    return "live"


def parse_cohort_values(value):
    """Parse selected Branches/Classes into a clean list.

    Accepts a list (checklist dropdown) or a comma/semicolon-separated
    string (older single-value quizzes). Empty or an "All ..." option
    means every student, represented by an empty list.
    """
    if value is None:
        return []
    items = value if isinstance(value, (list, tuple, set)) else [value]
    values, seen = [], set()
    for item in items:
        for part in str(item or "").replace(";", ",").split(","):
            part = part.strip()[:60]
            if not part:
                continue
            if part.lower() in ("all", "all branches", "all classes"):
                return []
            if part.lower() not in seen:
                seen.add(part.lower()); values.append(part)
    return values[:20]


def normalize_cohort(value):
    """Store checklist selections as comma-separated text; None = all."""
    values = parse_cohort_values(value)
    return ", ".join(values) if values else None


PROCTOR_OPTIONS = ("camera", "microphone", "phone_detection",
                   "second_person", "no_face", "look_away", "low_light",
                   "loud_audio", "tab_switch", "multiple_tabs",
                   "fullscreen", "copy_paste", "screenshot", "headphones")


def normalize_proctor_options(value):
    """Clean an Admin proctoring checklist selection.

    None (not sent / legacy quiz) means every check on. Detection
    checks imply the camera and loud-audio implies the microphone,
    so those are added automatically. Unknown values are dropped.
    An explicitly empty list stays empty (caller validates).
    """
    if value is None:
        return list(PROCTOR_OPTIONS)
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            value = [v.strip() for v in value.split(",")]
    selected = [o for o in PROCTOR_OPTIONS if o in (value or [])]
    if any(o in selected for o in
           ("phone_detection", "second_person", "no_face",
            "look_away", "low_light")) \
            and "camera" not in selected:
        selected.insert(0, "camera")
    if "loud_audio" in selected and "microphone" not in selected:
        selected.insert(1 if "camera" in selected else 0, "microphone")
    return selected


def save_quiz(difficulty, questions, title=None, created_by=None,
              timer_per_question=0, proctored=True, branch=None,
              class_name=None, starts_at=None, ends_at=None,
              allow_previous=False, per_question_timer=None, proctor_options=None):
    quiz_id = uuid.uuid4().hex[:12]
    with _connect() as conn:
        access_code = _new_access_code(conn)
        conn.execute(
            "INSERT INTO quizzes (id, difficulty, questions, created_at, title,"
            " created_by, timer_per_question, proctored, access_code,"
            " branch, class_name, starts_at, ends_at, allow_previous,"
            " per_question_timer, proctor_options)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (quiz_id, difficulty, json.dumps(questions),
             datetime.now(timezone.utc).isoformat(),
             title or f"Quiz ({difficulty.title()})", created_by,
             int(timer_per_question or 0), 1 if proctored else 0, access_code,
             normalize_cohort(branch), normalize_cohort(class_name),
             normalize_schedule_time(starts_at),
             normalize_schedule_time(ends_at),
             1 if allow_previous else 0,
             (1 if int(timer_per_question or 0) > 0 else 0)
             if per_question_timer is None
             else (1 if per_question_timer else 0),
             json.dumps(normalize_proctor_options(proctor_options))),
        )
    return quiz_id


# Columns a quiz summary needs. The questions JSON itself is NOT
# selected for lists/meta: json_array_length counts in SQLite, so a
# 50-quiz list stays a few KB instead of shipping every question.
_QUIZ_META_COLUMNS = (
    "id, title, difficulty, timer_per_question, proctored,"
    " allow_previous, per_question_timer, branch, class_name,"
    " starts_at, ends_at, created_by, created_at, access_code, proctor_options,"
    " json_array_length(questions) AS question_count")


def _quiz_summary(row, include_access_code=False):
    # question_count comes from SQL when available; fall back to
    # parsing once (never twice) for rows selected with questions.
    keys = row.keys()
    count = row["question_count"] if "question_count" in keys else None
    if count is None:
        count = len(json.loads(row["questions"]))
    summary = {
        "quiz_id": row["id"],
        "title": row["title"] or f"Quiz ({(row['difficulty'] or 'medium').title()})",
        "difficulty": row["difficulty"],
        "question_count": count,
        "timer_per_question": row["timer_per_question"] or 0,
        "total_time_seconds": (row["timer_per_question"] or 0) * count,
        "proctored": bool(row["proctored"]),
        "proctor_options": normalize_proctor_options(
            row["proctor_options"]
            if "proctor_options" in keys else None),
        "allow_previous": bool(row["allow_previous"]),
        "per_question_timer": bool(row["per_question_timer"])
        if row["per_question_timer"] is not None
        else bool(row["timer_per_question"]),
        "branch": normalize_cohort(row["branch"]),
        "branches": parse_cohort_values(row["branch"]),
        "class_name": normalize_cohort(row["class_name"]),
        "classes": parse_cohort_values(row["class_name"]),
        "starts_at": row["starts_at"], "ends_at": row["ends_at"],
        "created_by": row["created_by"],
        "created_at": row["created_at"],
    }
    summary["schedule_status"] = quiz_schedule_status(summary)
    summary["is_open"] = summary["schedule_status"] in ("open", "live")
    # Set True when a per-student reschedule overrides this quiz's
    # global schedule/cohort for the viewing student.
    summary["rescheduled_for_you"] = False
    # The access code is Admin-only: it is never sent to students, who
    # must receive it from the Admin and type it in to start the quiz.
    if include_access_code:
        summary["access_code"] = row["access_code"]
    return summary


def quiz_visible_to(quiz, branch, class_name):
    """Visible if student's Branch/Class matches ANY selected value.
    Empty selection (All Branches/All Classes) means all students."""
    def _match(scheduled, student_value):
        selected = parse_cohort_values(scheduled)
        return (not selected or str(student_value or "").strip().lower()
                in {value.lower() for value in selected})
    return (_match(quiz.get("branches") or quiz.get("branch"), branch)
            and _match(quiz.get("classes") or quiz.get("class_name"),
                       class_name))


class AccessCodeTakenError(Exception):
    """Edited access code already belongs to another quiz."""


def update_quiz(quiz_id, title, difficulty, timer_per_question,
                per_question_timer, proctored, allow_previous,
                branch, class_name, starts_at, ends_at,
                access_code=None, regenerate_access_code=False,
                proctor_options=None):
    """Admin edits a published quiz's settings (not its questions).

    Title, difficulty label, timer, proctored/previous options,
    Branch/Class targeting, schedule window and access code can be
    changed; already-submitted attempts are untouched. Returns the
    updated summary (with access code) or None if not found/deleted.
    Raises AccessCodeTakenError for a code used by another quiz.
    """
    with _connect() as conn:
        row = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS} FROM quizzes"
            " WHERE id = ? AND deleted_at IS NULL", (quiz_id,)).fetchone()
        if not row:
            return None
        if regenerate_access_code:
            code = _new_access_code(conn)
        elif access_code:
            code = normalize_access_code(access_code)
            clash = conn.execute(
                "SELECT 1 FROM quizzes WHERE access_code = ? AND id != ?",
                (code, quiz_id)).fetchone()
            if clash:
                raise AccessCodeTakenError(code)
        else:
            code = row["access_code"]
        timer = max(0, min(600, int(timer_per_question or 0)))
        if not per_question_timer:
            timer = 0
        conn.execute(
            "UPDATE quizzes SET title = ?, difficulty = ?,"
            " timer_per_question = ?, per_question_timer = ?,"
            " proctored = ?, allow_previous = ?, branch = ?,"
            " class_name = ?, starts_at = ?, ends_at = ?,"
            " access_code = ?, proctor_options = ? WHERE id = ?",
            (title, difficulty, timer,
             1 if per_question_timer else 0,
             1 if proctored else 0, 1 if allow_previous else 0,
             normalize_cohort(branch), normalize_cohort(class_name),
             normalize_schedule_time(starts_at),
             normalize_schedule_time(ends_at), code,
             json.dumps(normalize_proctor_options(proctor_options))
             if proctor_options is not None
             else row["proctor_options"], quiz_id))
        row = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS} FROM quizzes WHERE id = ?",
            (quiz_id,)).fetchone()
    with _quiz_cache_lock:
        _quiz_cache.pop(quiz_id, None)
    return _quiz_summary(row, include_access_code=True)


def _schedule_summary(row):
    if not row:
        return None
    return {
        "quiz_id": row["quiz_id"], "student": row["student"],
        "starts_at": row["starts_at"], "ends_at": row["ends_at"],
        "schedule_status": quiz_schedule_status(
            {"starts_at": row["starts_at"], "ends_at": row["ends_at"]}),
        "created_by": row["created_by"],
        "created_at": row["created_at"], "updated_at": row["updated_at"],
    }


def get_student_schedule(quiz_id, student):
    if not student:
        return None
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM quiz_student_schedules WHERE quiz_id = ?"
            " AND student = ? COLLATE NOCASE",
            (quiz_id, student)).fetchone()
    return _schedule_summary(row)


def list_student_schedules(quiz_id):
    with _connect() as conn:
        rows = conn.execute(
            "SELECT s.*, u.display_name AS student_name"
            " FROM quiz_student_schedules s"
            " LEFT JOIN users u ON u.username = s.student COLLATE NOCASE"
            " WHERE s.quiz_id = ? ORDER BY s.updated_at DESC",
            (quiz_id,)).fetchall()
    out = []
    for row in rows:
        item = _schedule_summary(row)
        item["student_name"] = row["student_name"]
        out.append(item)
    return out


def reschedule_quiz_for_student(quiz_id, student, starts_at, ends_at,
                                allow_retake=False, created_by=None):
    """Give one student a personal window for a quiz.

    Overrides the global schedule and Branch/Class targeting for
    that student only. With allow_retake, their previous attempt(s)
    are marked reset (kept in Admin history, no longer counting as
    the one attempt) so they can attempt once again. Returns
    (schedule, attempts_reset) or None if the quiz is gone.
    """
    now = datetime.now(timezone.utc).isoformat()
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        quiz = conn.execute(
            "SELECT id FROM quizzes WHERE id = ? AND deleted_at IS NULL",
            (quiz_id,)).fetchone()
        if not quiz:
            conn.rollback()
            return None
        conn.execute(
            "INSERT INTO quiz_student_schedules"
            " (quiz_id, student, starts_at, ends_at, created_by,"
            "  created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(quiz_id, student COLLATE NOCASE) DO UPDATE SET"
            " starts_at = excluded.starts_at, ends_at = excluded.ends_at,"
            " created_by = excluded.created_by,"
            " updated_at = excluded.updated_at",
            (quiz_id, student, normalize_schedule_time(starts_at),
             normalize_schedule_time(ends_at), created_by, now, now))
        attempts_reset = 0
        if allow_retake:
            cur = conn.execute(
                "UPDATE attempts SET reset_at = ? WHERE quiz_id = ?"
                " AND student = ? COLLATE NOCASE AND reset_at IS NULL",
                (now, quiz_id, student))
            attempts_reset = cur.rowcount
        row = conn.execute(
            "SELECT * FROM quiz_student_schedules WHERE quiz_id = ?"
            " AND student = ? COLLATE NOCASE",
            (quiz_id, student)).fetchone()
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
    return _schedule_summary(row), attempts_reset


def delete_student_schedule(quiz_id, student):
    with _connect() as conn:
        cur = conn.execute(
            "DELETE FROM quiz_student_schedules WHERE quiz_id = ?"
            " AND student = ? COLLATE NOCASE", (quiz_id, student))
    return cur.rowcount > 0


def apply_student_schedule(quiz, schedule):
    """Override a quiz summary with a student's personal window."""
    if not schedule:
        return quiz
    quiz = dict(quiz)
    quiz["starts_at"] = schedule["starts_at"]
    quiz["ends_at"] = schedule["ends_at"]
    quiz["schedule_status"] = quiz_schedule_status(quiz)
    quiz["is_open"] = quiz["schedule_status"] in ("open", "live")
    quiz["rescheduled_for_you"] = True
    return quiz


def _attempt_summary(row):
    if not row:
        return None
    return {
        "attempt_id": row["id"],
        "quiz_id": row["quiz_id"],
        "submitted": True,
        "submitted_at": row["created_at"],
        "score": row["score"],
        "correct": row["correct"],
        "total": row["total"],
    }


def get_student_attempt(quiz_id, student):
    """This student's submitted attempt for a quiz, or None.

    One attempt only: the earliest attempt counts, so a student who
    submitted before this rule existed is still shown as submitted.
    The student match is case-insensitive (PRN case may differ).
    """
    if not student:
        return None
    with _connect() as conn:
        row = conn.execute(
            "SELECT id, quiz_id, score, correct, total, created_at"
            " FROM attempts WHERE quiz_id = ?"
            " AND student = ? COLLATE NOCASE AND reset_at IS NULL"
            " ORDER BY id ASC LIMIT 1",
            (quiz_id, student)).fetchone()
    return _attempt_summary(row)


def list_quizzes(limit=50, include_access_code=False, branch=None,
                 class_name=None, filter_for_student=False, student=None):
    with _connect() as conn:
        rows = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS} FROM quizzes"
            " WHERE deleted_at IS NULL"
            " ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
        # For a student, mark quizzes they have already submitted so
        # the list can show "Quiz Submitted" instead of Start Quiz.
        submitted = {}
        if student and rows:
            marks = ",".join("?" for _ in rows)
            for row in conn.execute(
                    "SELECT id, quiz_id, score, correct, total, created_at"
                    " FROM attempts WHERE student = ? COLLATE NOCASE"
                    " AND reset_at IS NULL"
                    f" AND quiz_id IN ({marks}) ORDER BY id ASC",
                    (student, *[r["id"] for r in rows])):
                submitted.setdefault(row["quiz_id"],
                                     _attempt_summary(row))
        # Per-student reschedules override schedule + cohort below.
        schedules = {}
        if student and rows:
            marks = ",".join("?" for _ in rows)
            for row in conn.execute(
                    "SELECT * FROM quiz_student_schedules"
                    " WHERE student = ? COLLATE NOCASE"
                    f" AND quiz_id IN ({marks})",
                    (student, *[r["id"] for r in rows])):
                schedules[row["quiz_id"]] = _schedule_summary(row)
    quizzes = [_quiz_summary(r, include_access_code) for r in rows]
    if student:
        quizzes = [apply_student_schedule(q, schedules.get(q["quiz_id"]))
                   for q in quizzes]
        for quiz in quizzes:
            attempt = submitted.get(quiz["quiz_id"])
            quiz["submitted"] = attempt is not None
            quiz["submitted_at"] = attempt["submitted_at"] if attempt else None
            quiz["attempt_id"] = attempt["attempt_id"] if attempt else None
    if filter_for_student:
        quizzes = [q for q in quizzes
                   if q.get("rescheduled_for_you")
                   or quiz_visible_to(q, branch, class_name)]
    return quizzes


def get_quiz(quiz_id, student=None):
    with _quiz_cache_lock:
        cached = _quiz_cache.get(quiz_id)
    if cached is not None:
        quiz = dict(cached)
        return apply_student_schedule(
            quiz, get_student_schedule(quiz_id, student))
    with _connect() as conn:
        row = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS}, questions FROM quizzes"
            " WHERE id = ? AND deleted_at IS NULL",
            (quiz_id,)).fetchone()
    if not row:
        return None
    quiz = _quiz_summary(row, include_access_code=True)
    quiz["id"] = row["id"]
    quiz["questions"] = json.loads(row["questions"])
    with _quiz_cache_lock:
        if len(_quiz_cache) >= _QUIZ_CACHE_MAX:
            _quiz_cache.clear()
        _quiz_cache[quiz_id] = quiz
    return apply_student_schedule(
        dict(quiz), get_student_schedule(quiz_id, student))


def get_quiz_meta(quiz_id, student=None):
    """Quiz summary + access code, WITHOUT loading the questions.

    For verify-code / warning reports, which run for every student
    but never need the question payload.
    """
    with _connect() as conn:
        row = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS} FROM quizzes"
            " WHERE id = ? AND deleted_at IS NULL",
            (quiz_id,)).fetchone()
    if not row:
        return None
    quiz = _quiz_summary(row, include_access_code=True)
    quiz["id"] = row["id"]
    return apply_student_schedule(
        quiz, get_student_schedule(quiz_id, student))


def delete_quiz(quiz_id):
    """Soft-delete a published quiz. Returns summary dict or None.

    The quiz is removed from the Admin/student lists and can no longer
    be verified, started or submitted. Past attempts are kept, so the
    Admin's attempt history (which joins the quiz title) stays intact.
    Deleting an already-deleted or unknown quiz returns None.
    """
    with _connect() as conn:
        row = conn.execute(
            f"SELECT {_QUIZ_META_COLUMNS} FROM quizzes"
            " WHERE id = ? AND deleted_at IS NULL",
            (quiz_id,)).fetchone()
        if not row:
            return None
        attempts = conn.execute(
            "SELECT COUNT(*) AS n FROM attempts WHERE quiz_id = ?",
            (quiz_id,)).fetchone()["n"]
        conn.execute(
            "UPDATE quizzes SET deleted_at = ? WHERE id = ?",
            (datetime.now(timezone.utc).isoformat(), quiz_id))
    with _quiz_cache_lock:
        _quiz_cache.pop(quiz_id, None)
    summary = _quiz_summary(row, include_access_code=True)
    summary["attempts_kept"] = attempts
    return summary


def save_attempt(quiz_id, result, time_taken_seconds, student=None,
                 warnings=0, auto_submitted=False):
    """Save a submission, enforcing one attempt per student per quiz.

    The check and insert run in one immediate transaction, so two
    simultaneous submits cannot both create an attempt. A second
    submit raises DuplicateAttemptError and saves nothing. (No unique
    index: databases from before this rule may already hold duplicate
    attempts, and creating the index would fail on them.)
    """
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if student:
            existing = conn.execute(
                "SELECT id, quiz_id, score, correct, total, created_at"
                " FROM attempts WHERE quiz_id = ?"
                " AND student = ? COLLATE NOCASE AND reset_at IS NULL"
                " ORDER BY id ASC LIMIT 1",
                (quiz_id, student)).fetchone()
            if existing:
                raise DuplicateAttemptError(_attempt_summary(existing))
        cur = conn.execute(
            "INSERT INTO attempts (quiz_id, score, correct, total,"
            " time_taken_seconds, created_at, student, warnings, auto_submitted)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (quiz_id, result["percentage"], result["correct"], result["total"],
             int(time_taken_seconds or 0), datetime.now(timezone.utc).isoformat(),
             student, max(0, min(3, int(warnings or 0))),
             1 if auto_submitted else 0),
        )
        attempt_id = cur.lastrowid
        # Link this attempt's warning photo-proof events to it.
        conn.execute(
            "UPDATE warning_events SET attempt_id = ?"
            " WHERE quiz_id = ? AND student = ? AND attempt_id IS NULL",
            (attempt_id, quiz_id, student))
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
    return attempt_id


def save_warning_event(quiz_id, student, warning_type, reason, photo=None):
    """Store one invalid-activity warning with its photo proof.

    Returns the event id, or None if this student already has very many
    events for the quiz (abuse guard; a real attempt auto-submits at 3).
    """
    with _connect() as conn:
        count = conn.execute(
            "SELECT COUNT(*) AS n FROM warning_events"
            " WHERE quiz_id = ? AND student = ? AND attempt_id IS NULL",
            (quiz_id, student)).fetchone()["n"]
        if count >= 30:
            return None
        cur = conn.execute(
            "INSERT INTO warning_events (quiz_id, student, warning_type,"
            " reason, photo, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (quiz_id, student, warning_type, reason, photo,
             datetime.now(timezone.utc).isoformat()))
    return cur.lastrowid


def list_warning_events(limit=50, student=None):
    """Warning events with photo proof (Admin review)."""
    query = ("SELECT warning_events.id, warning_events.quiz_id,"
             " warning_events.student, warning_events.warning_type,"
             " warning_events.reason, warning_events.photo,"
             " warning_events.attempt_id, warning_events.created_at,"
             " quizzes.title AS quiz_title,"
             " users.display_name AS student_name"
             " FROM warning_events"
             " LEFT JOIN quizzes ON quizzes.id = warning_events.quiz_id"
             " LEFT JOIN users ON users.username = warning_events.student"
             " COLLATE NOCASE")
    params = []
    if student:
        query += " WHERE warning_events.student = ? COLLATE NOCASE"
        params.append(student)
    query += " ORDER BY warning_events.id DESC LIMIT ?"
    params.append(limit)
    with _connect() as conn:
        rows = conn.execute(query, params).fetchall()
    events = []
    for r in rows:
        e = dict(r)
        e["quiz_title"] = e["quiz_title"] or "Quiz"
        e["has_photo"] = bool(e["photo"])
        events.append(e)
    return events


def delete_warning_event(warning_id):
    """Delete one warning photo-proof event. Returns True if deleted.

    Only the proof record (photo, type, time) is removed; the
    attempt's warning count and marks stay as submitted.
    """
    with _connect() as conn:
        cur = conn.execute(
            "DELETE FROM warning_events WHERE id = ?", (warning_id,))
    return cur.rowcount > 0


def delete_all_warning_events(student=None):
    """Delete all warning photo proof, or only one student's.

    Returns how many proof records were deleted. Attempts, marks and
    warning counts are not changed.
    """
    with _connect() as conn:
        if student:
            cur = conn.execute(
                "DELETE FROM warning_events"
                " WHERE student = ? COLLATE NOCASE", (student,))
        else:
            cur = conn.execute("DELETE FROM warning_events")
    return cur.rowcount


def notification_counts(since_warning_id=0):
    """Admin notification counts: pending account requests + new warnings.

    A warning is "new" when its id is greater than the last warning id
    the Admin has already seen in the Warning Proof panel (the browser
    remembers that id and sends it back on each poll).
    """
    try:
        since = max(0, int(since_warning_id or 0))
    except (TypeError, ValueError):
        since = 0
    with _connect() as conn:
        pending = conn.execute(
            "SELECT COUNT(*) AS n FROM users WHERE role = 'student'"
            " AND status = 'pending' AND deleted_at IS NULL"
        ).fetchone()["n"]
        row = conn.execute(
            "SELECT COUNT(*) AS total,"
            " COALESCE(MAX(id), 0) AS latest_id,"
            " SUM(CASE WHEN id > ? THEN 1 ELSE 0 END) AS new_count"
            " FROM warning_events", (since,)).fetchone()
    new_warnings = int(row["new_count"] or 0)
    return {
        "pending_requests": int(pending),
        "new_warnings": new_warnings,
        "total_warnings": int(row["total"] or 0),
        "latest_warning_id": int(row["latest_id"] or 0),
        "total": int(pending) + new_warnings,
    }


def recent_attempts(limit=10, student=None):
    # Join quiz + user so the Admin sees who attempted which quiz, when
    # it was submitted, the score and the proctoring warnings.
    query = ("SELECT attempts.id, attempts.quiz_id, attempts.score,"
             " attempts.correct,"
             " attempts.total, attempts.time_taken_seconds,"
             " attempts.created_at, attempts.student, attempts.warnings,"
             " attempts.auto_submitted, attempts.reset_at," 
             " quizzes.title AS quiz_title,"
             " users.display_name AS student_name"
             " FROM attempts"
             " LEFT JOIN quizzes ON quizzes.id = attempts.quiz_id"
             " LEFT JOIN users ON users.username = attempts.student COLLATE NOCASE")
    params = []
    if student:
        # Case-insensitive: PRN typed/stored in any case must still
        # show the student's submitted quizzes in My Previous Quizzes.
        query += " WHERE attempts.student = ? COLLATE NOCASE"
        params.append(student)
    query += " ORDER BY attempts.id DESC LIMIT ?"
    params.append(limit)
    with _connect() as conn:
        rows = conn.execute(query, params).fetchall()
    attempts = []
    for r in rows:
        a = dict(r)
        a["warnings"] = a["warnings"] or 0
        a["auto_submitted"] = bool(a["auto_submitted"])
        a["quiz_title"] = a["quiz_title"] or "Quiz"
        a["submitted_at"] = a["created_at"]
        # Marks obtained out of maximum marks, for history/detail views.
        a["marks"] = a["correct"]
        a["max_marks"] = a["total"]
        attempts.append(a)
    return attempts
