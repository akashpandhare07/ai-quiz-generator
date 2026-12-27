// Frontend logic: talks to the backend REST API. Answers are never
// received by the browser; evaluation is done by the server.
// Served over http/https (local Flask or live hosting such as Render):
// always call the same origin, whatever the port. Only a file:// page
// needs to point at the local backend explicitly.
const API = location.protocol.startsWith("http")
  ? "" : "http://127.0.0.1:5000";
const $ = (id) => document.getElementById(id);
let difficulty = "medium", quiz = null, current = 0, answers = [];
let timerId = null, secondsLeft = 0, startedAt = 0, lastResult = null;
let questionSecondsLeft = [], lastTickAt = 0;
let currentUser = null, loginRole = "admin", pendingQuiz = null;
let quizSettings = { timer_per_question: 0, proctored: true };
const esc = (t) => String(t ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---- Proctored mode -------------------------------------------------------
// Live camera/microphone preview only: nothing is recorded or uploaded.
const MAX_WARNINGS = 3;
const proctor = {
  enabled: false, active: false, warnings: 0, away: false,
  stream: null, audioCtx: null, micTimer: null, autoSubmitted: false,
  detectTimer: null, detecting: false, faceDetector: null, cocoModel: null,
  // A clearly detected mobile phone warns on the first check; a second
  // person needs 2 checks and no-face needs 3 (brief look-downs are OK).
  tracker: window.ProctorDetection
    ? new window.ProctorDetection.IssueTracker({
        requiredStreak: 2, cooldownMs: 15000,
        requiredStreaks: { phone: 1, "second-person": 2, "no-face": 3 },
        cooldowns: { phone: 10000 },
      })
    : null,
  loudMonitor: window.ProctorDetection
    ? new window.ProctorDetection.LoudAudioMonitor(
        { threshold: 0.2, sustainedMs: 2000, cooldownMs: 15000 })
    : null,
};

function updateProctorUI() {
  $("warningCount").textContent = `Warnings: ${proctor.warnings} / ${MAX_WARNINGS}`;
}
function showProctorNotice(msg) {
  $("proctorWarning").textContent = msg;
  $("proctorWarning").classList.remove("hidden");
}
function addWarning(reason) {
  if (!proctor.active) return;
  proctor.warnings++;
  updateProctorUI();
  if (proctor.warnings >= MAX_WARNINGS) {
    proctor.autoSubmitted = true;
    showProctorNotice(`Warning ${proctor.warnings}/${MAX_WARNINGS}: ${reason}. ` +
      "Maximum warnings reached. Your quiz is being auto-submitted.");
    submitQuiz();
  } else {
    showProctorNotice(`Warning ${proctor.warnings}/${MAX_WARNINGS}: ${reason}. ` +
      `The quiz will auto-submit at ${MAX_WARNINGS} warnings.`);
  }
}
function blockAction(e) {
  if (!proctor.active) return;
  e.preventDefault();
  showProctorNotice("Copy, paste and right-click are disabled in Proctored Mode.");
}
document.addEventListener("contextmenu", blockAction);
document.addEventListener("copy", blockAction);
document.addEventListener("cut", blockAction);
document.addEventListener("paste", blockAction);
document.addEventListener("keydown", (e) => {
  if (!proctor.active) return;
  if ((e.ctrlKey || e.metaKey) && ["c", "v", "x", "u", "p"].includes(e.key.toLowerCase())) {
    blockAction(e);
  }
});
document.addEventListener("visibilitychange", () => {
  if (!proctor.active) return;
  if (document.hidden) {
    if (!proctor.away) { proctor.away = true; addWarning("Tab switch detected"); }
  } else {
    proctor.away = false;
  }
});
window.addEventListener("blur", () => {
  if (!proctor.active || proctor.away) return;
  proctor.away = true;
  addWarning("Quiz window lost focus");
});
window.addEventListener("focus", () => { proctor.away = false; });
document.addEventListener("fullscreenchange", () => {
  if (!proctor.active) return;
  if (!document.fullscreenElement) addWarning("Fullscreen was exited");
});

async function startCameraMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $("cameraStatus").textContent = "Camera: not available in this browser";
    $("micStatus").textContent = "Microphone: not available in this browser";
    $("detectionStatus").textContent = "AI proctoring: no camera, detection off";
    addWarning("Camera and microphone are not available");
    return;
  }
  try {
    proctor.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch {
    $("cameraStatus").textContent = "Camera: access denied / off";
    $("micStatus").textContent = "Microphone: access denied / off";
    $("detectionStatus").textContent = "AI proctoring: no camera, detection off";
    addWarning("Camera/microphone access was denied or the devices are off");
    return;
  }
  if (!proctor.active) { stopCameraMic(); return; }
  const video = $("cameraPreview");
  video.srcObject = proctor.stream;
  const vTrack = proctor.stream.getVideoTracks()[0];
  const aTrack = proctor.stream.getAudioTracks()[0];
  $("cameraStatus").textContent = vTrack ? "Camera: On" : "Camera: not found";
  $("micStatus").textContent = aTrack ? "Microphone: On" : "Microphone: not found";
  if (!vTrack) addWarning("Camera was not found");
  if (!aTrack) addWarning("Microphone was not found");
  if (vTrack) {
    vTrack.onended = () => { $("cameraStatus").textContent = "Camera: Off"; addWarning("Camera was turned off"); };
    vTrack.onmute = () => { $("cameraStatus").textContent = "Camera: Off"; addWarning("Camera was turned off"); };
    vTrack.onunmute = () => { $("cameraStatus").textContent = "Camera: On"; };
  }
  if (aTrack) {
    aTrack.onended = () => { $("micStatus").textContent = "Microphone: Off"; addWarning("Microphone was turned off"); };
    aTrack.onmute = () => { $("micStatus").textContent = "Microphone: Off"; addWarning("Microphone was turned off"); };
    aTrack.onunmute = () => { $("micStatus").textContent = "Microphone: On"; };
    startMicLevel(proctor.stream);
  }
  if (vTrack) setupDetection();
  else $("detectionStatus").textContent = "AI proctoring: no camera, detection off";
}
function startMicLevel(stream) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    proctor.audioCtx = new Ctx();
    const analyser = proctor.audioCtx.createAnalyser();
    analyser.fftSize = 256;
    proctor.audioCtx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    proctor.micTimer = setInterval(() => {
      analyser.getByteTimeDomainData(data);
      let peak = 0, sumSq = 0;
      data.forEach((v) => {
        const d = (v - 128) / 128;
        peak = Math.max(peak, Math.abs(v - 128));
        sumSq += d * d;
      });
      const rms = Math.sqrt(sumSq / data.length); // 0..1 loudness
      $("micLevelBar").style.width = `${Math.min(100, peak * 2)}%`;
      $("micLevelBar").style.background = rms > 0.2 ? "var(--bad)" : "var(--ok)";
      if (proctor.active && proctor.loudMonitor) {
        const issue = proctor.loudMonitor.observe(rms);
        if (issue) {
          $("audioStatus").textContent = "Audio: loud sound detected (warning given)";
          addWarning(issue.reason);
        } else if (rms > 0.2) {
          $("audioStatus").textContent = "Audio: too loud, please stay silent...";
        } else {
          $("audioStatus").textContent = "Audio: normal";
        }
      }
    }, 120);
  } catch { /* level meter is optional */ }
}
// ---- AI camera detection: second person / mobile phone / no face --------
// Runs entirely in the browser on the live preview: FaceDetector API
// (built into Chrome) for faces, COCO-SSD (TensorFlow.js, loaded lazily)
// for person/mobile-phone objects. Nothing is recorded or uploaded.
// If neither detector is available (offline / unsupported browser), the
// quiz continues with camera preview only and the status line says so.
function loadScript(src, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    s.src = src;
    s.onload = () => { clearTimeout(timer); resolve(); };
    s.onerror = () => { clearTimeout(timer); reject(new Error("load failed")); };
    document.head.appendChild(s);
  });
}
async function setupDetection() {
  const status = (t) => { $("detectionStatus").textContent = t; };
  status("AI proctoring: starting detection...");
  if ("FaceDetector" in window) {
    try { proctor.faceDetector = new window.FaceDetector({ fastMode: true }); }
    catch { proctor.faceDetector = null; }
  }
  if (!window.cocoSsd) {
    try {
      await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.17.0/dist/tf.min.js");
      await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js");
    } catch { /* offline or blocked: face detection may still work */ }
  }
  if (window.cocoSsd && !proctor.cocoModel) {
    // mobilenet_v2 is more accurate for small objects like a mobile
    // phone than the lite model; fall back to lite if it cannot load.
    try { proctor.cocoModel = await window.cocoSsd.load({ base: "mobilenet_v2" }); }
    catch {
      try { proctor.cocoModel = await window.cocoSsd.load({ base: "lite_mobilenet_v2" }); }
      catch { proctor.cocoModel = null; }
    }
  }
  if (!proctor.active) return;
  if (!proctor.faceDetector && !proctor.cocoModel) {
    status("AI proctoring: detection not available in this browser (camera preview only)");
    return;
  }
  status("AI proctoring: watching for second person, mobile phone and no face");
  clearInterval(proctor.detectTimer);
  proctor.detectTimer = setInterval(runDetection, 1200);
  runDetection();
}
async function runDetection() {
  if (!proctor.active || proctor.detecting || !window.ProctorDetection) return;
  const video = $("cameraPreview");
  if (!video.srcObject || video.readyState < 2) return;
  proctor.detecting = true;
  try {
    let faceCount = null, personCount = null, phoneDetected = false, phoneScore = 0;
    if (proctor.faceDetector) {
      try { faceCount = (await proctor.faceDetector.detect(video)).length; }
      catch { faceCount = null; }
    }
    if (proctor.cocoModel) {
      try {
        // Low min-score + phone threshold: phones are small and were
        // missed at 0.6. A phone above 0.35 counts as detected.
        const preds = await proctor.cocoModel.detect(video, 20, 0.3);
        personCount = preds.filter((p) => p.class === "person" && p.score > 0.5).length;
        const phones = preds.filter((p) => p.class === "cell phone" && p.score > 0.35);
        phoneDetected = phones.length > 0;
        phoneScore = phones.length ? Math.max(...phones.map((p) => p.score)) : 0;
      } catch { personCount = null; }
    }
    if (!proctor.active) return;
    const issue = window.ProctorDetection.evaluateFrame({ faceCount, personCount, phoneDetected });
    $("detectionStatus").textContent = issue
      ? `AI proctoring: ${issue.reason}` +
        (issue.type === "phone" && phoneScore
          ? ` (${Math.round(phoneScore * 100)}% confidence)` : "")
      : "AI proctoring: face detected, no phone or second person";
    const warn = proctor.tracker && proctor.tracker.observe(issue);
    if (warn) addWarning(warn.reason);
  } finally {
    proctor.detecting = false;
  }
}
function stopDetection() {
  clearInterval(proctor.detectTimer); proctor.detectTimer = null;
  proctor.detecting = false;
  if (proctor.tracker) proctor.tracker.reset();
  if (proctor.loudMonitor) proctor.loudMonitor.reset();
}
function stopCameraMic() {
  stopDetection();
  clearInterval(proctor.micTimer); proctor.micTimer = null;
  if (proctor.audioCtx) { proctor.audioCtx.close().catch(() => {}); proctor.audioCtx = null; }
  if (proctor.stream) {
    proctor.stream.getTracks().forEach((t) => { t.onended = t.onmute = t.onunmute = null; t.stop(); });
    proctor.stream = null;
  }
  $("cameraPreview").srcObject = null;
  $("micLevelBar").style.width = "0";
}
async function startProctor() {
  proctor.enabled = !!quizSettings.proctored;
  proctor.warnings = 0; proctor.away = false; proctor.autoSubmitted = false;
  $("proctorWarning").classList.add("hidden");
  $("proctorBar").classList.toggle("hidden", !proctor.enabled);
  $("quizSection").classList.toggle("proctored", proctor.enabled);
  if (!proctor.enabled) return;
  proctor.active = true;
  updateProctorUI();
  $("cameraStatus").textContent = "Camera: starting...";
  $("micStatus").textContent = "Microphone: starting...";
  $("detectionStatus").textContent = "AI proctoring: starting detection...";
  $("audioStatus").textContent = "Audio: listening for loud sound...";
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    showProctorNotice("Fullscreen could not be started. Please keep this tab in focus during the quiz.");
  }
  startCameraMic();
}
function stopProctor() {
  const wasActive = proctor.active;
  proctor.active = false;
  stopCameraMic();
  $("quizSection").classList.remove("proctored");
  if (wasActive && document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
}

async function api(path, options = {}) {
  const res = await fetch(API + path, {
    headers: { "Content-Type": "application/json" },
    credentials: "include", ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Server error. Please try again.");
  return data;
}
function showError(msg) { $("error").textContent = msg; $("error").classList.toggle("hidden", !msg); }
function setStep(n) {
  document.querySelectorAll(".steps li").forEach((li, i) =>
    li.classList.toggle("active", i === n));
}

async function checkHealth() {
  try {
    await api("/api/health");
    $("statusDot").className = "dot ok"; $("statusText").textContent = "Server connected";
  } catch {
    $("statusDot").className = "dot bad";
    $("statusText").textContent = "Server not running";
  }
}

// ---- Login panels (Admin / Student) --------------------------------------
function setLoginRole(role) {
  loginRole = role;
  document.querySelectorAll("#loginTabs button").forEach((b) =>
    b.classList.toggle("active", b.dataset.role === role));
  const isAdmin = role === "admin";
  $("loginTitle").textContent = isAdmin ? "Admin Login" : "Student Login";
  $("loginSubtitle").textContent = isAdmin
    ? "Admins add notes, generate quizzes, and share the quiz access code with students."
    : "Students attempt quizzes published by the Admin, using the access code given by the Admin.";
  $("loginBtn").textContent = isAdmin ? "Login as Admin" : "Login as Student";
  $("loginError").classList.add("hidden");
}
$("loginTabs").onclick = (e) => {
  if (e.target.tagName === "BUTTON") setLoginRole(e.target.dataset.role);
};
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { user } = await api("/api/login", { method: "POST", body: JSON.stringify({
      username: $("username").value.trim(), password: $("password").value, role: loginRole,
    })});
    currentUser = user;
    $("password").value = "";
    showDashboard();
  } catch (err) {
    $("loginError").textContent = err.message;
    $("loginError").classList.remove("hidden");
  }
};
$("showSignupBtn").onclick = () => {
  $("loginForm").classList.add("hidden");
  $("signupForm").classList.remove("hidden");
};
$("hideSignupBtn").onclick = () => {
  $("signupForm").classList.add("hidden");
  $("loginForm").classList.remove("hidden");
};
$("signupForm").onsubmit = async (e) => {
  e.preventDefault();
  $("signupError").classList.add("hidden");
  $("signupMsg").classList.add("hidden");
  try {
    const res = await api("/api/signup", { method: "POST", body: JSON.stringify({
      name: $("signupName").value.trim(),
      username: $("signupUsername").value.trim(),
      email: $("signupEmail").value.trim(),
      password: $("signupPassword").value,
    })});
    $("signupPassword").value = "";
    $("signupMsg").textContent = res.message;
    $("signupMsg").classList.remove("hidden");
  } catch (err) {
    $("signupError").textContent = err.message;
    $("signupError").classList.remove("hidden");
  }
};
$("logoutBtn").onclick = async () => {
  clearInterval(timerId); stopProctor();
  try { await api("/api/logout", { method: "POST", body: "{}" }); } catch { /* still log out locally */ }
  currentUser = null; quiz = null; lastResult = null;
  showLogin();
};
function showLogin() {
  pendingQuiz = null;
  $("heroSection").classList.add("hidden");
  ["inputSection", "studentSection", "codeSection", "instructionsSection",
   "adminQuizzesSection", "adminStudentsSection", "quizSection",
   "resultSection", "historySection"].forEach((id) => $(id).classList.add("hidden"));
  $("loginSection").classList.remove("hidden");
  $("userBadge").classList.add("hidden");
  $("logoutBtn").classList.add("hidden");
  setStep(0);
}
function showDashboard() {
  pendingQuiz = null;
  $("loginSection").classList.add("hidden");
  $("heroSection").classList.remove("hidden");
  $("codeSection").classList.add("hidden");
  $("instructionsSection").classList.add("hidden");
  $("quizSection").classList.add("hidden");
  $("resultSection").classList.add("hidden");
  const isAdmin = currentUser.role === "admin";
  $("inputSection").classList.toggle("hidden", !isAdmin);
  $("adminQuizzesSection").classList.toggle("hidden", !isAdmin);
  $("adminStudentsSection").classList.toggle("hidden", !isAdmin);
  $("studentSection").classList.toggle("hidden", isAdmin);
  $("userBadge").innerHTML =
    `${esc(currentUser.display_name || currentUser.username)} <span class="role-pill">${esc(currentUser.role)}</span>`;
  $("userBadge").classList.remove("hidden");
  $("logoutBtn").classList.remove("hidden");
  setStep(1);
  loadQuizLists();
  if (isAdmin) loadAdminStudents();
  loadHistory();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function formatDuration(totalSeconds) {
  const total = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (!total) return "0 sec";
  return total >= 60
    ? `${Math.floor(total / 60)} min${total % 60 ? " " + (total % 60) + " sec" : ""}`
    : `${total} sec`;
}
function timerText(q) {
  const per = Number(q.timer_per_question || 0);
  if (!per) return "No timer";
  const total = Number(q.total_time_seconds) ||
    per * Number(q.question_count || 0);
  return `${per} sec/question, Total time: ${formatDuration(total)}`;
}
async function loadQuizLists() {
  if (!currentUser) return;
  try {
    const { quizzes } = await api("/api/quizzes");
    const meta = (q) =>
      `${esc(q.difficulty)} &middot; ${q.question_count} questions &middot; ` +
      `${timerText(q)} &middot; ` +
      `Proctored: ${q.proctored ? "On" : "Off"}<br>Published ${new Date(q.created_at).toLocaleString()}`;
    if (currentUser.role === "admin") {
      // Only the Admin sees each quiz's access code, to share with students.
      $("adminQuizList").innerHTML = quizzes.length ? quizzes.map((q) =>
        `<div class="quiz-item"><div><h3>${esc(q.title)}</h3>
         <div class="quiz-meta">${meta(q)}<br>Quiz Access Code:
         <span class="access-code">${esc(q.access_code || "-")}</span></div></div>
         <div class="quiz-actions"><span class="role-pill">Live for students</span>
         <button class="btn secondary" type="button" data-copy-code="${esc(q.access_code || "")}">Copy Code</button>
         <button class="btn danger" type="button" data-delete-quiz="${esc(q.quiz_id)}" data-quiz-title="${esc(q.title)}">Delete Quiz</button></div></div>`).join("")
        : `<p class="muted">No quizzes published yet. Add notes above and generate your first quiz.</p>`;
      bindCopyButtons();
      bindDeleteButtons();
    } else {
      $("quizList").innerHTML = quizzes.length ? quizzes.map((q) =>
        `<div class="quiz-item"><div><h3>${esc(q.title)}</h3>
         <div class="quiz-meta">${meta(q)}<br>Access code required &mdash; given by your Admin</div></div>
         <button class="btn primary" type="button" data-start-quiz="${esc(q.quiz_id)}" data-quiz-title="${esc(q.title)}">Start Quiz</button></div>`).join("")
        : `<p class="muted">No quizzes are available yet. Please ask your Admin to publish a quiz.</p>`;
      document.querySelectorAll("[data-start-quiz]").forEach((btn) => {
        btn.onclick = () => showCodeEntry(btn.dataset.startQuiz, btn.dataset.quizTitle);
      });
    }
  } catch (e) { showError(e.message); }
}
async function loadAdminStudents() {
  if (!currentUser || currentUser.role !== "admin") return;
  try {
    const { students, pending_requests } = await api("/api/admin/students");
    $("pendingRequests").innerHTML = pending_requests.length
      ? pending_requests.map((st) =>
        `<div class="quiz-item"><div><h3>${esc(st.display_name)}</h3>
         <div class="quiz-meta">User ID: ${esc(st.username)}<br>Email: ${esc(st.email || "-")}` +
        `${st.created_at ? "<br>Requested " + new Date(st.created_at).toLocaleString() : ""}</div></div>
         <div class="quiz-actions">
         <button class="btn primary" type="button" data-approve="${esc(st.username)}">Approve</button>
         <button class="btn secondary" type="button" data-reject="${esc(st.username)}">Reject</button>
         </div></div>`).join("")
      : `<p class="muted">No pending account requests.</p>`;
    document.querySelectorAll("[data-approve]").forEach((b) =>
      { b.onclick = () => decideSignup(b.dataset.approve, "approve"); });
    document.querySelectorAll("[data-reject]").forEach((b) =>
      { b.onclick = () => decideSignup(b.dataset.reject, "reject"); });
    $("studentList").innerHTML = students.length
      ? `<div class="table-wrap"><table><tr><th>Student</th><th>User ID</th><th>Email</th><th>Status</th></tr>` +
        students.map((st) => `<tr><td>${esc(st.display_name || "-")}</td><td>${esc(st.username)}</td>` +
          `<td>${esc(st.email || "-")}</td><td>${esc(st.status)}</td></tr>`).join("") + "</table></div>"
      : `<p class="muted">No student accounts yet.</p>`;
  } catch (e) { showError(e.message); }
}
async function decideSignup(username, action) {
  try {
    const res = await api(
      `/api/admin/signup-requests/${encodeURIComponent(username)}/${action}`,
      { method: "POST", body: "{}" });
    $("adminStudentsMsg").textContent = res.message;
    $("adminStudentsMsg").classList.remove("hidden");
    loadAdminStudents();
  } catch (e) { alert(e.message); }
}
$("createStudentForm").onsubmit = async (e) => {
  e.preventDefault();
  $("createStudentError").classList.add("hidden");
  try {
    const res = await api("/api/admin/students", { method: "POST", body: JSON.stringify({
      name: $("newStudentName").value.trim(),
      username: $("newStudentUsername").value.trim(),
      email: $("newStudentEmail").value.trim(),
      password: $("newStudentPassword").value,
    })});
    $("adminStudentsMsg").textContent = res.message;
    $("adminStudentsMsg").classList.remove("hidden");
    e.target.reset();
    loadAdminStudents();
  } catch (err) {
    $("createStudentError").textContent = err.message;
    $("createStudentError").classList.remove("hidden");
  }
};
$("refreshQuizzesBtn").onclick = loadQuizLists;
$("refreshAdminQuizzesBtn").onclick = loadQuizLists;
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (btn) { const old = btn.textContent; btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = old; }, 1500); }
}
function bindCopyButtons() {
  document.querySelectorAll("[data-copy-code]").forEach((btn) => {
    btn.onclick = () => copyText(btn.dataset.copyCode, btn);
  });
}
function bindDeleteButtons() {
  document.querySelectorAll("[data-delete-quiz]").forEach((btn) => {
    btn.onclick = async () => {
      const title = btn.dataset.quizTitle || "this quiz";
      if (!confirm(`Delete quiz "${title}"?\n\nStudents will no longer ` +
          `see or attempt this quiz. Past attempts will stay in history.`)) return;
      btn.disabled = true; btn.textContent = "Deleting...";
      try {
        const res = await api(
          `/api/quizzes/${encodeURIComponent(btn.dataset.deleteQuiz)}`,
          { method: "DELETE" });
        $("adminQuizMsg").textContent = res.message;
        $("adminQuizMsg").classList.remove("hidden");
        loadQuizLists(); loadHistory();
      } catch (e) {
        alert(e.message);
        btn.disabled = false; btn.textContent = "Delete Quiz";
      }
    };
  });
}
// Student must enter the Admin's access code before the quiz can start.
function showCodeEntry(quizId, title) {
  pendingQuiz = { quiz_id: quizId, title };
  $("codeQuizTitle").textContent = title || "Quiz";
  $("accessCode").value = "";
  $("codeError").classList.add("hidden");
  $("studentSection").classList.add("hidden");
  $("historySection").classList.add("hidden");
  $("codeSection").classList.remove("hidden");
  setStep(1);
  $("accessCode").focus();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
$("cancelCodeBtn").onclick = () => showDashboard();
$("cancelInstructionsBtn").onclick = () => showDashboard();
$("agreeCheckbox").onchange = () => {
  $("startQuizBtn").disabled = !$("agreeCheckbox").checked;
};
function showInstructions(meta, code) {
  pendingQuiz = { quiz_id: meta.quiz_id, title: meta.title, access_code: code };
  $("instructionsQuizTitle").textContent = meta.title || "Quiz";
  $("instructionsMeta").textContent =
    `${meta.question_count} questions - ${timerText(meta)} - ` +
    `Proctored Mode: ${meta.proctored ? "On (camera + microphone)" : "Off"}`;
  $("agreeCheckbox").checked = false;
  $("startQuizBtn").disabled = true;
  $("instructionsError").classList.add("hidden");
  $("codeSection").classList.add("hidden");
  $("studentSection").classList.add("hidden");
  $("historySection").classList.add("hidden");
  $("instructionsSection").classList.remove("hidden");
  setStep(1);
  window.scrollTo({ top: 0, behavior: "smooth" });
}
$("startQuizBtn").onclick = async () => {
  if (!pendingQuiz || !$("agreeCheckbox").checked) return;
  $("startQuizBtn").disabled = true;
  try {
    quiz = await api(`/api/quizzes/${encodeURIComponent(pendingQuiz.quiz_id)}/start`, {
      method: "POST",
      body: JSON.stringify({ access_code: pendingQuiz.access_code, agreed: true }),
    });
    pendingQuiz = null;
    quizSettings = { timer_per_question: quiz.timer_per_question, proctored: quiz.proctored };
    answers = Array(quiz.questions.length).fill(null);
    questionSecondsLeft = Array(quiz.questions.length)
      .fill(Number(quiz.timer_per_question || 0));
    current = 0; startedAt = Date.now(); submitting = false;
    $("instructionsSection").classList.add("hidden");
    $("codeSection").classList.add("hidden");
    $("studentSection").classList.add("hidden");
    $("resultSection").classList.add("hidden");
    $("historySection").classList.add("hidden");
    $("quizSection").classList.remove("hidden");
    $("quizTitle").textContent = quiz.title || `Quiz (${quiz.difficulty})`;
    setStep(2); startTimer(); renderQuestion(); startProctor();
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (err) {
    $("instructionsError").textContent = err.message;
    $("instructionsError").classList.remove("hidden");
    $("startQuizBtn").disabled = !$("agreeCheckbox").checked;
  }
};
$("codeForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!pendingQuiz) return;
  const code = $("accessCode").value.trim();
  if (!code) {
    $("codeError").textContent = "Please enter the quiz access code given by your Admin.";
    $("codeError").classList.remove("hidden");
    return;
  }
  $("startWithCodeBtn").disabled = true;
  try {
    // Code is correct: show instructions + agreement before starting.
    const meta = await api(
      `/api/quizzes/${encodeURIComponent(pendingQuiz.quiz_id)}/verify-code`, {
        method: "POST", body: JSON.stringify({ access_code: code }),
      });
    showInstructions(meta, code);
  } catch (err) {
    // Wrong code: stay on the code screen, quiz does not start.
    $("codeError").textContent = err.message;
    $("codeError").classList.remove("hidden");
    $("accessCode").select();
  } finally {
    $("startWithCodeBtn").disabled = false;
  }
};
async function restoreSession() {
  try {
    const { user } = await api("/api/me");
    if (user) { currentUser = user; setLoginRole(user.role); showDashboard(); return; }
  } catch { /* not logged in */ }
  showLogin();
}

$("themeBtn").onclick = () => {
  document.body.classList.toggle("dark");
  $("themeBtn").textContent = document.body.classList.contains("dark") ? "Light" : "Dark";
};
$("notes").oninput = () => {
  const n = $("notes").value.trim().split(/\s+/).filter(Boolean).length;
  $("wordCount").textContent = `${$("notes").value.trim() ? n : 0} words`;
};
$("fileInput").onchange = async (e) => {
  const file = e.target.files[0]; if (!file) return;
  $("notes").value = await file.text(); $("notes").oninput();
};
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer.files[0];
  if (file && file.name.endsWith(".txt")) { $("notes").value = await file.text(); $("notes").oninput(); }
});
$("sampleBtn").onclick = async () => {
  try { $("notes").value = (await api("/api/sample")).notes; $("notes").oninput(); showError(""); }
  catch (e) { showError(e.message); }
};
$("difficulty").onclick = (e) => {
  if (e.target.tagName !== "BUTTON") return;
  difficulty = e.target.dataset.value;
  document.querySelectorAll("#difficulty button").forEach((b) =>
    b.classList.toggle("active", b === e.target));
};

$("analyzeBtn").onclick = async () => {
  try {
    const a = await api("/api/analyze", { method: "POST", body: JSON.stringify({ notes: $("notes").value }) });
    $("analysis").innerHTML = `<div class="stats">
      <div><b>${a.word_count}</b>Words</div><div><b>${a.sentence_count}</b>Sentences</div>
      <div><b>${a.concept_count}</b>Key Concepts</div><div><b>${a.reading_time_minutes} min</b>Reading Time</div></div>
      <p><strong>Key concepts:</strong></p>` +
      a.key_concepts.map((c) => `<span class="chip">${c.concept} (${c.frequency})</span>`).join("");
    $("analysis").classList.remove("hidden"); showError("");
  } catch (e) { showError(e.message); }
};

// Admin sets quiz time two ways, kept in sync: seconds per question
// and total quiz time (minutes). Total = questions x per-question.
function updateTotalTimeSummary() {
  const count = Number($("count").value) || 0;
  const per = Math.max(0, Math.min(600, Number($("timer").value) || 0));
  const total = per * count;
  $("totalTimeSummary").innerHTML = per
    ? `<b>Total quiz time: ${formatDuration(total)}</b> ` +
      `(${count} questions &times; ${per} sec per question)`
    : `<b>Total quiz time: No timer</b> (students get unlimited time)`;
  return total;
}
function syncTotalFromPerQuestion() {
  const total = updateTotalTimeSummary();
  $("totalTime").value = total ? String(Math.round((total / 60) * 100) / 100) : "0";
}
function syncPerQuestionFromTotal() {
  const count = Math.max(1, Number($("count").value) || 1);
  const totalMinutes = Math.max(0, Number($("totalTime").value) || 0);
  const per = Math.max(0, Math.min(600, Math.round((totalMinutes * 60) / count)));
  $("timer").value = String(per);
  // Show the actual total after rounding to whole seconds per question.
  const total = updateTotalTimeSummary();
  $("totalTime").value = total ? String(Math.round((total / 60) * 100) / 100) : "0";
}
let lastTimeField = "timer";
$("timer").addEventListener("input", () => { lastTimeField = "timer"; syncTotalFromPerQuestion(); });
$("count").addEventListener("change", syncTotalFromPerQuestion);
$("totalTime").addEventListener("input", () => { lastTimeField = "totalTime"; });
$("totalTime").addEventListener("change", syncPerQuestionFromTotal);
syncTotalFromPerQuestion();

$("generateBtn").onclick = async () => {
  // If the Admin last typed the total time, apply it before publishing.
  if (lastTimeField === "totalTime") syncPerQuestionFromTotal();
  try {
    const published = await api("/api/generate", { method: "POST", body: JSON.stringify({
      notes: $("notes").value, title: $("quizTitleInput").value.trim(), difficulty,
      count: Number($("count").value), shuffle: $("shuffle").value === "1",
      timer_per_question: Math.max(0, Math.min(600, Number($("timer").value) || 0)),
      total_time_seconds: Math.round((Number($("totalTime").value) || 0) * 60),
      proctored: $("proctored").value === "1",
    })});
    showError("");
    $("publishedMsg").innerHTML =
      `Quiz published successfully: <b>${esc(published.title)}</b> ` +
      `(${published.question_count} questions, ${esc(published.difficulty)}, ` +
      `${timerText(published)}).<br>` +
      `Quiz Access Code (only you can see this):<br>` +
      `<span class="access-code">${esc(published.access_code)}</span> ` +
      `<button class="btn secondary" type="button" data-copy-code="${esc(published.access_code)}">Copy Code</button><br>` +
      `Give this code to your students. After logging in, they must enter it to start the quiz.`;
    $("publishedMsg").classList.remove("hidden");
    bindCopyButtons();
    loadQuizLists();
    $("publishedMsg").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) {
    $("publishedMsg").classList.add("hidden");
    showError(e.message);
  }
};

function fmtClock(totalSeconds) {
  const t = Math.max(0, Math.ceil(totalSeconds));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}
function updateTimerDisplay() {
  const per = Number(quizSettings.timer_per_question || 0);
  $("timerBox").classList.toggle("hidden", !per);
  if (!per || !quiz) return;
  const qLeft = questionSecondsLeft[current] || 0;
  const totalLeft = questionSecondsLeft.reduce((a, b) => a + b, 0);
  $("questionTimerDisplay").textContent =
    `Question ${current + 1} time left: ${Math.ceil(qLeft)} sec`;
  $("questionTimerDisplay").classList.toggle("timer-low", qLeft <= 10);
  $("timerDisplay").textContent =
    `${per} sec/question - Total time left: ${fmtClock(totalLeft)}`;
}
function startTimer() {
  clearInterval(timerId);
  const per = Number(quizSettings.timer_per_question || 0);
  updateTimerDisplay();
  if (!per) return;
  lastTickAt = Date.now();
  timerId = setInterval(() => {
    if (!quiz || submitting) return;
    const now = Date.now();
    const elapsed = (now - lastTickAt) / 1000;
    lastTickAt = now;
    questionSecondsLeft[current] =
      Math.max(0, (questionSecondsLeft[current] || 0) - elapsed);
    updateTimerDisplay();
    if (questionSecondsLeft[current] <= 0) {
      // Time for this question is over: move on automatically, or
      // auto-submit if this was the last question.
      if (current < quiz.questions.length - 1) {
        current++;
        renderQuestion();
        updateTimerDisplay();
      } else {
        clearInterval(timerId);
        submitQuiz();
      }
    }
  }, 250);
}
function renderQuestion() {
  const q = quiz.questions[current];
  $("questionMeta").textContent = `Question ${current + 1} of ${quiz.questions.length}`;
  $("questionText").textContent = q.question;
  $("progressBar").style.width = `${(answers.filter(Boolean).length / quiz.questions.length) * 100}%`;
  $("options").innerHTML = "";
  q.options.forEach((opt, i) => {
    const btn = document.createElement("button");
    btn.className = "option" + (answers[current] === opt ? " selected" : "");
    btn.textContent = `${"ABCD"[i]}. ${opt}`;
    btn.onclick = () => { answers[current] = opt; renderQuestion(); };
    $("options").appendChild(btn);
  });
  // Status palette only: one question at a time, Next only, there is
  // no going back to a previous question.
  $("palette").innerHTML = "";
  quiz.questions.forEach((_, i) => {
    const b = document.createElement("span");
    b.textContent = i + 1;
    b.className = "palette-dot " + (answers[i] ? "answered " : "") +
      (i === current ? "current" : "");
    $("palette").appendChild(b);
  });
  const isLast = current === quiz.questions.length - 1;
  $("nextBtn").classList.toggle("hidden", isLast);
  $("submitBtn").classList.toggle("hidden", !isLast);
  updateTimerDisplay();
}
$("nextBtn").onclick = () => {
  if (!quiz || current >= quiz.questions.length - 1) return;
  if (!answers[current] &&
      !confirm("You have not answered this question. You cannot come back " +
               "to it. Move to the next question?")) return;
  current++;
  renderQuestion();
};
$("submitBtn").onclick = () => {
  const left = answers.filter((a) => !a).length;
  if (left && !confirm(`${left} question(s) are unanswered. Submit anyway?`)) return;
  submitQuiz();
};

let submitting = false;
async function submitQuiz() {
  if (submitting || !quiz) return;
  submitting = true;
  clearInterval(timerId);
  const warnings = proctor.warnings, autoSubmitted = proctor.autoSubmitted, wasProctored = proctor.enabled;
  stopProctor();
  try {
    lastResult = await api("/api/submit", { method: "POST", body: JSON.stringify({
      quiz_id: quiz.quiz_id, answers,
      time_taken_seconds: Math.round((Date.now() - startedAt) / 1000),
      warnings, auto_submitted: autoSubmitted,
    })});
    $("quizSection").classList.add("hidden");
    $("resultSection").classList.remove("hidden");
    setStep(3);
    window.scrollTo({ top: 0, behavior: "smooth" });
    $("scorePercent").textContent = `${lastResult.percentage}%`;
    $("scoreGrade").textContent = `Grade ${lastResult.grade}`;
    $("scoreSummary").innerHTML =
      `Correct: <b>${lastResult.correct}</b><br>Wrong: <b>${lastResult.wrong}</b><br>` +
      `Skipped: <b>${lastResult.skipped}</b><br>Total Questions: <b>${lastResult.total}</b>` +
      (wasProctored ? `<br>Proctoring warnings: <b>${warnings} / ${MAX_WARNINGS}</b>` : "") +
      (autoSubmitted ? `<br><b>Auto-submitted: maximum proctoring warnings reached.</b>` : "");
    $("review").innerHTML = lastResult.review.map((r, i) =>
      `<div class="review-item ${r.status}"><p><b>Q${i + 1}.</b> ${r.question}</p>
       <p>Your answer: <b>${r.selected || "Not attempted"}</b></p>
       <p>Correct answer: <b>${r.correct_answer}</b></p></div>`).join("");
    loadHistory();
  } catch (e) { submitting = false; alert(e.message); }
}

function goHome() {
  clearInterval(timerId);
  stopProctor();
  quiz = null; answers = []; current = 0; lastResult = null;
  if (currentUser) showDashboard(); else showLogin();
}
$("retryBtn").onclick = goHome;
$("homeBtnTop").onclick = goHome;
$("printBtn").onclick = () => window.print();
$("downloadBtn").onclick = () => {
  if (!lastResult) return;
  const text = `AI Quiz Generator - Result\nScore: ${lastResult.percentage}% (Grade ${lastResult.grade})\n` +
    `Correct: ${lastResult.correct} | Wrong: ${lastResult.wrong} | Skipped: ${lastResult.skipped}\n\n` +
    lastResult.review.map((r, i) =>
      `Q${i + 1}. ${r.question}\nYour answer: ${r.selected || "Not attempted"}\nCorrect answer: ${r.correct_answer}`).join("\n\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = "quiz-result.txt"; a.click();
};

async function loadHistory() {
  if (!currentUser) return;
  try {
    const { attempts } = await api("/api/history");
    const isAdmin = currentUser.role === "admin";
    $("historySection").querySelector("h2").textContent =
      isAdmin ? "Student Attempts" : "My Recent Attempts";
    $("historySection").classList.remove("hidden");
    if (!attempts.length) {
      $("history").innerHTML = `<p class="muted">No quiz attempts yet.</p>`;
      return;
    }
    $("history").innerHTML =
      `<div class="table-wrap"><table><tr>${isAdmin ? "<th>Student</th>" : ""}<th>Quiz</th>` +
      `<th>Submitted</th><th>Score</th><th>Correct</th><th>Warnings</th><th>Time Taken</th></tr>` +
      attempts.map((a) =>
        `<tr>${isAdmin ? `<td>${esc(a.student_name || a.student || "-")}` +
          `${a.student_name && a.student ? `<br><small class="muted">${esc(a.student)}</small>` : ""}</td>` : ""}` +
        `<td>${esc(a.quiz_title || "Quiz")}</td>` +
        `<td>${new Date(a.submitted_at || a.created_at).toLocaleString()}</td>` +
        `<td>${a.score}%</td><td>${a.correct}/${a.total}</td>` +
        `<td>${a.warnings || 0} / ${MAX_WARNINGS}${a.auto_submitted ? "<br><small>Auto-submitted</small>" : ""}</td>` +
        `<td>${a.time_taken_seconds}s</td></tr>`).join("") + "</table></div>";
  } catch { /* history is optional */ }
}
checkHealth();
restoreSession();
