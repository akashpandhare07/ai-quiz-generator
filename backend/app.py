"""AI Quiz Generator from Notes - Backend API (Flask + SQLite).

Run:  python app.py
Then open http://127.0.0.1:5000  (the backend also serves the frontend)

Login panels (passwords stored hashed in SQLite; seed passwords come
from environment variables only - see database.py):
  Admin    primary Admin account (PRIMARY_ADMIN_PASSWORD env var)
  Students group members by PRN (CSE branch, TE class) and
           Admin-approved signups; no seeded demo student.

Roles:
  Admin    adds notes, analyzes them and generates/publishes quizzes.
           Each published quiz gets a unique access code (e.g. AB3D-EF7H)
           that only the Admin can see; the Admin shares it with students.
  Student  sees published quizzes, but must enter that quiz's access code
           before starting. A wrong code blocks the attempt. Each student
           gets ONE attempt per quiz: after submitting, the quiz shows
           "Quiz Submitted" and verify/start/submit are blocked (409).

API:
  GET  /api/health          service status (public)
  POST /api/login           {username, password, role} -> session login
  POST /api/forgot-password {identifier, role} -> email a 6-digit OTP
                            to the registered email (generic reply,
                            no account enumeration; admin + student)
  POST /api/reset-password  {identifier, role, code, new_password}
                            -> verify OTP (10 min, 5 guesses) and
                            set the new password; old sessions die
  POST /api/logout          end the session
  GET  /api/me              current logged-in user
  PUT  /api/admin/settings  {current_password, username, email,
                             new_password?} change own Admin
                             username/email/password (admin; current
                             password required)
  GET  /api/sample          sample notes (admin)
  POST /api/analyze         {notes} -> content analysis (admin)
  POST /api/extract-notes   multipart file -> notes text extracted
                            server-side from PDF/DOCX/PPTX/XLSX/ODT/
                            ODP/ODS/TXT/MD/CSV/HTML/RTF (admin)
  POST /api/generate        {notes, title, difficulty, count, shuffle,
                             timer_per_question and/or total_time_seconds,
                             proctored, branch, class_name,
                             starts_at, ends_at} -> published
                             (starts_at/ends_at: optional ISO 8601
                             schedule window; students can start only
                             inside it, enforced on the server)
                             quiz summary (admin)
  GET  /api/quizzes         published quizzes (admin sees access codes,
                             student never does)
  DELETE /api/quizzes/<id>  delete a published quiz (admin; removed from
                             student list, past attempts kept in history)
  POST /api/quizzes/<id>/start  {access_code} -> quiz questions, answers
                             hidden (student; wrong code is rejected)
  POST /api/submit          {quiz_id, answers, time_taken_seconds}
                            -> result + review (student)
  GET  /api/history         attempts (admin: all, student: own only)
  POST /api/signup          {name, username, email, password, branch,
                             class_name} -> pending
                            student account request for Admin approval
  POST /api/admin/students  create an approved student (admin)
  GET  /api/admin/students  all students + signup requests (admin)
  POST /api/admin/settings/send-otp  email OTP to registered Admin
                             email (current password required)
  POST /api/student/change-password/send-otp  email OTP to the
                             student's registered email (current
                             password required)
  POST /api/student/change-password  {current_password, new_password,
                             confirm_password, otp_code} student
                             changes own password (OTP required)
  PUT  /api/admin/students/<username>  edit student info; optional
                             new_password resets the student's password
                             (current password is hashed, never shown)
  DELETE /api/admin/students/<username>  remove a student account
                            (admin; login blocked, past attempts and
                            warning photo proof kept in history)
  POST /api/admin/signup-requests/<username>/approve|reject (admin)
  POST /api/quizzes/<id>/verify-code  check access code, quiz meta only
                            (student; questions need agree + start)
  POST /api/warnings        {quiz_id, warning_type, reason, photo}
                            invalid-activity warning + camera snapshot
                            proof, captured only when a warning occurs
                            (student, quiz must be unlocked)
  GET  /api/admin/warnings  warning photo proof list (admin)
  DELETE /api/admin/warnings/<id>  delete one warning proof (admin)
  DELETE /api/admin/warnings       delete all warning proof (admin;
                             ?student=<PRN> deletes only that student's)
  GET  /api/admin/notifications?since_warning_id=N
                            notification counts for the Admin bell:
                            pending account requests + warnings newer
                            than N (admin; polled by the browser)
  GET  /api/admin/students/<username>  one student: info, every quiz
                            attempted with marks, warning proof (admin)

Students may log in with their PRN/user ID or their email address;
the password is the same either way.
"""
import gzip
import os
import secrets
import threading
import time
import re
import smtplib
from email.message import EmailMessage
from functools import wraps

from flask import Flask, jsonify, request, send_from_directory, session

import database
from document_extract import ExtractError, extract_notes
from quiz_engine import SAMPLE_NOTES, analyze_notes, evaluate, generate_quiz

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# Absolute, normalised path so the frontend is found no matter which
# folder the server is started from (project root or backend/).
FRONTEND_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "frontend"))

app = Flask(__name__)
# SECURITY: never a known fallback secret - anyone who read the public
# source could forge an Admin session cookie. Without SECRET_KEY an
# ephemeral random key is generated (sessions end on restart).
app.secret_key = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
if not os.environ.get("SECRET_KEY"):
    print("WARNING: SECRET_KEY env var not set; using an ephemeral "
          "random key (logins will not survive a restart).")
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    # Secure cookie on the HTTPS host (Render sets RENDER_*); plain
    # http://127.0.0.1 local demo still works.
    SESSION_COOKIE_SECURE=bool(
        os.environ.get("SESSION_COOKIE_SECURE")
        or os.environ.get("RENDER_EXTERNAL_URL")),
    PERMANENT_SESSION_LIFETIME=12 * 60 * 60,
    # Reject absurd request bodies instead of tying up a worker
    # thread (largest legit body: a 10 MB notes document upload).
    MAX_CONTENT_LENGTH=11 * 1024 * 1024,
)
# Compact JSON: smaller payloads for 100-200 students on one instance.
app.json.compact = True
app.json.sort_keys = False
database.init_db()

# Fail loudly in the terminal if frontend assets are missing (for example
# an incomplete download), instead of silently serving an unstyled page.
for _asset in ("index.html", os.path.join("css", "style.css"),
               os.path.join("js", "app.js")):
    if not os.path.isfile(os.path.join(FRONTEND_DIR, _asset)):
        print(f"WARNING: frontend file missing: frontend/{_asset} "
              f"(looked in {FRONTEND_DIR})")


# ---- Rate limiting (in-memory; single free-hosting instance) ----------
# Keyed per account/IP so a whole class behind one college NAT is not
# locked out together. Failed logins and wrong access codes are the
# brute-force surfaces; signups are capped against request flooding.
_rate_lock = threading.Lock()
_rate_hits = {}


def _rate_limited(key, limit, window_seconds):
    """True if `key` already has `limit` hits inside the window."""
    now = time.monotonic()
    with _rate_lock:
        hits = [t for t in _rate_hits.get(key, [])
                if now - t < window_seconds]
        _rate_hits[key] = hits
        if len(_rate_hits) > 10000:  # bound memory under attack
            for stale in [k for k, v in _rate_hits.items() if not v]:
                del _rate_hits[stale]
        return len(hits) >= limit


def _rate_hit(key):
    with _rate_lock:
        _rate_hits.setdefault(key, []).append(time.monotonic())


def _rate_clear(key):
    with _rate_lock:
        _rate_hits.pop(key, None)


def _client_ip():
    return request.remote_addr or "unknown"


@app.before_request
def _csrf_origin_check():
    # CSRF defence for state-changing API calls: a browser always sends
    # Origin on cross-site POSTs; reject when it is not this site.
    # (Session cookie is also SameSite=Lax.) Non-browser clients that
    # send no Origin are unaffected.
    if request.method in ("POST", "PUT", "DELETE") \
            and request.path.startswith("/api/"):
        origin = request.headers.get("Origin")
        if origin:
            from urllib.parse import urlparse
            if urlparse(origin).netloc != request.host:
                return jsonify({"error": "Cross-site request blocked."}), 403
    return None


def current_user():
    user = session.get("user")
    if not isinstance(user, dict) or not user.get("username"):
        return None
    # Re-check the session against the database so an account the
    # Admin has removed (or that is no longer approved) cannot keep
    # using an already-open session.
    fresh = database.get_user(user["username"])
    if (not fresh or fresh.get("status") != "approved"
            or fresh.get("role") != user.get("role")
            # Password reset/change bumps session_version: sessions
            # opened with the old password are signed out.
            or (fresh.get("session_version") or 0)
            != (user.get("session_version") or 0)):
        session.clear()
        return None
    # Only touch the session when something actually changed, so
    # Flask does not re-issue the session cookie on every request.
    if session.get("user") != fresh:
        session["user"] = fresh
    return fresh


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
    # Caching: the HTML shell is always revalidated (so a deploy is
    # picked up immediately), but versioned JS/CSS (?v=N in
    # index.html) are immutable for a year - 200 students then
    # download app.js/style.css once, not on every visit, and the
    # free instance does not re-serve them all day. Bump ?v= when
    # a JS/CSS file changes.
    if request.path == "/":
        response.headers["Cache-Control"] = "no-cache"
    elif request.path.startswith(("/js/", "/css/")):
        if "v" in request.args:
            response.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable")
        else:
            response.headers["Cache-Control"] = "public, max-age=3600"
    elif request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    # No CORS headers: the frontend is same-origin, so no other site
    # needs (or gets) cross-origin access to this API.
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Permissions-Policy"] = (
        "camera=(self), microphone=(self), geolocation=()")
    # CSP: own JS/CSS only, plus the pinned jsDelivr proctoring models
    # (TensorFlow.js / COCO-SSD / BlazeFace load weights from Google
    # storage). Warning snapshots are data: URLs; camera preview blob:.
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        "script-src 'self' https://cdn.jsdelivr.net 'wasm-unsafe-eval'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; media-src 'self' blob:; "
        "connect-src 'self' https://cdn.jsdelivr.net https://storage.googleapis.com "
        "https://tfhub.dev https://www.kaggle.com; "
        "worker-src 'self' blob:; font-src 'self' data:; "
        "object-src 'none'; base-uri 'self'; form-action 'self'; "
        "frame-ancestors 'none'")
    if request.headers.get("X-Forwarded-Proto") == "https" \
            or request.is_secure:
        response.headers["Strict-Transport-Security"] = (
            "max-age=31536000; includeSubDomains")
    # Gzip text/JSON responses (app.js ~76 KB -> ~16 KB, quiz lists
    # and history shrink similarly). No extra dependency needed.
    if (response.status_code == 200
            and "gzip" in request.headers.get("Accept-Encoding", "")
            and response.mimetype in ("application/json", "text/html",
                                      "text/css", "text/javascript",
                                      "application/javascript")
            and "Content-Encoding" not in response.headers):
        # send_from_directory streams files (direct passthrough);
        # materialise the (small) body so it can be compressed.
        response.direct_passthrough = False
        body = response.get_data()
        if len(body) >= 1024:
            response.set_data(gzip.compress(body, compresslevel=6))
            response.headers["Content-Encoding"] = "gzip"
            response.headers["Content-Length"] = str(
                len(response.get_data()))
            response.headers.add("Vary", "Accept-Encoding")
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
        return jsonify({"error": "Please enter your email or PRN / user ID "
                        "and password."}), 400
    rate_key = f"login:{_client_ip()}:{username}"
    if _rate_limited(rate_key, 10, 300):
        return jsonify({"error": "Too many failed login attempts. "
                        "Please wait 5 minutes and try again."}), 429
    user = database.authenticate(username, password)
    if not user:
        _rate_hit(rate_key)
        return jsonify({"error": "Invalid email / PRN or password."}), 401
    _rate_clear(rate_key)
    if user.get("status") == "pending":
        return jsonify({"error": "Your account request is pending Admin "
                        "approval. You can log in after the Admin approves it."}), 403
    if user.get("status") == "rejected":
        return jsonify({"error": "Your account request was rejected by the "
                        "Admin. Please contact the Admin."}), 403
    if role in ("admin", "student") and user["role"] != role:
        return jsonify(
            {"error": f"This account is not a {role} account. "
                      f"Please use the {user['role'].title()} Login panel."}), 403
    session.clear()
    session.permanent = True
    session["user"] = user
    return jsonify({"user": user})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"status": "logged_out"})


@app.get("/api/me")
def me():
    return jsonify({"user": current_user()})


def _mask_email(email):
    local, _, domain = (email or "").partition("@")
    if not domain:
        return email or ""
    return (local[:1] + "***@" + domain) if local else "***@" + domain


def _deliver_settings_code_email(user, code, label):
    """Email a settings password-change OTP synchronously.

    The user is logged in and asked for it, so (unlike Forgot
    Password) delivery failure is reported honestly. Returns the
    _send_email status. Never logs the code.
    """
    return _send_email(
        user["email"],
        f"AI Quiz Generator: your {label} password change code",
        f"Hello {user['display_name'] or user['username']},\n\n"
        f"Your {label} password change code is: {code}\n\n"
        "Enter this code in Settings within 10 minutes to confirm "
        "changing your password. The code can be used only once.\n\n"
        "If you did not request this, ignore this email and do not "
        "share the code with anyone - your password has not been "
        "changed.\n")


def _send_settings_otp(role, purpose, label):
    """Shared Admin/Student Settings OTP sender.

    Current password is required first; the OTP goes only to the
    email already registered on the account (never to a newly typed
    address, so a hijacked session cannot redirect it).
    """
    user = current_user()
    data = request.get_json(silent=True) or {}
    current_password = data.get("current_password") or ""
    if not current_password:
        return jsonify({"error": "Please enter your current password "
                        "first, then request the OTP."}), 400
    rate_key = f"settings-otp-pw:{_client_ip()}:{user['username']}"
    if _rate_limited(rate_key, 10, 300):
        return jsonify({"error": "Too many incorrect current-password "
                        "attempts. Please wait 5 minutes and try "
                        "again."}), 429
    verified = database.authenticate(user["username"], current_password)
    if not verified or verified["role"] != role:
        _rate_hit(rate_key)
        return jsonify({"error": "Current password is incorrect."}), 403
    _rate_clear(rate_key)
    account = database.get_otp_account(user["username"])
    if not account or not account.get("email"):
        hint = ("Please save your email in Admin Settings first "
                "(username/email-only change), then request the OTP."
                if role == "admin" else
                "Please ask your Admin to add your email address "
                "(Student Accounts > Edit), then request the OTP.")
        return jsonify({"error": "No registered email is saved on "
                        "your account, so an OTP cannot be sent. "
                        + hint}), 400
    id_key = f"settings-otp:{_client_ip()}:{user['username'].lower()}"
    ip_key = f"settings-otp-ip:{_client_ip()}"
    if _rate_limited(id_key, 5, 3600) or _rate_limited(ip_key, 20, 3600):
        return jsonify({"error": "Too many OTP requests. Please wait "
                        "some time and try again."}), 429
    _rate_hit(id_key)
    _rate_hit(ip_key)
    code = f"{secrets.randbelow(900000) + 100000:06d}"
    database.create_password_reset_code(account["id"], code,
                                        purpose=purpose)
    status = _deliver_settings_code_email(account, code, label)
    if status != "sent":
        print(f"WARNING: settings OTP email not delivered ({status}). "
              "Check SMTP_* settings.")
        return jsonify({"error": "OTP email could not be sent. "
                        "Please check the server email (SMTP) "
                        "settings and try again."}), 502
    return jsonify({
        "message": f"OTP sent to your registered email "
                   f"{_mask_email(account['email'])}. It is valid for "
                   "10 minutes. Please also check the spam folder.",
        "email_masked": _mask_email(account["email"])})


@app.post("/api/admin/settings/send-otp")
@login_required("admin")
def admin_settings_send_otp():
    return _send_settings_otp("admin", "admin-settings", "Admin")


@app.post("/api/student/change-password/send-otp")
@login_required("student")
def student_change_password_send_otp():
    return _send_settings_otp("student", "student-settings", "Student")


@app.post("/api/student/change-password")
@login_required("student")
def student_change_password():
    """Student changes own password: current password + email OTP.

    (Admin resetting a student's password from Student Accounts
    does not need the student's OTP - that is a different endpoint.)
    """
    user = current_user()
    data = request.get_json(silent=True) or {}
    current_password = data.get("current_password") or ""
    new_password = data.get("new_password") or ""
    confirm = data.get("confirm_password")
    otp_code = re.sub(r"\D", "", str(data.get("otp_code") or ""))[:6]
    if not current_password:
        return jsonify({"error": "Please enter your current "
                        "password."}), 400
    if len(new_password) < 8:
        return jsonify({"error": "New password must be at least "
                        "8 characters."}), 400
    if confirm is not None and confirm != new_password:
        return jsonify({"error": "New password and confirm password "
                        "do not match."}), 400
    if new_password == current_password:
        return jsonify({"error": "New password must be different "
                        "from the current password."}), 400
    if len(otp_code) != 6:
        return jsonify({"error": "Please enter the 6-digit OTP sent "
                        "to your registered email. Click Send OTP "
                        "first if you have not received one."}), 400
    rate_key = f"student-settings:{_client_ip()}:{user['username']}"
    if _rate_limited(rate_key, 10, 600):
        return jsonify({"error": "Too many incorrect attempts. "
                        "Please wait 10 minutes and try again."}), 429
    try:
        updated = database.change_own_password(
            user["username"], "student", current_password,
            new_password, otp_code, "student-settings")
    except database.InvalidCurrentPasswordError:
        _rate_hit(rate_key)
        return jsonify({"error": "Current password is incorrect."}), 403
    except database.InvalidOtpError as exc:
        _rate_hit(rate_key)
        return jsonify({"error": str(exc)}), 400
    if not updated:
        session.clear()
        return jsonify({"error": "Account not found. Please log in "
                        "again."}), 404
    _rate_clear(rate_key)
    session["user"] = updated
    return jsonify({
        "user": updated,
        "message": "Password changed successfully. Use your new "
                   "password from your next login; other logins are "
                   "signed out."})


@app.put("/api/admin/settings")
@login_required("admin")
def admin_settings():
    """Admin changes their own username/email and optionally password.

    The current password is required (rate-limited like login), the
    new password is optional (blank = keep current), and changing
    the password additionally requires the OTP emailed to the
    registered Admin email (POST /api/admin/settings/send-otp).
    The session is updated so the Admin stays logged in.
    """
    user = current_user()
    data = request.get_json(silent=True) or {}
    current_password = data.get("current_password") or ""
    username = (data.get("username") or "").strip().lower()[:80]
    email = (data.get("email") or "").strip().lower()[:160]
    new_password = data.get("new_password") or ""
    if not current_password:
        return jsonify({"error": "Please enter your current password."}), 400
    if not re.fullmatch(r"[a-z0-9][a-z0-9._%+\-@]{2,79}", username):
        return jsonify({"error": "Username must be 3-80 characters: "
                        "letters, numbers, dot, underscore, hyphen or @."}), 400
    if not EMAIL_RE.match(email):
        return jsonify({"error": "Please enter a valid email address."}), 400
    if new_password and len(new_password) < 8:
        return jsonify({"error": "New password must be at least "
                        "8 characters."}), 400
    if new_password and new_password == current_password:
        return jsonify({"error": "New password must be different from "
                        "the current password."}), 400
    otp_code = re.sub(r"\D", "", str(data.get("otp_code") or ""))[:6]
    if new_password and len(otp_code) != 6:
        return jsonify({"error": "OTP is required to change your "
                        "password. Click Send OTP, then enter the "
                        "6-digit code sent to your registered "
                        "email."}), 400
    rate_key = f"admin-settings:{_client_ip()}:{user['username']}"
    if _rate_limited(rate_key, 10, 300):
        return jsonify({"error": "Too many incorrect current-password "
                        "attempts. Please wait 5 minutes and try again."}), 429
    try:
        updated = database.update_admin_account(
            user["username"], current_password, username, email,
            new_password or None, otp_code=otp_code or None)
    except database.InvalidCurrentPasswordError:
        _rate_hit(rate_key)
        return jsonify({"error": "Current password is incorrect."}), 403
    except database.InvalidOtpError as exc:
        _rate_hit(rate_key)
        return jsonify({"error": str(exc)}), 400
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 409
    if not updated:
        session.clear()
        return jsonify({"error": "Admin account not found. "
                        "Please log in again."}), 404
    _rate_clear(rate_key)
    session["user"] = updated
    return jsonify({
        "user": updated,
        "message": "Admin settings saved. From your next login, use "
                   f"username/email {updated['username']}"
                   + (" with your new password." if new_password
                      else " with your current password."),
    })



EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
CONTACT_RE = re.compile(r"^[+0-9][0-9\s\-()]{6,19}$")


def _validate_student_fields(data, email_required):
    name = (data.get("name") or data.get("display_name") or "").strip()[:120]
    username = (data.get("username") or "").strip()[:80]
    email = (data.get("email") or "").strip().lower()[:160]
    password = data.get("password") or ""
    if not name:
        return None, "Please enter the student's full name."
    if not username:
        return None, "Please enter a user ID (PRN)."
    if email_required and not email:
        return None, "Please enter your email address."
    if email and not EMAIL_RE.match(email):
        return None, "Please enter a valid email address."
    if len(password) < 8:
        return None, "Password must be at least 8 characters."
    contact_number = (data.get("contact_number")
                      or data.get("contact") or "").strip()[:25]
    if contact_number and not CONTACT_RE.match(contact_number):
        return None, "Please enter a valid contact number."
    branch = (data.get("branch") or "").strip()[:60]
    class_name = (data.get("class_name") or data.get("class") or "").strip()[:60]
    if not branch:
        return None, "Please select the student's branch."
    if not class_name:
        return None, "Please select the student's class."
    return {"name": name, "username": username, "email": email or None,
            "password": password, "branch": branch,
            "class_name": class_name,
            "contact_number": contact_number or None}, None


def _send_email(to_address, subject, body):
    """Send one email via the configured SMTP server.

    Returns "sent", "not_sent_smtp_not_configured" or "failed".
    Configure with SMTP_HOST, SMTP_PORT (default 587; on Render
    free hosting use Brevo's 2525 - 587 is blocked there),
    SMTP_USERNAME, SMTP_PASSWORD, SMTP_FROM (defaults to
    SMTP_USERNAME). Never logs the body (it may contain an OTP).
    """
    host = os.environ.get("SMTP_HOST")
    if not host or not to_address:
        return "not_sent_smtp_not_configured"
    try:
        mail = EmailMessage()
        mail["Subject"] = subject
        mail["From"] = (os.environ.get("SMTP_FROM")
                        or os.environ.get("SMTP_USERNAME", ""))
        mail["To"] = to_address
        mail.set_content(body)
        port = int(os.environ.get("SMTP_PORT", "587"))
        with smtplib.SMTP(host, port, timeout=15) as smtp:
            if os.environ.get("SMTP_USE_TLS", "1") != "0":
                smtp.starttls()
            if os.environ.get("SMTP_USERNAME"):
                smtp.login(os.environ["SMTP_USERNAME"],
                           os.environ.get("SMTP_PASSWORD", ""))
            smtp.send_message(mail)
    except Exception:
        return "failed"
    return "sent"


def send_status_email(student, approved):
    """Email the student about approval/rejection if SMTP is configured.

    Returns (notification_status, message). Never claims an email was
    sent when it was not: without SMTP settings the status is stored as
    not_sent_smtp_not_configured and shown to the Admin honestly.
    Configure with SMTP_HOST, SMTP_PORT (default 587), SMTP_USERNAME,
    SMTP_PASSWORD, SMTP_FROM (defaults to SMTP_USERNAME).
    """
    verdict = "approved" if approved else "not approved"
    subject = f"AI Quiz Generator: your account was {verdict}"
    body = (f"Hello {student['display_name']},\n\n"
            f"Your student account ({student['username']}) for the AI Quiz "
            f"Generator was {verdict} by the Admin.\n"
            + ("You can now log in on the Student Login panel.\n"
               if approved else
               "Please contact the Admin if you think this is a mistake.\n"))
    status = _send_email(student.get("email"), subject, body)
    if status == "not_sent_smtp_not_configured":
        return status, ("Email not sent: SMTP is not configured on "
                        "the server. Please inform the student directly.")
    if status == "failed":
        return status, ("Email could not be sent (SMTP error). "
                        "Please inform the student directly.")
    return "sent", f"Email sent to {student['email']}."


# ---- Forgot Password (Admin + Student, OTP to registered email) -------
_FORGOT_GENERIC = (
    "If an approved account with a registered email matches, a "
    "6-digit code has been sent to that email. The code is valid "
    "for 10 minutes. Please also check the spam folder.")


def _deliver_reset_code_email(user, code):
    """Email the OTP in a background thread.

    Background delivery keeps the response time the same whether or
    not the account exists (no enumeration by timing), and a slow
    SMTP server never hangs the request. Delivery failures are
    only logged server-side - telling the requester would reveal
    that the account exists.
    """
    def _send():
        status = _send_email(
            user["email"],
            "AI Quiz Generator: your password reset code",
            f"Hello {user['display_name'] or user['username']},\n\n"
            f"Your password reset code is: {code}\n\n"
            "Enter this code on the Forgot Password screen within "
            "10 minutes to set a new password. The code can be used "
            "only once.\n\n"
            "If you did not request this, ignore this email - your "
            "password has not been changed. Never share this code "
            "with anyone.\n")
        if status != "sent":
            print(f"WARNING: password reset email not delivered "
                  f"({status}). Check SMTP_* settings.")
    threading.Thread(target=_send, daemon=True).start()


@app.post("/api/forgot-password")
def forgot_password():
    data = request.get_json(silent=True) or {}
    identifier = (data.get("identifier") or data.get("username")
                  or data.get("email") or "").strip()[:160]
    role = (data.get("role") or "").strip().lower()
    if not identifier:
        return jsonify({"error": "Please enter your username / PRN "
                        "or registered email."}), 400
    # Rate limits key on the typed identifier + IP and apply whether
    # or not the account exists: max 5 codes/hour per identifier,
    # 20/hour per IP (email-bombing / probing protection).
    id_key = f"forgot:{_client_ip()}:{identifier.lower()}"
    ip_key = f"forgot-ip:{_client_ip()}"
    if _rate_limited(id_key, 5, 3600) or _rate_limited(ip_key, 20, 3600):
        return jsonify({"error": "Too many password reset requests. "
                        "Please wait some time and try again."}), 429
    _rate_hit(id_key)
    _rate_hit(ip_key)
    user = database.find_password_reset_user(
        identifier, role if role in ("admin", "student") else None)
    if user:
        code = f"{secrets.randbelow(900000) + 100000:06d}"
        database.create_password_reset_code(user["id"], code)
        _deliver_reset_code_email(user, code)
    # Identical reply for existing / non-existing / no-email /
    # pending / wrong-panel accounts: no account enumeration.
    return jsonify({"message": _FORGOT_GENERIC})


@app.post("/api/reset-password")
def reset_password():
    data = request.get_json(silent=True) or {}
    identifier = (data.get("identifier") or data.get("username")
                  or data.get("email") or "").strip()[:160]
    role = (data.get("role") or "").strip().lower()
    code = re.sub(r"\D", "", str(data.get("code") or ""))[:6]
    new_password = data.get("new_password") or data.get("password") or ""
    confirm = data.get("confirm_password")
    if not identifier:
        return jsonify({"error": "Please enter your username / PRN "
                        "or registered email."}), 400
    if len(code) != 6:
        return jsonify({"error": "Please enter the 6-digit code "
                        "sent to your registered email."}), 400
    if len(new_password) < 8:
        return jsonify({"error": "New password must be at least "
                        "8 characters."}), 400
    if confirm is not None and confirm != new_password:
        return jsonify({"error": "New password and confirm password "
                        "do not match."}), 400
    rate_key = f"reset:{_client_ip()}:{identifier.lower()}"
    if _rate_limited(rate_key, 10, 600):
        return jsonify({"error": "Too many incorrect code attempts. "
                        "Please wait 10 minutes and request a new "
                        "code."}), 429
    ok = database.reset_password_with_code(
        identifier, role if role in ("admin", "student") else None,
        code, new_password)
    if not ok:
        _rate_hit(rate_key)
        # Same message for wrong / expired / used code and for a
        # non-matching account.
        return jsonify({"error": "The code is invalid or has "
                        "expired. Please request a new code and try "
                        "again."}), 400
    _rate_clear(rate_key)
    session.clear()
    return jsonify({
        "message": "Password changed successfully. Please log in "
                   "with your new password."})


@app.post("/api/signup")
def signup():
    """New student account request: pending until the Admin approves."""
    rate_key = f"signup:{_client_ip()}"
    if _rate_limited(rate_key, 60, 3600):
        return jsonify({"error": "Too many account requests. "
                        "Please try again later."}), 429
    _rate_hit(rate_key)
    fields, error = _validate_student_fields(
        request.get_json(silent=True) or {}, email_required=True)
    if error:
        return jsonify({"error": error}), 400
    try:
        student = database.create_student(
            fields["username"], fields["password"], fields["name"],
            email=fields["email"], status="pending",
            branch=fields["branch"], class_name=fields["class_name"],
            contact_number=fields["contact_number"])
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 409
    return jsonify({
        "status": "pending",
        "message": "Account request sent to the Admin. You can log in "
                   "after the Admin approves your account. The approval "
                   "status will be sent to your email if email is "
                   "configured on the server.",
        "student": {k: student[k] for k in
                    ("username", "display_name", "email", "status",
                     "branch", "class_name", "contact_number")},
    }), 201


@app.post("/api/admin/students")
@login_required("admin")
def admin_create_student():
    fields, error = _validate_student_fields(
        request.get_json(silent=True) or {}, email_required=False)
    if error:
        return jsonify({"error": error}), 400
    try:
        student = database.create_student(
            fields["username"], fields["password"], fields["name"],
            email=fields["email"], status="approved",
            branch=fields["branch"], class_name=fields["class_name"],
            contact_number=fields["contact_number"])
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 409
    return jsonify({"student": student,
                    "message": f"Student account created for {student['display_name']} "
                               f"(user ID: {student['username']})."}), 201


@app.get("/api/admin/students")
@login_required("admin")
def admin_students():
    students = database.list_students()
    return jsonify({
        "students": students,
        "pending_requests": [s for s in students if s["status"] == "pending"],
    })


@app.get("/api/admin/notifications")
@login_required("admin")
def admin_notifications():
    """Counts for the Admin notification bell (polled by the browser).

    pending_requests: student account requests awaiting approval.
    new_warnings: warning events with id greater than the
    since_warning_id the Admin last saw in Warning Proof.
    """
    return jsonify(database.notification_counts(
        request.args.get("since_warning_id", 0)))


@app.put("/api/admin/students/<username>")
@login_required("admin")
def admin_update_student(username):
    """Admin edits a student's name, email, contact, branch and class.

    Optionally resets the student's password: new_password +
    confirm_new_password (both blank = keep the current password).
    The current password is stored only as a hash, so it is never
    shown anywhere; a reset signs the student out everywhere.
    """
    data = request.get_json(silent=True) or {}
    new_password = data.get("new_password") or ""
    confirm_password = data.get("confirm_new_password") or ""
    if new_password or confirm_password:
        if len(new_password) < 8:
            return jsonify({"error": "New password must be at least "
                            "8 characters."}), 400
        if new_password != confirm_password:
            return jsonify({"error": "New password and confirm password "
                            "do not match."}), 400
    # Reuse validation with a dummy password/username (not changed here).
    data = {**data, "username": username, "password": "unused-password"}
    fields, error = _validate_student_fields(data, email_required=False)
    if error:
        return jsonify({"error": error}), 400
    try:
        student = database.update_student(
            username, fields["name"], email=fields["email"],
            contact_number=fields["contact_number"],
            branch=fields["branch"], class_name=fields["class_name"],
            new_password=new_password or None)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 409
    if not student:
        return jsonify({"error": "Student not found."}), 404
    message = (f"Student updated: {student['display_name']} "
               f"(username: {student['username']}).")
    if new_password:
        message += (" Password changed - give the student the new "
                    "password; their existing logins are signed out.")
    return jsonify({"student": student, "message": message,
                    "password_changed": bool(new_password)})


@app.delete("/api/admin/students/<username>")
@login_required("admin")
def admin_delete_student(username):
    """Admin removes a student account.

    The student can no longer log in and disappears from the student
    list. Past attempts and warning photo proof are kept in history.
    Admin accounts cannot be removed through this endpoint.
    """
    deleted = database.delete_student(username)
    if not deleted:
        return jsonify({"error": "Student not found. The account may "
                        "already be removed."}), 404
    return jsonify({
        "status": "deleted",
        "username": deleted["username"],
        "display_name": deleted["display_name"],
        "attempts_kept": deleted["attempts_kept"],
        "warnings_kept": deleted["warnings_kept"],
        "message": f"Student removed: {deleted['display_name']} "
                   f"({deleted['username']}). They can no longer log in. "
                   f"Past attempts ({deleted['attempts_kept']}) and "
                   f"warning photo proof ({deleted['warnings_kept']}) "
                   f"are kept in history.",
    })


@app.post("/api/admin/signup-requests/<username>/approve")
@login_required("admin")
def admin_approve_student(username):
    return _decide_signup(username, approved=True)


@app.post("/api/admin/signup-requests/<username>/reject")
@login_required("admin")
def admin_reject_student(username):
    return _decide_signup(username, approved=False)


def _decide_signup(username, approved):
    student = database.set_student_status(
        username, "approved" if approved else "rejected")
    if not student:
        return jsonify({"error": "No pending account request found for "
                        "this user ID."}), 404
    status, message = send_status_email(student, approved)
    student = database.set_notification(username, status, message)
    verdict = "approved" if approved else "rejected"
    return jsonify({
        "student": student,
        "message": f"Account {verdict} for {student['display_name']} "
                   f"({student['username']}). {message}",
        "notification_status": status,
        "notification_message": message,
    })

@app.get("/api/sample")
@login_required("admin")
def sample():
    return jsonify({"notes": SAMPLE_NOTES})


MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB notes document


@app.errorhandler(413)
def _too_large(_error):
    return jsonify({"error": "File is too large (max 10 MB)."}), 413


@app.post("/api/extract-notes")
@login_required("admin")
def extract_notes_upload():
    """Admin uploads any document as notes; text is extracted here.

    The file is read in memory only (never saved), size/type checked,
    and the extracted text is returned for the Admin to review/edit
    in the notes box before generating - nothing is published yet.
    """
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return jsonify({"error": "Please choose a document file."}), 400
    user = current_user()
    key = f"extract:{user['username']}:{_client_ip()}"
    if _rate_limited(key, 30, 3600):
        return jsonify({"error": "Too many uploads. Please wait a "
                        "while and try again."}), 429
    _rate_hit(key)
    data = upload.stream.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        return jsonify({"error": "File is too large (max 10 MB)."}), 413
    try:
        result = extract_notes(upload.filename, data)
    except ExtractError as exc:
        return jsonify({"error": str(exc)}), 400
    result["filename"] = upload.filename.rsplit("/", 1)[-1][:120]
    return jsonify(result)


@app.post("/api/analyze")
@login_required("admin")
def analyze():
    notes = (request.get_json(silent=True) or {}).get("notes", "").strip()
    if len(notes) > 200_000:
        return jsonify({"error": "Notes are too long (max 200,000 "
                        "characters)."}), 400
    if not notes:
        return jsonify({"error": "Please provide notes to analyze."}), 400
    return jsonify(analyze_notes(notes))


def _proctor_options_from(data, proctored):
    """(options, error) from an Admin checklist payload."""
    if "proctor_options" not in data or data.get("proctor_options") is None:
        return database.normalize_proctor_options(None), None
    options = database.normalize_proctor_options(data.get("proctor_options"))
    if proctored and not options:
        return None, (jsonify({"error": "Select at least one proctoring "
                              "check, or turn Proctored Mode Off."}), 400)
    return options, None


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
    # Admin can set the time either as seconds per question or as the
    # total quiz time in seconds; total time = questions x per-question.
    # 0 means no timer. Seconds per question wins if both are sent.
    timer = None
    if data.get("timer_per_question") is not None:
        try:
            timer = int(data.get("timer_per_question"))
        except (TypeError, ValueError):
            timer = 0
    total_time = None
    if data.get("total_time_seconds") is not None:
        try:
            total_time = int(data.get("total_time_seconds"))
        except (TypeError, ValueError):
            total_time = 0
    title = (data.get("title") or "").strip()[:120] or None
    # Optional schedule window. The browser sends ISO 8601 (UTC);
    # blank means open at any time (the previous behaviour).
    try:
        starts_at = database.normalize_schedule_time(
            data.get("starts_at") or data.get("start_at"))
        ends_at = database.normalize_schedule_time(
            data.get("ends_at") or data.get("end_at"))
    except (ValueError, TypeError):
        return jsonify({"error": "Please enter a valid quiz start and "
                        "end date/time."}), 400
    if starts_at and ends_at and ends_at <= starts_at:
        return jsonify({"error": "Quiz end date/time must be after the "
                        "start date/time."}), 400
    if len(notes) > 200_000:
        return jsonify({"error": "Notes are too long (max 200,000 "
                        "characters)."}), 400
    if not notes:
        return jsonify({"error": "Please provide notes to generate a quiz."}), 400
    try:
        questions = generate_quiz(notes, difficulty, count, bool(data.get("shuffle", True)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    if timer is None:
        # Derive per-question time from the Admin's total quiz time,
        # using the number of questions actually generated.
        timer = round(total_time / max(1, len(questions))) if total_time else 0
    timer = max(0, min(600, timer))
    # Admin per-question timer On/Off: Off forces no timer even if a
    # seconds/total value was also sent.
    per_question_timer = data.get("per_question_timer")
    if per_question_timer is None:
        per_question_timer = timer > 0
    if not per_question_timer:
        timer = 0
    proctor_options, proctor_error = _proctor_options_from(
        data, bool(data.get("proctored", True)))
    if proctor_error:
        return proctor_error
    def _cohort(value):
        # Checklist dropdown sends a list; older clients send one string.
        # "All Branches"/"All Classes" (or empty) means everyone.
        return database.normalize_cohort(value)
    quiz_id = database.save_quiz(
        difficulty, questions, title=title,
        created_by=current_user()["username"],
        timer_per_question=timer,
        proctored=bool(data.get("proctored", True)),
        branch=_cohort(data.get("branches", data.get("branch"))),
        class_name=_cohort(data.get("classes",
                                    data.get("class_name") or data.get("class"))),
        starts_at=starts_at, ends_at=ends_at,
        allow_previous=bool(data.get("allow_previous", False)),
        per_question_timer=bool(per_question_timer),
        proctor_options=proctor_options,
    )
    # The quiz is now published for students. Answers stay on the server.
    # The access code is returned only here and in the Admin's quiz list,
    # so the Admin can share it with the intended students.
    quiz = database.get_quiz(quiz_id)
    return jsonify({k: quiz[k] for k in
                    ("quiz_id", "title", "difficulty", "question_count",
                     "timer_per_question", "total_time_seconds",
                     "proctored", "proctor_options", "allow_previous", "per_question_timer",
                     "created_at", "access_code",
                     "branch", "branches", "class_name", "classes",
                     "starts_at", "ends_at", "schedule_status",
                     "is_open", "rescheduled_for_you")})


@app.get("/api/quizzes")
@login_required("admin", "student")
def quizzes():
    # Only the Admin's list includes each quiz's access code.
    user = current_user()
    is_admin = user["role"] == "admin"
    # Students only see quizzes scheduled for their Branch + Class
    # (or for all students). Admin sees every quiz.
    return jsonify({"quizzes": database.list_quizzes(
        include_access_code=is_admin,
        branch=user.get("branch"), class_name=user.get("class_name"),
        filter_for_student=not is_admin,
        student=None if is_admin else user["username"])})


@app.delete("/api/quizzes/<quiz_id>")
@login_required("admin")
def delete_quiz(quiz_id):
    """Admin deletes a published quiz.

    It disappears from the student (and Admin) quiz list and can no
    longer be started or submitted. Past attempts are kept in history.
    """
    deleted = database.delete_quiz(quiz_id)
    if not deleted:
        return jsonify({"error": "Quiz not found. It may already be deleted."}), 404
    return jsonify({
        "status": "deleted",
        "quiz_id": deleted["quiz_id"],
        "title": deleted["title"],
        "attempts_kept": deleted["attempts_kept"],
        "message": f"Quiz deleted: {deleted['title']}. Students can no "
                   f"longer see or attempt it. Past attempts "
                   f"({deleted['attempts_kept']}) are kept in history.",
    })


@app.put("/api/quizzes/<quiz_id>")
@login_required("admin")
def edit_quiz(quiz_id):
    """Admin edits a published quiz's title/settings/schedule/code.

    Questions themselves are not changed (publish a new quiz for
    different questions) and submitted attempts are untouched.
    """
    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()[:120]
    if not title:
        return jsonify({"error": "Quiz title cannot be empty."}), 400
    difficulty = data.get("difficulty", "medium")
    if difficulty not in ("easy", "medium", "hard"):
        return jsonify({"error": "Difficulty must be easy, medium or hard."}), 400
    try:
        timer = int(data.get("timer_per_question") or 0)
    except (TypeError, ValueError):
        return jsonify({"error": "Seconds per question must be a number."}), 400
    if timer < 0 or timer > 600:
        return jsonify({"error": "Seconds per question must be between "
                        "0 and 600."}), 400
    try:
        starts_at = database.normalize_schedule_time(data.get("starts_at"))
        ends_at = database.normalize_schedule_time(data.get("ends_at"))
    except (ValueError, TypeError):
        return jsonify({"error": "Please enter a valid quiz start and "
                        "end date/time."}), 400
    if starts_at and ends_at and ends_at <= starts_at:
        return jsonify({"error": "Quiz end date/time must be after the "
                        "start date/time."}), 400
    regenerate = bool(data.get("regenerate_access_code"))
    access_code = None
    if not regenerate and data.get("access_code"):
        access_code = database.normalize_access_code(data["access_code"])
        if len(access_code) != 9 or not access_code.replace("-", "").isalnum():
            return jsonify({"error": "Access code must be 8 letters/"
                            "numbers, e.g. AB3D-EF7H."}), 400
    proctor_options, proctor_error = _proctor_options_from(
        data, bool(data.get("proctored", True)))
    if proctor_error:
        return proctor_error
    try:
        quiz = database.update_quiz(
            quiz_id, title=title, difficulty=difficulty,
            timer_per_question=timer,
            per_question_timer=bool(data.get("per_question_timer", timer > 0)),
            proctored=bool(data.get("proctored", True)),
            allow_previous=bool(data.get("allow_previous", False)),
            branch=data.get("branches", data.get("branch")),
            class_name=data.get("classes",
                                data.get("class_name") or data.get("class")),
            starts_at=starts_at, ends_at=ends_at,
            access_code=access_code,
            regenerate_access_code=regenerate,
            proctor_options=proctor_options)
    except database.AccessCodeTakenError:
        return jsonify({"error": "That access code is already used by "
                        "another quiz. Please choose a different code."}), 409
    if not quiz:
        return jsonify({"error": "Quiz not found. It may already be deleted."}), 404
    quiz["message"] = (f"Quiz updated: {quiz['title']}. "
                       f"Access code: {quiz['access_code']}")
    return jsonify(quiz)


@app.get("/api/admin/quizzes/<quiz_id>/reschedules")
@login_required("admin")
def quiz_reschedules(quiz_id):
    if not database.get_quiz_meta(quiz_id):
        return jsonify({"error": "Quiz not found."}), 404
    return jsonify({"reschedules": database.list_student_schedules(quiz_id)})


@app.post("/api/admin/quizzes/<quiz_id>/reschedule")
@login_required("admin")
def reschedule_quiz(quiz_id):
    """Reschedule a quiz for ONE student (personal window + retake).

    The personal window overrides the global schedule and the
    Branch/Class targeting for that student only. Blank start/end
    means open at any time for them. allow_retake resets their
    previous attempt (kept in Admin history, marked reset) so they
    can attempt once again.
    """
    data = request.get_json(silent=True) or {}
    student_id = (data.get("student") or "").strip()
    if not student_id:
        return jsonify({"error": "Please enter the student's username "
                        "(User ID / PRN)."}), 400
    student = database.get_user(student_id)
    if (not student or student["role"] != "student"
            or student.get("status") != "approved"):
        return jsonify({"error": "Approved student not found. Please "
                        "check the username (User ID / PRN)."}), 404
    try:
        starts_at = database.normalize_schedule_time(data.get("starts_at"))
        ends_at = database.normalize_schedule_time(data.get("ends_at"))
    except (ValueError, TypeError):
        return jsonify({"error": "Please enter a valid start and end "
                        "date/time."}), 400
    if starts_at and ends_at and ends_at <= starts_at:
        return jsonify({"error": "End date/time must be after the "
                        "start date/time."}), 400
    result = database.reschedule_quiz_for_student(
        quiz_id, student["username"], starts_at, ends_at,
        allow_retake=bool(data.get("allow_retake")),
        created_by=current_user()["username"])
    if not result:
        return jsonify({"error": "Quiz not found. It may already be deleted."}), 404
    schedule, attempts_reset = result
    name = student.get("display_name") or student["username"]
    message = f"Quiz rescheduled for {name} ({student['username']})."
    if attempts_reset:
        message += (f" Previous attempt reset ({attempts_reset}) - "
                    "they can attempt the quiz once again.")
    return jsonify({"status": "rescheduled", "schedule": schedule,
                    "attempts_reset": attempts_reset, "message": message})


@app.delete("/api/admin/quizzes/<quiz_id>/reschedule/<student>")
@login_required("admin")
def delete_quiz_reschedule(quiz_id, student):
    if not database.delete_student_schedule(quiz_id, student):
        return jsonify({"error": "Reschedule not found for that student."}), 404
    return jsonify({"status": "deleted",
                    "message": f"Reschedule removed for {student}. "
                               "The normal quiz schedule applies again."})


def _submitted_error(quiz):
    """409 if this student already submitted this quiz (one attempt)."""
    attempt = database.get_student_attempt(
        quiz["id"], current_user()["username"])
    if not attempt:
        return None
    return jsonify({
        "error": "Quiz Submitted. You have already submitted this quiz; "
                 "each student can attempt a quiz only once.",
        "submitted": True,
        "submitted_at": attempt["submitted_at"],
        "attempt_id": attempt["attempt_id"],
    }), 409


def _cohort_error(quiz):
    """403 if this quiz is scheduled for another Branch/Class."""
    user = current_user()
    if quiz.get("rescheduled_for_you"):
        return None
    if database.quiz_visible_to(quiz, user.get("branch"),
                                user.get("class_name")):
        return None
    branches = quiz.get("branches") or ([quiz["branch"]] if quiz.get("branch") else [])
    classes = quiz.get("classes") or ([quiz["class_name"]] if quiz.get("class_name") else [])
    target = " / ".join(x for x in (", ".join(branches),
                                     ", ".join(classes)) if x)
    return jsonify({"error": f"This quiz is scheduled for {target} "
                    "students only."}), 403


def _schedule_error(quiz):
    """403 if now is outside the quiz schedule window.

    Students can see scheduled/upcoming (and ended) quizzes in their
    list, but verify-code/start are blocked by the server until the
    window opens and after it closes. A quiz already started inside
    the window may still be submitted after the end time.
    """
    status = database.quiz_schedule_status(quiz)
    if status in ("open", "live"):
        return None
    if status == "upcoming":
        message = ("This quiz has not started yet. It is scheduled to "
                   f"start at {quiz.get('starts_at')}.")
    else:
        message = ("This quiz has ended. It was scheduled to end at "
                   f"{quiz.get('ends_at')}.")
    return jsonify({"error": message, "schedule_status": status,
                    "starts_at": quiz.get("starts_at"),
                    "ends_at": quiz.get("ends_at")}), 403


def _check_access_code(quiz):
    """Return (error_response, code); error_response is None if correct."""
    code = database.normalize_access_code(
        (request.get_json(silent=True) or {}).get("access_code"))
    if not code:
        return (jsonify({"error": "Please enter the quiz access code "
                         "given by your Admin."}), 400), code
    rate_key = f"code:{current_user()['username']}:{quiz.get('id')}"
    if _rate_limited(rate_key, 20, 600):
        return (jsonify({"error": "Too many incorrect access-code "
                         "attempts. Please wait 10 minutes."}), 429), code
    if code != database.normalize_access_code(quiz.get("access_code")):
        _rate_hit(rate_key)
        return (jsonify({"error": "Incorrect quiz access code. Please "
                         "check the code given by your Admin and try "
                         "again."}), 403), code
    return None, code


@app.post("/api/quizzes/<quiz_id>/verify-code")
@login_required("student")
def verify_quiz_code(quiz_id):
    """Check the access code and return quiz meta (no questions yet).

    The student then reads the proctoring instructions and must agree
    before /start returns the questions.
    """
    quiz = database.get_quiz_meta(quiz_id, student=current_user()["username"])
    if not quiz:
        return jsonify({"error": "Quiz not found. Please refresh the quiz list."}), 404
    cohort = _cohort_error(quiz)
    if cohort:
        return cohort
    submitted = _submitted_error(quiz)
    if submitted:
        return submitted
    schedule = _schedule_error(quiz)
    if schedule:
        return schedule
    error, _code = _check_access_code(quiz)
    if error:
        return error
    unlocked = session.get("unlocked_quizzes") or []
    if quiz_id not in unlocked:
        session["unlocked_quizzes"] = unlocked + [quiz_id]
    return jsonify({k: quiz[k] for k in
                    ("quiz_id", "title", "difficulty", "question_count",
                     "timer_per_question", "total_time_seconds",
                     "proctored", "proctor_options", "allow_previous", "per_question_timer",
                     "branch", "branches", "class_name", "classes",
                     "starts_at", "ends_at", "schedule_status",
                     "is_open", "rescheduled_for_you")})


@app.post("/api/quizzes/<quiz_id>/start")
@login_required("student")
def start_quiz(quiz_id):
    quiz = database.get_quiz(quiz_id, student=current_user()["username"])
    if not quiz:
        return jsonify({"error": "Quiz not found. Please refresh the quiz list."}), 404
    cohort = _cohort_error(quiz)
    if cohort:
        return cohort
    submitted = _submitted_error(quiz)
    if submitted:
        return submitted
    schedule = _schedule_error(quiz)
    if schedule:
        return schedule
    error, _code = _check_access_code(quiz)
    if error:
        return error
    if not (request.get_json(silent=True) or {}).get("agreed"):
        return jsonify({"error": "Please read the quiz instructions and "
                        "tick the agreement checkbox before starting."}), 400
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
        "total_time_seconds": quiz["total_time_seconds"],
        "proctored": quiz["proctored"],
        "proctor_options": quiz.get("proctor_options"),
        "allow_previous": quiz["allow_previous"],
        "per_question_timer": quiz["per_question_timer"],
        "branch": quiz["branch"], "branches": quiz["branches"],
        "class_name": quiz["class_name"], "classes": quiz["classes"],
        "starts_at": quiz["starts_at"], "ends_at": quiz["ends_at"],
        "schedule_status": quiz["schedule_status"],
        "is_open": quiz["is_open"],
        "rescheduled_for_you": quiz.get("rescheduled_for_you", False),
        "questions": [{"question": q["question"], "options": q["options"]}
                      for q in quiz["questions"]],
    })


@app.post("/api/submit")
@login_required("student")
def submit():
    data = request.get_json(silent=True) or {}
    quiz = database.get_quiz(data.get("quiz_id", ""),
                             student=current_user()["username"])
    if not quiz:
        return jsonify({"error": "Quiz not found. Please choose a quiz from the list."}), 404
    cohort = _cohort_error(quiz)
    if cohort:
        return cohort
    submitted = _submitted_error(quiz)
    if submitted:
        return submitted
    if quiz["id"] not in (session.get("unlocked_quizzes") or []):
        return jsonify(
            {"error": "Please enter the quiz access code before starting this quiz."}), 403
    result = evaluate(quiz["questions"], data.get("answers") or [])
    try:
        warnings = int(data.get("warnings") or 0)
    except (TypeError, ValueError):
        warnings = 0
    try:
        result["attempt_id"] = database.save_attempt(
            quiz["id"], result, data.get("time_taken_seconds"),
                              student=current_user()["username"],
                              warnings=warnings,
                              auto_submitted=bool(data.get("auto_submitted")))
    except database.DuplicateAttemptError:
        # A simultaneous second submit lost the race in save_attempt.
        return _submitted_error(quiz)
    result["submitted"] = True
    # The attempt is over: this quiz can no longer be submitted or
    # send warnings from this session.
    session["unlocked_quizzes"] = [
        q for q in (session.get("unlocked_quizzes") or [])
        if q != quiz["id"]]
    return jsonify(result)


# Snapshot proof is a small JPEG/PNG data URL captured in the browser
# only at the moment a warning is detected. Cap its size server-side.
_PHOTO_RE = re.compile(r"^data:image/(jpeg|png);base64,[A-Za-z0-9+/=]+$")
_MAX_PHOTO_CHARS = 250_000


@app.post("/api/warnings")
@login_required("student")
def report_warning():
    """Store an invalid-activity warning with camera photo proof."""
    data = request.get_json(silent=True) or {}
    quiz = database.get_quiz_meta(data.get("quiz_id", ""),
                                  student=current_user()["username"])
    if not quiz:
        return jsonify({"error": "Quiz not found."}), 404
    cohort = _cohort_error(quiz)
    if cohort:
        return cohort
    submitted = _submitted_error(quiz)
    if submitted:
        return submitted
    if quiz["id"] not in (session.get("unlocked_quizzes") or []):
        return jsonify({"error": "Please enter the quiz access code "
                        "before starting this quiz."}), 403
    warning_type = (data.get("warning_type") or "warning").strip()[:60]
    # Only checks the Admin selected for this quiz may warn; a
    # warning for an unselected check is rejected, not stored.
    option_for_type = {
        "phone": "phone_detection", "second-person": "second_person",
        "no-face": "no_face", "loud-audio": "loud_audio",
        "tab-switch": "tab_switch", "window-blur": "tab_switch",
        "fullscreen-exit": "fullscreen", "look-away": "look_away",
        "low-light": "low_light", "multiple-tabs": "multiple_tabs",
        "screenshot": "screenshot", "headphones": "headphones",
    }
    if warning_type.startswith("camera"):
        option_for_type[warning_type] = "camera"
    if warning_type.startswith("microphone"):
        option_for_type[warning_type] = "microphone"
    selected = quiz.get("proctor_options") or []
    if not quiz.get("proctored") or \
            option_for_type.get(warning_type) not in selected:
        return jsonify({"error": "That proctoring check is not "
                        "enabled for this quiz."}), 403
    reason = (data.get("reason") or warning_type).strip()[:200]
    photo = data.get("photo") or None
    if photo is not None and (not isinstance(photo, str)
                              or len(photo) > _MAX_PHOTO_CHARS
                              or not _PHOTO_RE.match(photo)):
        return jsonify({"error": "Invalid photo proof."}), 400
    event_id = database.save_warning_event(
        quiz["id"], current_user()["username"], warning_type, reason, photo)
    if event_id is None:
        return jsonify({"error": "Too many warning events for this quiz."}), 429
    return jsonify({"status": "recorded", "warning_id": event_id,
                    "has_photo": bool(photo)}), 201


@app.get("/api/admin/warnings")
@login_required("admin")
def admin_warnings():
    return jsonify({"warnings": database.list_warning_events(limit=50)})


@app.delete("/api/admin/warnings/<int:warning_id>")
@login_required("admin")
def admin_delete_warning(warning_id):
    """Delete one warning photo-proof record (Admin only).

    The student's attempt, marks and warning count stay unchanged;
    only the proof photo/record is removed.
    """
    if not database.delete_warning_event(warning_id):
        return jsonify({"error": "Warning proof not found. It may "
                        "already be deleted."}), 404
    return jsonify({
        "status": "deleted", "warning_id": warning_id,
        "message": "Warning proof deleted. The student's attempt, "
                   "marks and warning count are unchanged."})


@app.delete("/api/admin/warnings")
@login_required("admin")
def admin_delete_all_warnings():
    """Delete all warning photo proof (Admin only).

    With ?student=<PRN>, only that student's proof is deleted.
    Attempts, marks and warning counts stay unchanged.
    """
    student = (request.args.get("student") or "").strip() or None
    deleted = database.delete_all_warning_events(student=student)
    scope = f" for student {student}" if student else ""
    return jsonify({
        "status": "deleted", "deleted": deleted, "student": student,
        "message": f"Deleted {deleted} warning proof record(s){scope}. "
                   "Attempts, marks and warning counts are unchanged."})


@app.get("/api/admin/students/<username>")
@login_required("admin")
def admin_student_detail(username):
    """One student's info, every attempted quiz with marks, and proof."""
    student = database.get_user(username)
    if not student or student["role"] != "student":
        return jsonify({"error": "Student not found."}), 404
    return jsonify({
        "student": student,
        "attempts": database.recent_attempts(
            limit=50, student=student["username"]),
        "warnings": database.list_warning_events(
            limit=50, student=student["username"]),
    })


@app.get("/api/history")
@login_required("admin", "student")
def history():
    user = current_user()
    if user["role"] == "admin":
        return jsonify({"attempts": database.recent_attempts(limit=50)})
    return jsonify({"attempts": database.recent_attempts(
        limit=50, student=user["username"])})


if __name__ == "__main__":
    # Local: http://127.0.0.1:5000 ; hosted platforms set PORT.
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False)
