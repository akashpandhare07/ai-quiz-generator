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

// ---- Proctored mode -------------------------------------------------------
// Live camera/microphone preview only: nothing is recorded or uploaded.
const MAX_WARNINGS = 3;
const proctor = {
  enabled: false, active: false, warnings: 0, away: false,
  stream: null, audioCtx: null, micTimer: null, autoSubmitted: false,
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
    addWarning("Camera and microphone are not available");
    return;
  }
  try {
    proctor.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch {
    $("cameraStatus").textContent = "Camera: access denied / off";
    $("micStatus").textContent = "Microphone: access denied / off";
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
      let peak = 0;
      data.forEach((v) => { peak = Math.max(peak, Math.abs(v - 128)); });
      $("micLevelBar").style.width = `${Math.min(100, peak * 2)}%`;
    }, 120);
  } catch { /* level meter is optional */ }
}
function stopCameraMic() {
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
  proctor.enabled = $("proctored").value === "1";
  proctor.warnings = 0; proctor.away = false; proctor.autoSubmitted = false;
  $("proctorWarning").classList.add("hidden");
  $("proctorBar").classList.toggle("hidden", !proctor.enabled);
  $("quizSection").classList.toggle("proctored", proctor.enabled);
  if (!proctor.enabled) return;
  proctor.active = true;
  updateProctorUI();
  $("cameraStatus").textContent = "Camera: starting...";
  $("micStatus").textContent = "Microphone: starting...";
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
    headers: { "Content-Type": "application/json" }, ...options,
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
    loadHistory();
  } catch {
    $("statusDot").className = "dot bad";
    $("statusText").textContent = "Server not running";
  }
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

$("generateBtn").onclick = async () => {
  try {
    quiz = await api("/api/generate", { method: "POST", body: JSON.stringify({
      notes: $("notes").value, difficulty,
      count: Number($("count").value), shuffle: $("shuffle").value === "1",
    })});
    answers = Array(quiz.questions.length).fill(null);
    current = 0; startedAt = Date.now(); submitting = false; showError("");
    $("inputSection").classList.add("hidden");
    $("resultSection").classList.add("hidden");
    $("quizSection").classList.remove("hidden");
    $("quizTitle").textContent = `Quiz (${quiz.difficulty})`;
    setStep(1); startTimer(); renderQuestion(); startProctor();
  } catch (e) { showError(e.message); }
};

function startTimer() {
  clearInterval(timerId);
  const per = Number($("timer").value);
  $("timerDisplay").classList.toggle("hidden", !per);
  if (!per) return;
  secondsLeft = per * quiz.questions.length;
  const tick = () => {
    $("timerDisplay").textContent =
      `Time left: ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;
    if (secondsLeft-- <= 0) { clearInterval(timerId); submitQuiz(); }
  };
  tick(); timerId = setInterval(tick, 1000);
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
  $("palette").innerHTML = "";
  quiz.questions.forEach((_, i) => {
    const b = document.createElement("button");
    b.textContent = i + 1;
    b.className = (answers[i] ? "answered " : "") + (i === current ? "current" : "");
    b.onclick = () => { current = i; renderQuestion(); };
    $("palette").appendChild(b);
  });
  $("prevBtn").disabled = current === 0;
  $("nextBtn").disabled = current === quiz.questions.length - 1;
}
$("prevBtn").onclick = () => { current--; renderQuestion(); };
$("nextBtn").onclick = () => { current++; renderQuestion(); };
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
    })});
    $("quizSection").classList.add("hidden");
    $("resultSection").classList.remove("hidden");
    setStep(2);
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
  $("resultSection").classList.add("hidden");
  $("quizSection").classList.add("hidden");
  $("inputSection").classList.remove("hidden");
  showError(""); setStep(0);
  window.scrollTo({ top: 0, behavior: "smooth" });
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
  try {
    const { attempts } = await api("/api/history");
    if (!attempts.length) return;
    $("historySection").classList.remove("hidden");
    $("history").innerHTML = `<table><tr><th>Date</th><th>Score</th><th>Correct</th><th>Time</th></tr>` +
      attempts.map((a) => `<tr><td>${new Date(a.created_at).toLocaleString()}</td>
        <td>${a.score}%</td><td>${a.correct}/${a.total}</td><td>${a.time_taken_seconds}s</td></tr>`).join("") + "</table>";
  } catch { /* history is optional */ }
}
checkHealth();
