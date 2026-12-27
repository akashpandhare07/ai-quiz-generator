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
let quizSubmitted = false, autoSubmitRetryTimer = null;
let questionSecondsLeft = [], lastTickAt = 0;
let currentUser = null, loginRole = "admin", pendingQuiz = null;
let quizSettings = { timer_per_question: 0, proctored: true,
  proctor_options: null, allow_previous: false };
let expiredQuestions = new Set();
const LOUD_THRESHOLD = 0.035;
const esc = (t) => String(t ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));


// ---- Branch / Class dropdowns (changeable + Other manual entry) --------
// Real <select> dropdowns, so a wrong pick (e.g. CSE instead of IT) can
// always be changed. Choosing "Other" shows a text box to type the
// branch/class manually; that typed value is what gets saved.
const BRANCH_OPTIONS = ["CSE", "IT", "AI & DS", "ENTC", "Electrical",
  "Mechanical", "Civil"];
const CLASS_OPTIONS = ["FE", "SE", "TE", "BE"];
function syncOtherInput(selectId, otherId) {
  const isOther = $(selectId).value === "Other";
  $(otherId).classList.toggle("hidden", !isOther);
  $(otherId).required = isOther;
  if (!isOther) $(otherId).value = "";
  return isOther;
}
function bindOtherInput(selectId, otherId) {
  $(selectId).addEventListener("change", () => {
    if (syncOtherInput(selectId, otherId)) $(otherId).focus();
  });
  syncOtherInput(selectId, otherId);
}
function cohortValue(selectId, otherId) {
  return $(selectId).value === "Other"
    ? $(otherId).value.trim() : $(selectId).value;
}
function setCohortValue(selectId, otherId, value, options) {
  const v = (value || "").trim();
  if (!v) { $(selectId).value = ""; }
  else if (options.includes(v)) { $(selectId).value = v; }
  else { $(selectId).value = "Other"; }
  syncOtherInput(selectId, otherId);
  if ($(selectId).value === "Other") $(otherId).value = v;
}
[["signupBranch", "signupBranchOther"], ["signupClass", "signupClassOther"],
 ["newStudentBranch", "newStudentBranchOther"],
 ["newStudentClass", "newStudentClassOther"],
 ["editStudentBranch", "editStudentBranchOther"],
 ["editStudentClass", "editStudentClassOther"],
].forEach(([s, o]) => bindOtherInput(s, o));

// ---- Show/hide password eye toggle (all password fields) ----------------
const EYE_OPEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_CLOSED = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A9.8 9.8 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.9 3.7M6.6 6.9C3.8 8.8 2 12 2 12s3.5 7 10 7c1.5 0 2.9-.4 4.1-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
document.querySelectorAll('input[type="password"]').forEach((input) => {
  const wrap = document.createElement("div");
  wrap.className = "password-wrap";
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "password-eye";
  btn.innerHTML = EYE_OPEN;
  btn.setAttribute("aria-label", "Show password");
  btn.title = "Show password";
  btn.onclick = () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.innerHTML = show ? EYE_CLOSED : EYE_OPEN;
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.title = show ? "Hide password" : "Show password";
    input.focus();
  };
  wrap.appendChild(btn);
});

// ---- Proctored mode -------------------------------------------------------
// Live camera/microphone preview in the browser. There is no continuous
// recording: ONE camera snapshot is captured and sent to the Admin as
// photo proof only at the moment invalid activity gives a warning.
const MAX_WARNINGS = 3;
// Admin proctoring checklist: only selected checks are enforced.
const PROCTOR_OPTION_LABELS = {
  camera: "Camera", microphone: "Microphone",
  phone_detection: "Mobile phone detection",
  second_person: "Second person detection",
  no_face: "No face detection", look_away: "Look away detection",
  low_light: "Low light warning", loud_audio: "Loud audio warning",
  tab_switch: "Tab switch warning", multiple_tabs: "Multiple tabs",
  fullscreen: "Fullscreen", copy_paste: "Copy/paste blocked",
  screenshot: "Screenshot shortcut", headphones: "Headphones (best effort)",
};
const ALL_PROCTOR_OPTIONS = Object.keys(PROCTOR_OPTION_LABELS);
function normalizeProctorOptions(options) {
  if (!Array.isArray(options)) return [...ALL_PROCTOR_OPTIONS];
  const selected = ALL_PROCTOR_OPTIONS.filter((o) => options.includes(o));
  if (selected.some((o) => ["phone_detection", "second_person",
      "no_face", "look_away", "low_light"].includes(o)) &&
      !selected.includes("camera"))
    selected.unshift("camera");
  if (selected.includes("loud_audio") && !selected.includes("microphone"))
    selected.splice(selected.includes("camera") ? 1 : 0, 0, "microphone");
  return selected;
}
function proctorOptionsText(q) {
  if (!q.proctored) return "Off";
  const options = normalizeProctorOptions(q.proctor_options);
  return options.length === ALL_PROCTOR_OPTIONS.length
    ? "On (all checks)"
    : "On (" + options.map((o) => PROCTOR_OPTION_LABELS[o]).join(", ") + ")";
}
function getChecklistProctorOptions(prefix) {
  return normalizeProctorOptions(
    [...document.querySelectorAll(`.${prefix}-proctor-option:checked`)]
      .map((b) => b.value));
}
function setChecklistProctorOptions(prefix, options) {
  const selected = normalizeProctorOptions(options);
  const boxes = [...document.querySelectorAll(`.${prefix}-proctor-option`)];
  boxes.forEach((b) => { b.checked = selected.includes(b.value); });
  const selectAll = $(`${prefix}ProctorSelectAll`);
  if (selectAll) {
    const checked = boxes.filter((b) => b.checked).length;
    selectAll.checked = checked === boxes.length;
    selectAll.indeterminate = checked > 0 && checked < boxes.length;
  }
}
// Ticking a detection check ticks Camera; loud audio ticks
// Microphone. Unticking Camera/Microphone unticks its dependents.
function wireProctorChecklist(prefix) {
  const boxes = [...document.querySelectorAll(`.${prefix}-proctor-option`)];
  if (!boxes.length) return;
  const byValue = Object.fromEntries(boxes.map((b) => [b.value, b]));
  const selectAll = $(`${prefix}ProctorSelectAll`);
  const syncSelectAll = () => {
    if (!selectAll) return;
    const checked = boxes.filter((b) => b.checked).length;
    selectAll.checked = checked === boxes.length;
    selectAll.indeterminate = checked > 0 && checked < boxes.length;
  };
  if (selectAll) selectAll.addEventListener("change", () => {
    boxes.forEach((b) => { b.checked = selectAll.checked; });
    syncSelectAll();
  });
  boxes.forEach((box) => box.addEventListener("change", () => {
    if (box.checked && ["phone_detection", "second_person",
        "no_face", "look_away", "low_light"].includes(box.value))
      byValue.camera.checked = true;
    if (box.checked && box.value === "loud_audio")
      byValue.microphone.checked = true;
    if (!box.checked && box.value === "camera")
      ["phone_detection", "second_person", "no_face", "look_away",
       "low_light"].forEach((v) => { byValue[v].checked = false; });
    if (!box.checked && box.value === "microphone")
      byValue.loud_audio.checked = false;
    syncSelectAll();
  }));
  syncSelectAll();
}
wireProctorChecklist("create");
wireProctorChecklist("edit");
const proctor = {
  enabled: false, active: false, warnings: 0, away: false,
  options: [...ALL_PROCTOR_OPTIONS],
  stream: null, audioCtx: null, micTimer: null, autoSubmitted: false,
  watchdogTimer: null,
  detectTimer: null, detecting: false, faceDetector: null, cocoModel: null,
  blazeModel: null, modelPromise: null, detectRetryTimer: null, frameCanvas: null,
  // A clearly detected mobile phone warns on the first check; a second
  // person needs 2 checks and no-face needs 3 (brief look-downs are OK).
  tracker: window.ProctorDetection
    ? new window.ProctorDetection.IssueTracker({
        requiredStreak: 2, cooldownMs: 15000, windowMs: 6000,
        requiredStreaks: { phone: 1, "second-person": 2, "no-face": 3,
          "look-away": 4, "low-light": 5 },
        cooldowns: { phone: 10000 },
      })
    : null,
  loudMonitor: window.ProctorDetection
    ? new window.ProctorDetection.LoudAudioMonitor(
        { threshold: LOUD_THRESHOLD, sustainedMs: 1000, graceMs: 900,
          cooldownMs: 10000 })
    : null,
};

function updateProctorUI() {
  $("warningCount").textContent =
    `Warnings: ${Math.min(proctor.warnings, MAX_WARNINGS)} / ${MAX_WARNINGS}`;
}
// Once maximum warnings are reached the quiz is locked: no answering,
// no navigating, until the auto-submit lands on the server.
function lockQuizUI() {
  document.querySelectorAll("#options .option")
    .forEach((b) => { b.disabled = true; });
  $("nextBtn").disabled = true;
  $("prevBtn").disabled = true;
}
function clearAutoSubmitTimers() {
  clearInterval(proctor.watchdogTimer); proctor.watchdogTimer = null;
  clearTimeout(autoSubmitRetryTimer); autoSubmitRetryTimer = null;
}
// Auto-submit must never be one-shot: if the submit request fails
// (network drop, server waking up), keep retrying with the quiz locked
// instead of leaving it open at 3/3 warnings.
function scheduleAutoSubmitRetry() {
  clearTimeout(autoSubmitRetryTimer);
  autoSubmitRetryTimer = setTimeout(() => {
    if (quiz && !quizSubmitted && !submitting) submitQuiz();
  }, 2500);
}
function showProctorNotice(msg) {
  $("proctorWarning").textContent = msg;
  $("proctorWarning").classList.remove("hidden");
}
const pendingWarningUploads = [];
function captureSnapshot() {
  // One still frame from the live camera preview (mirrored to match what
  // the student sees), small JPEG so the upload stays light.
  try {
    const video = $("cameraPreview");
    if (!video.srcObject || video.readyState < 2 || !video.videoWidth) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = Math.max(1, Math.round(320 * video.videoHeight / video.videoWidth));
    const ctx = canvas.getContext("2d");
    ctx.translate(canvas.width, 0); ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.6);
  } catch { return null; }
}
function reportWarningProof(reason, type) {
  if (!quiz || !quiz.quiz_id) return;
  const upload = fetch(API + "/api/warnings", {
    method: "POST", credentials: "include", keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ quiz_id: quiz.quiz_id,
      warning_type: type || "warning", reason, photo: captureSnapshot() }),
  }).catch(() => { /* proof upload must never break the quiz */ });
  pendingWarningUploads.push(upload);
}
function hasProctorOption(option) {
  return proctor.enabled && proctor.options.includes(option);
}
const WARNING_OPTION = {
  phone: "phone_detection", "second-person": "second_person",
  "no-face": "no_face", "loud-audio": "loud_audio",
  "tab-switch": "tab_switch", "window-blur": "tab_switch",
  "fullscreen-exit": "fullscreen", "look-away": "look_away",
  "low-light": "low_light", "multiple-tabs": "multiple_tabs",
  screenshot: "screenshot", headphones: "headphones",
};
function addWarning(reason, type) {
  if (!proctor.active || proctor.autoSubmitted) return;
  // Central guard: an unselected check can never warn.
  let option = WARNING_OPTION[type];
  if (!option && String(type || "").startsWith("camera")) option = "camera";
  if (!option && String(type || "").startsWith("microphone"))
    option = "microphone";
  if (option && !hasProctorOption(option)) return;
  proctor.warnings++;
  // Proof upload / UI updates must never block the auto-submit below.
  try { reportWarningProof(reason, type); } catch { /* proof is best-effort */ }
  try { updateProctorUI(); } catch { /* ignore */ }
  if (proctor.warnings >= MAX_WARNINGS) {
    proctor.autoSubmitted = true;
    try {
      showProctorNotice(`Warning ${MAX_WARNINGS}/${MAX_WARNINGS}: ${reason}. ` +
        "Maximum warnings reached. Your quiz is being auto-submitted.");
      lockQuizUI();
    } catch { /* ignore */ }
    submitQuiz();
  } else {
    try {
      showProctorNotice(`Warning ${proctor.warnings}/${MAX_WARNINGS}: ${reason}. ` +
        `The quiz will auto-submit at ${MAX_WARNINGS} warnings.`);
    } catch { /* ignore */ }
  }
}
function blockAction(e) {
  if (!proctor.active || !hasProctorOption("copy_paste")) return;
  e.preventDefault();
  showProctorNotice("Copy, paste and right-click are disabled in Proctored Mode.");
}
document.addEventListener("contextmenu", blockAction);
document.addEventListener("copy", blockAction);
document.addEventListener("cut", blockAction);
document.addEventListener("paste", blockAction);
document.addEventListener("keydown", (e) => {
  if (!proctor.active || !hasProctorOption("copy_paste")) return;
  if ((e.ctrlKey || e.metaKey) && ["c", "v", "x", "u", "p"].includes(e.key.toLowerCase())) {
    blockAction(e);
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    proctor.away = false;
    // Back on the quiz tab with maximum warnings: make sure the
    // auto-submit actually goes through (timers are throttled while
    // the tab is hidden, so a retry may not have fired yet).
    if (quiz && !quizSubmitted && !submitting &&
        proctor.warnings >= MAX_WARNINGS) submitQuiz();
    return;
  }
  if (!proctor.active || !hasProctorOption("tab_switch")) return;
  if (!proctor.away) { proctor.away = true; addWarning("Tab switch detected", "tab-switch"); }
});
window.addEventListener("blur", () => {
  if (!proctor.active || proctor.away ||
      !hasProctorOption("tab_switch")) return;
  proctor.away = true;
  addWarning("Quiz window lost focus", "window-blur");
});
window.addEventListener("focus", () => { proctor.away = false; });
document.addEventListener("fullscreenchange", () => {
  if (!proctor.active || !hasProctorOption("fullscreen")) return;
  if (!document.fullscreenElement) addWarning("Fullscreen was exited", "fullscreen-exit");
});

async function startCameraMic() {
  const needCamera = hasProctorOption("camera");
  const needMic = hasProctorOption("microphone");
  const needDetection = ["phone_detection", "second_person", "no_face",
    "look_away", "low_light"].some(hasProctorOption);
  $("cameraPreview").classList.toggle("hidden", !needCamera);
  if (!needCamera) $("cameraStatus").textContent = "Camera: not required";
  if (!needMic) {
    $("micStatus").textContent = "Microphone: not required";
    $("audioStatus").textContent = "Audio: not required";
  }
  if (!needDetection)
    $("detectionStatus").textContent = "AI proctoring: detection not selected";
  if (!needCamera && !needMic) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (needCamera) {
      $("cameraStatus").textContent = "Camera: not available in this browser";
      addWarning("Camera is not available", "camera-unavailable");
    }
    if (needMic) {
      $("micStatus").textContent = "Microphone: not available in this browser";
      addWarning("Microphone is not available", "microphone-unavailable");
    }
    if (needDetection)
      $("detectionStatus").textContent = "AI proctoring: no camera, detection off";
    return;
  }
  // Request each selected device separately: denying the microphone
  // must not kill a selected camera check, and vice versa.
  const stream = new MediaStream();
  if (needCamera) {
    try {
      const cam = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 },
                 height: { ideal: 720 } } });
      cam.getVideoTracks().forEach((t) => stream.addTrack(t));
    } catch {
      $("cameraStatus").textContent = "Camera: access denied / off";
      addWarning("Camera access was denied or the camera is off",
                 "camera-denied");
    }
  }
  if (needMic) {
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        // Auto-gain ON boosts quiet speech so loud talking is
        // measurable; echo/noise processing off so voice is not
        // filtered away before the analyser.
        audio: { echoCancellation: false, noiseSuppression: false,
                 autoGainControl: true } });
      mic.getAudioTracks().forEach((t) => stream.addTrack(t));
    } catch {
      $("micStatus").textContent = "Microphone: access denied / off";
      addWarning("Microphone access was denied or the microphone is off",
                 "microphone-denied");
    }
  }
  proctor.stream = stream;
  if (!proctor.active) { stopCameraMic(); return; }
  const vTrack = stream.getVideoTracks()[0];
  const aTrack = stream.getAudioTracks()[0];
  if (needCamera) {
    $("cameraPreview").srcObject = stream;
    $("cameraStatus").textContent = vTrack ? "Camera: On" : "Camera: not found";
    if (vTrack) {
      vTrack.onended = () => { $("cameraStatus").textContent = "Camera: Off"; addWarning("Camera was turned off", "camera-off"); };
      vTrack.onmute = () => { $("cameraStatus").textContent = "Camera: Off"; addWarning("Camera was turned off", "camera-off"); };
      vTrack.onunmute = () => { $("cameraStatus").textContent = "Camera: On"; };
    }
  }
  if (needMic) {
    $("micStatus").textContent = aTrack ? "Microphone: On" : "Microphone: not found";
    if (aTrack) {
      aTrack.onended = () => { $("micStatus").textContent = "Microphone: Off"; addWarning("Microphone was turned off", "microphone-off"); };
      aTrack.onmute = () => { $("micStatus").textContent = "Microphone: Off"; addWarning("Microphone was turned off", "microphone-off"); };
      aTrack.onunmute = () => { $("micStatus").textContent = "Microphone: On"; };
      startMicLevel(stream);
    }
  }
  if (needDetection && vTrack) setupDetection();
  else if (needDetection)
    $("detectionStatus").textContent = "AI proctoring: no camera, detection off";
  if (hasProctorOption("headphones")) startHeadphoneCheck();
}
function ensureAudioContext() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!proctor.audioCtx || proctor.audioCtx.state === "closed")
      proctor.audioCtx = new Ctx();
    if (proctor.audioCtx.state === "suspended")
      proctor.audioCtx.resume().catch(() => {});
    return proctor.audioCtx;
  } catch { return null; }
}
// Any tap/click during the quiz also resumes a suspended context.
document.addEventListener("pointerdown", () => {
  if (proctor.active) ensureAudioContext();
});
function startMicLevel(stream) {
  try {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    // Float samples measure quiet speech far more precisely than the
    // byte data (whose smallest step is 1/128); byte data is fallback.
    const floatData = analyser.getFloatTimeDomainData
      ? new Float32Array(analyser.fftSize) : null;
    const byteData = new Uint8Array(analyser.fftSize);
    proctor.micTimer = setInterval(() => {
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      let peak = 0, sumSq = 0;
      if (floatData) {
        analyser.getFloatTimeDomainData(floatData);
        floatData.forEach((d) => {
          peak = Math.max(peak, Math.abs(d)); sumSq += d * d;
        });
      } else {
        analyser.getByteTimeDomainData(byteData);
        byteData.forEach((v) => {
          const d = (v - 128) / 128;
          peak = Math.max(peak, Math.abs(d)); sumSq += d * d;
        });
      }
      const rms = Math.sqrt(sumSq / analyser.fftSize); // 0..1 loudness
      // Peak-aware level: speech peaks are much higher than its RMS.
      const level = window.ProctorDetection
        ? window.ProctorDetection.audioLevel(rms, peak) : rms;
      $("micLevelBar").style.width = `${Math.min(100, peak * 200)}%`;
      $("micLevelBar").style.background =
        level > LOUD_THRESHOLD ? "var(--bad)" : "var(--ok)";
      if (proctor.active && !hasProctorOption("loud_audio")) {
        $("audioStatus").textContent =
          "Audio: microphone on (loud-audio warning not selected)";
      } else if (proctor.active && proctor.loudMonitor) {
        const issue = proctor.loudMonitor.observe(level);
        const pct = Math.round(level * 100);
        if (issue) {
          $("audioStatus").textContent =
            `Audio: loud sound detected (warning given, level ${pct}%)`;
          addWarning(issue.reason, issue.type || "loud-audio");
        } else if (level > LOUD_THRESHOLD) {
          $("audioStatus").textContent =
            `Audio: too loud, please stay silent... (level ${pct}%)`;
        } else {
          $("audioStatus").textContent = `Audio: normal (level ${pct}%)`;
        }
      }
    }, 80);
  } catch { /* level meter is optional */ }
}
// ---- AI camera detection: second person / mobile phone / no face --------
// Runs entirely in the browser on the live preview: FaceDetector API
// (built into Chrome) for faces, COCO-SSD (TensorFlow.js, loaded lazily)
// for person/mobile-phone objects. No continuous recording; a snapshot
// is sent to the Admin only when a warning is actually given.
// If neither detector is available (offline / unsupported browser), the
// quiz continues with camera preview only and the status line says so.
function loadScript(src, timeoutMs = 30000) {
  // Dedupe: a retry must not append the same CDN script again.
  const existing = document.querySelector(`script[src="${src}"]`);
  if (existing && existing.dataset.loaded) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const el = existing || document.createElement("script");
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    el.addEventListener("load", () => {
      clearTimeout(timer); el.dataset.loaded = "1"; resolve();
    }, { once: true });
    el.addEventListener("error", () => {
      clearTimeout(timer); el.remove(); reject(new Error("load failed"));
    }, { once: true });
    if (!existing) { el.src = src; document.head.appendChild(el); }
  });
}
// Load TF.js + COCO-SSD + BlazeFace once (shared promise). Called as
// soon as the instructions screen shows, so the ~18 MB lite model is
// usually ready before the quiz starts instead of loading while the
// student is already answering. Failures clear the promise so the
// next call retries (the old code gave up permanently on one slow /
// failed CDN load, and the heavy mobilenet_v2 weights often never
// finished on a phone connection - lite loads far faster).
function loadDetectionModels() {
  if (proctor.cocoModel && proctor.blazeModel) return Promise.resolve();
  if (proctor.modelPromise) return proctor.modelPromise;
  proctor.modelPromise = (async () => {
    if ("FaceDetector" in window && !proctor.faceDetector) {
      try { proctor.faceDetector = new window.FaceDetector({ fastMode: false }); }
      catch { proctor.faceDetector = null; }
    }
    // es2017 bundle: the default tf.min.js regenerator-runtime uses
    // the Function constructor, which our CSP (no unsafe-eval)
    // blocks - that silently killed all detection in Chrome.
    // BlazeFace pinned 0.0.7: 0.1.0 does not exist on npm (404).
    if (!window.tf)
      await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.17.0/dist/tf.es2017.min.js");
    if (window.tf && window.tf.ready) await window.tf.ready();
    await Promise.allSettled([
      window.cocoSsd ? Promise.resolve()
        : loadScript("https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js"),
      window.blazeface ? Promise.resolve()
        : loadScript("https://cdn.jsdelivr.net/npm/@tensorflow-models/blazeface@0.0.7/dist/blazeface.min.js"),
    ]);
    await Promise.allSettled([
      (async () => {
        if (!window.cocoSsd || proctor.cocoModel) return;
        proctor.cocoModel = await window.cocoSsd.load({ base: "lite_mobilenet_v2" });
      })(),
      (async () => {
        // BlazeFace runs even when native FaceDetector exists: the two
        // miss different second faces, and we take the higher count.
        if (!window.blazeface || proctor.blazeModel) return;
        proctor.blazeModel = await window.blazeface.load();
      })(),
    ]);
    if (!proctor.cocoModel && !proctor.blazeModel && !proctor.faceDetector)
      throw new Error("detection models unavailable");
  })().catch((err) => { proctor.modelPromise = null; throw err; });
  return proctor.modelPromise;
}
async function setupDetection() {
  const status = (t) => { $("detectionStatus").textContent = t; };
  status("AI proctoring: loading detection models...");
  try { await loadDetectionModels(); } catch { /* retry below */ }
  if (!proctor.active) return;
  if (!proctor.faceDetector && !proctor.blazeModel && !proctor.cocoModel) {
    status("AI proctoring: models loading, retrying...");
    clearTimeout(proctor.detectRetryTimer);
    proctor.detectRetryTimer = setTimeout(() => {
      if (proctor.active) setupDetection();
    }, 6000);
    return;
  }
  // Partial load (e.g. faces only, phone model still missing): start
  // watching now and keep retrying the missing model in background.
  if (!proctor.cocoModel && (hasProctorOption("phone_detection") ||
      hasProctorOption("second_person"))) {
    clearTimeout(proctor.detectRetryTimer);
    proctor.detectRetryTimer = setTimeout(() => {
      if (proctor.active) setupDetection();
    }, 8000);
  }
  const watching = ["phone_detection", "second_person", "no_face",
    "look_away", "low_light"].filter(hasProctorOption)
    .map((o) => PROCTOR_OPTION_LABELS[o].toLowerCase()).join(", ");
  status(`AI proctoring: watching - ${watching}`);
  clearInterval(proctor.detectTimer);
  proctor.detectTimer = setInterval(runDetection, 600);
  runDetection();
}
// Draw the full camera frame to a 640px canvas for the models. Passing
// the <video> element directly gave inconsistent input size across
// browsers (preview element is small/cropped by CSS); a fixed canvas
// is what COCO-SSD/BlazeFace expect and keeps small phones visible.
function detectionFrame(video) {
  if (!proctor.frameCanvas) proctor.frameCanvas = document.createElement("canvas");
  const c = proctor.frameCanvas;
  const w = 640, h = Math.max(240, Math.round(640 * video.videoHeight / video.videoWidth));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  c.getContext("2d").drawImage(video, 0, 0, w, h);
  return c;
}
async function runDetection() {
  if (!proctor.active || proctor.detecting || !window.ProctorDetection) return;
  const video = $("cameraPreview");
  if (!video.srcObject || video.readyState < 2 || !video.videoWidth) return;
  proctor.detecting = true;
  try {
    const frame = detectionFrame(video);
    let faceCount = null, personCount = null, phoneDetected = false, phoneScore = 0;
    let lookAway = false, brightness = null;
    if (hasProctorOption("low_light")) {
      try {
        const ctx = frame.getContext("2d");
        brightness = window.ProctorDetection.frameBrightness(
          ctx.getImageData(0, 0, frame.width, frame.height).data);
      } catch { brightness = null; }
    }
    const faceCounts = [];
    if (proctor.faceDetector) {
      try { faceCounts.push((await proctor.faceDetector.detect(frame)).length); }
      catch { /* native detector hiccup: BlazeFace may still count */ }
    }
    if (proctor.blazeModel) {
      try {
        const faces = await proctor.blazeModel.estimateFaces(frame, false);
        faceCounts.push(faces.length);
        if (hasProctorOption("look_away") && faces.length === 1 &&
            faces[0].landmarks)
          lookAway = window.ProctorDetection.headTurned(faces[0].landmarks);
      } catch { /* keep native count */ }
    }
    if (faceCounts.length) faceCount = Math.max(...faceCounts);
    if (proctor.cocoModel) {
      try {
        const preds = await proctor.cocoModel.detect(frame, 20, 0.2);
        ({ personCount, phoneDetected, phoneScore } =
          window.ProctorDetection.summarizePredictions(preds));
      } catch { personCount = null; }
    }
    if (!proctor.active) return;
    const issue = window.ProctorDetection.evaluateFrame(
      { faceCount, personCount, phoneDetected, lookAway, brightness },
      proctor.options);
    const counts =
      `${faceCount == null ? "?" : faceCount} face(s), ` +
      `${personCount == null ? "?" : personCount} person(s) in camera`;
    $("detectionStatus").textContent = issue
      ? `AI proctoring: ${issue.reason}` +
        (issue.type === "phone" && phoneScore
          ? ` (${Math.round(phoneScore * 100)}% confidence)` : "") +
        ` - ${counts}`
      : `AI proctoring: watching - ${counts}`;
    const warn = proctor.tracker && proctor.tracker.observe(issue);
    if (warn) addWarning(warn.reason, warn.type);
  } finally {
    proctor.detecting = false;
  }
}
function stopDetection() {
  clearInterval(proctor.detectTimer); proctor.detectTimer = null;
  clearTimeout(proctor.detectRetryTimer); proctor.detectRetryTimer = null;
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
// Screenshot shortcuts (best effort): browsers cannot detect every
// OS screenshot (or a photo taken with another phone), but common
// keyboard shortcuts can be caught. PrintScreen fires on keyup in
// most browsers; the clipboard is cleared where allowed.
let lastScreenshotWarnAt = 0;
function screenshotShortcut(e) {
  if (!proctor.active || !hasProctorOption("screenshot")) return;
  const key = (e.key || "").toLowerCase();
  const combo = key === "printscreen" ||
    ((e.metaKey || e.ctrlKey) && e.shiftKey &&
     ["3", "4", "5", "s"].includes(key));
  if (!combo) return;
  e.preventDefault();
  const now = Date.now();
  if (now - lastScreenshotWarnAt < 5000) return;
  lastScreenshotWarnAt = now;
  try { navigator.clipboard.writeText("").catch(() => {}); } catch { /* ignore */ }
  addWarning("Screenshot shortcut detected", "screenshot");
}
document.addEventListener("keydown", screenshotShortcut);
document.addEventListener("keyup", screenshotShortcut);

// Multiple tabs: BroadcastChannel + localStorage heartbeat. Another
// tab of this browser starting/opening the same quiz warns in both.
// (A different browser/device cannot be detected this way.)
const proctorTabId = Math.random().toString(36).slice(2);
let proctorChannel = null, proctorTabTimer = null, lastMultiTabWarnAt = 0;
function warnMultipleTabs() {
  const now = Date.now();
  if (now - lastMultiTabWarnAt < 15000) return;
  lastMultiTabWarnAt = now;
  addWarning("Quiz is open in multiple tabs", "multiple-tabs");
}
function startMultipleTabCheck() {
  if (!hasProctorOption("multiple_tabs") || !quiz) return;
  const key = `aiQuizActiveTab:${quiz.quiz_id}`;
  const beat = () => {
    try {
      const other = JSON.parse(localStorage.getItem(key) || "null");
      if (other && other.id !== proctorTabId &&
          Date.now() - other.at < 4000) warnMultipleTabs();
      localStorage.setItem(key, JSON.stringify(
        { id: proctorTabId, at: Date.now() }));
    } catch { /* storage unavailable: BroadcastChannel still works */ }
  };
  beat();
  proctorTabTimer = setInterval(beat, 2000);
  try {
    proctorChannel = new BroadcastChannel("ai-quiz-proctor");
    proctorChannel.onmessage = (e) => {
      if (e.data && e.data.quiz_id === quiz.quiz_id &&
          e.data.id !== proctorTabId) {
        warnMultipleTabs();
        proctorChannel.postMessage(
          { quiz_id: quiz.quiz_id, id: proctorTabId, reply: true });
      }
    };
    proctorChannel.postMessage({ quiz_id: quiz.quiz_id, id: proctorTabId });
  } catch { /* BroadcastChannel unsupported: heartbeat above covers it */ }
}
function stopMultipleTabCheck() {
  clearInterval(proctorTabTimer); proctorTabTimer = null;
  if (proctorChannel) { proctorChannel.close(); proctorChannel = null; }
  try {
    if (quiz) {
      const key = `aiQuizActiveTab:${quiz.quiz_id}`;
      const other = JSON.parse(localStorage.getItem(key) || "null");
      if (other && other.id === proctorTabId) localStorage.removeItem(key);
    }
  } catch { /* ignore */ }
}

// Headphones (best effort): browsers cannot tell whether headphones
// are being worn. We can only notice a headphone/headset/earbud
// audio device that the browser exposes by name (labels usually
// appear only after microphone permission). Wired headphones with a
// generic name will not be detected - the status line says so.
let headphoneTimer = null, lastHeadphoneWarnAt = 0;
async function checkHeadphones() {
  if (!proctor.active || !hasProctorOption("headphones")) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const found = devices.find((d) =>
      /headphone|headset|earbud|earphone|airpods|buds/i.test(d.label || ""));
    if (found) {
      const now = Date.now();
      if (now - lastHeadphoneWarnAt >= 30000) {
        lastHeadphoneWarnAt = now;
        addWarning("Headphone/headset device detected", "headphones");
      }
    }
  } catch { /* device list unavailable */ }
}
function startHeadphoneCheck() {
  checkHeadphones();
  clearInterval(headphoneTimer);
  headphoneTimer = setInterval(checkHeadphones, 10000);
  if (navigator.mediaDevices)
    navigator.mediaDevices.ondevicechange = checkHeadphones;
}
function stopHeadphoneCheck() {
  clearInterval(headphoneTimer); headphoneTimer = null;
  if (navigator.mediaDevices) navigator.mediaDevices.ondevicechange = null;
}

async function startProctor() {
  proctor.enabled = !!quizSettings.proctored;
  proctor.options = normalizeProctorOptions(quizSettings.proctor_options);
  proctor.warnings = 0; proctor.away = false; proctor.autoSubmitted = false;
  $("proctorWarning").classList.add("hidden");
  $("proctorBar").classList.toggle("hidden", !proctor.enabled);
  $("quizSection").classList.toggle("proctored", proctor.enabled);
  clearInterval(proctor.watchdogTimer); proctor.watchdogTimer = null;
  if (!proctor.enabled) return;
  proctor.active = true;
  // Watchdog: whatever path gave the warnings, once the count reaches
  // the maximum the quiz auto-submits. This also covers a submit call
  // swallowed because another submit was already in flight and failed.
  proctor.watchdogTimer = setInterval(() => {
    if (quiz && !quizSubmitted && !submitting &&
        proctor.warnings >= MAX_WARNINGS) submitQuiz();
  }, 1000);
  updateProctorUI();
  $("cameraStatus").textContent = hasProctorOption("camera")
    ? "Camera: starting..." : "Camera: not required";
  $("micStatus").textContent = hasProctorOption("microphone")
    ? "Microphone: starting..." : "Microphone: not required";
  $("detectionStatus").textContent =
    ["phone_detection", "second_person", "no_face", "look_away",
     "low_light"].some(hasProctorOption)
      ? "AI proctoring: starting detection..."
      : "AI proctoring: detection not selected";
  $("audioStatus").textContent = hasProctorOption("loud_audio")
    ? "Audio: listening for loud sound..." : "Audio: not required";
  if (hasProctorOption("fullscreen")) {
    try {
      await document.documentElement.requestFullscreen();
    } catch {
      showProctorNotice("Fullscreen could not be started. Please keep this tab in focus during the quiz.");
    }
  }
  startMultipleTabCheck();
  startCameraMic();
  if (hasProctorOption("headphones") && !hasProctorOption("camera") &&
      !hasProctorOption("microphone")) startHeadphoneCheck();
}
function stopProctor() {
  const wasActive = proctor.active;
  proctor.active = false;
  stopMultipleTabCheck();
  stopHeadphoneCheck();
  stopCameraMic();
  $("quizSection").classList.remove("proctored");
  if (wasActive && hasProctorOption("fullscreen") &&
      document.fullscreenElement && document.exitFullscreen) {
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
  $("usernameLabel").textContent = isAdmin ? "Username / Email" : "Email or PRN / User ID";
  $("username").placeholder = isAdmin
    ? "Enter username or email"
    : "Enter your email or PRN (same password for both)";
  $("loginError").classList.add("hidden");
  $("loginMsg").classList.add("hidden");
  // Switching Admin/Student tab restarts the OTP flow for that role.
  if (!$("forgotForm").classList.contains("hidden")) {
    forgotResetStep(false);
  }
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
function showAuthForm(which) {
  // Exactly one of login / signup / forgot-password is visible.
  $("loginForm").classList.toggle("hidden", which !== "login");
  $("signupForm").classList.toggle("hidden", which !== "signup");
  $("forgotForm").classList.toggle("hidden", which !== "forgot");
  $("signupPrompt").classList.toggle("hidden", which !== "login");
}
$("showSignupBtn").onclick = () => showAuthForm("signup");
$("hideSignupBtn").onclick = () => showAuthForm("login");

// ---- Forgot Password (Admin + Student): OTP to registered email -------
// The server reply is deliberately generic (it never says whether
// the account exists), so the UI just shows it and moves to the
// code step. Role follows the selected Admin/Student login tab.
function forgotResetStep(show) {
  $("forgotCodeStep").classList.toggle("hidden", !show);
  $("forgotSendBtn").classList.toggle("hidden", show);
  $("forgotResetBtn").classList.toggle("hidden", !show);
  $("forgotResendRow").classList.toggle("hidden", !show);
}
function forgotMessage(text, isError) {
  $("forgotError").textContent = isError ? text : "";
  $("forgotError").classList.toggle("hidden", !isError);
  $("forgotMsg").textContent = isError ? "" : text;
  $("forgotMsg").classList.toggle("hidden", isError);
}
$("showForgotBtn").onclick = () => {
  $("forgotIdentifier").value = $("username").value.trim();
  ["forgotCode", "forgotNewPassword", "forgotConfirmPassword"]
    .forEach((id) => { $(id).value = ""; });
  forgotResetStep(false);
  forgotMessage("", false);
  $("forgotMsg").classList.add("hidden");
  showAuthForm("forgot");
  $("forgotIdentifier").focus();
};
$("hideForgotBtn").onclick = () => showAuthForm("login");
async function sendForgotCode() {
  const identifier = $("forgotIdentifier").value.trim();
  if (!identifier) {
    forgotMessage("Please enter your username / PRN or registered email.", true);
    return;
  }
  $("forgotSendBtn").disabled = true;
  $("forgotResendBtn").disabled = true;
  try {
    const res = await api("/api/forgot-password", { method: "POST",
      body: JSON.stringify({ identifier, role: loginRole }) });
    forgotMessage(res.message, false);
    forgotResetStep(true);
    $("forgotCode").focus();
  } catch (err) {
    forgotMessage(err.message, true);
  } finally {
    $("forgotSendBtn").disabled = false;
    $("forgotResendBtn").disabled = false;
  }
}
$("forgotForm").onsubmit = async (e) => {
  e.preventDefault();
  // Enter key: send the code first, then verify it.
  if ($("forgotCodeStep").classList.contains("hidden")) {
    await sendForgotCode();
  } else {
    $("forgotResetBtn").click();
  }
};
$("forgotResendBtn").onclick = sendForgotCode;
$("forgotResetBtn").onclick = async () => {
  const code = $("forgotCode").value.replace(/\D/g, "");
  const newPassword = $("forgotNewPassword").value;
  if (code.length !== 6) {
    forgotMessage("Please enter the 6-digit code sent to your registered email.", true);
    return;
  }
  if (newPassword.length < 8) {
    forgotMessage("New password must be at least 8 characters.", true);
    return;
  }
  if (newPassword !== $("forgotConfirmPassword").value) {
    forgotMessage("New password and confirm password do not match.", true);
    return;
  }
  $("forgotResetBtn").disabled = true;
  try {
    const res = await api("/api/reset-password", { method: "POST",
      body: JSON.stringify({
        identifier: $("forgotIdentifier").value.trim(),
        role: loginRole, code, new_password: newPassword,
        confirm_password: $("forgotConfirmPassword").value }) });
    ["forgotCode", "forgotNewPassword", "forgotConfirmPassword", "password"]
      .forEach((id) => { $(id).value = ""; });
    $("username").value = $("forgotIdentifier").value.trim();
    showAuthForm("login");
    $("loginError").classList.add("hidden");
    $("loginMsg").textContent = res.message;
    $("loginMsg").classList.remove("hidden");
    $("password").focus();
  } catch (err) {
    forgotMessage(err.message, true);
  } finally {
    $("forgotResetBtn").disabled = false;
  }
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
      contact_number: $("signupContact").value.trim(),
      branch: cohortValue("signupBranch", "signupBranchOther"),
      class_name: cohortValue("signupClass", "signupClassOther"),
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
// ---- Admin Settings: change own username/email/password ----------------
// Current password is always required (checked on the server); the new
// password is optional - blank keeps the current one.
function loadAdminSettings() {
  if (!isAdminUser()) return;
  $("adminSettingsCurrent").textContent = currentUser.username;
  $("adminSettingsUsername").value = currentUser.username;
  $("adminSettingsEmail").value = currentUser.email ||
    (currentUser.username.includes("@") ? currentUser.username : "");
  ["adminSettingsCurrentPassword", "adminSettingsNewPassword",
   "adminSettingsConfirmPassword", "adminSettingsOtp"]
    .forEach((id) => { $(id).value = ""; });
  $("adminSettingsError").classList.add("hidden");
  $("adminSettingsMsg").classList.add("hidden");
}
$("adminSettingsForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = $("adminSettingsError"), msg = $("adminSettingsMsg");
  err.classList.add("hidden"); msg.classList.add("hidden");
  const newPassword = $("adminSettingsNewPassword").value;
  if (newPassword !== $("adminSettingsConfirmPassword").value) {
    err.textContent = "New password and confirm password do not match.";
    err.classList.remove("hidden");
    return;
  }
  if (newPassword && $("adminSettingsOtp").value.trim().length !== 6) {
    err.textContent = "OTP is required to change your password. " +
      "Click Send OTP, then enter the 6-digit code sent to your " +
      "registered email.";
    err.classList.remove("hidden");
    return;
  }
  try {
    const res = await api("/api/admin/settings", { method: "PUT",
      body: JSON.stringify({
        username: $("adminSettingsUsername").value.trim(),
        email: $("adminSettingsEmail").value.trim(),
        current_password: $("adminSettingsCurrentPassword").value,
        new_password: newPassword,
        otp_code: $("adminSettingsOtp").value.trim(),
      })});
    currentUser = res.user;
    renderUserBadge();
    loadAdminSettings();
    msg.textContent = res.message;
    msg.classList.remove("hidden");
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove("hidden");
  }
};
async function sendSettingsOtp(btn, url, currentPasswordId,
                               newPasswordId, err, msg) {
  err.classList.add("hidden"); msg.classList.add("hidden");
  if (!$(currentPasswordId).value || !$(newPasswordId).value) {
    err.textContent = "Fill Current Password and New Password " +
      "first, then click Send OTP.";
    err.classList.remove("hidden");
    return;
  }
  const oldText = btn.textContent;
  btn.disabled = true; btn.textContent = "Sending OTP...";
  try {
    const res = await api(url, { method: "POST", body: JSON.stringify({
      current_password: $(currentPasswordId).value })});
    msg.textContent = res.message;
    msg.classList.remove("hidden");
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false; btn.textContent = oldText;
  }
}
$("adminSettingsSendOtpBtn").onclick = (e) => sendSettingsOtp(
  e.currentTarget, "/api/admin/settings/send-otp",
  "adminSettingsCurrentPassword", "adminSettingsNewPassword",
  $("adminSettingsError"), $("adminSettingsMsg"));
// ---- Student Settings: change own password with email OTP -------------
function loadStudentSettings() {
  if (!currentUser || currentUser.role !== "student") return;
  $("studentSettingsUsername").textContent = currentUser.username;
  $("studentSettingsEmail").textContent =
    currentUser.email || "Not registered - ask your Admin to add it";
  ["studentSettingsCurrentPassword", "studentSettingsNewPassword",
   "studentSettingsConfirmPassword", "studentSettingsOtp"]
    .forEach((id) => { $(id).value = ""; });
  $("studentSettingsError").classList.add("hidden");
  $("studentSettingsMsg").classList.add("hidden");
}
$("studentSettingsSendOtpBtn").onclick = (e) => sendSettingsOtp(
  e.currentTarget, "/api/student/change-password/send-otp",
  "studentSettingsCurrentPassword", "studentSettingsNewPassword",
  $("studentSettingsError"), $("studentSettingsMsg"));
$("studentSettingsForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = $("studentSettingsError"), msg = $("studentSettingsMsg");
  err.classList.add("hidden"); msg.classList.add("hidden");
  const newPassword = $("studentSettingsNewPassword").value;
  const problem = newPassword.length < 8
    ? "New password must be at least 8 characters."
    : newPassword !== $("studentSettingsConfirmPassword").value
      ? "New password and confirm password do not match."
      : $("studentSettingsOtp").value.trim().length !== 6
        ? "Please enter the 6-digit OTP sent to your registered " +
          "email. Click Send OTP first if you have not received one."
        : "";
  if (problem) {
    err.textContent = problem;
    err.classList.remove("hidden");
    return;
  }
  try {
    const res = await api("/api/student/change-password",
      { method: "POST", body: JSON.stringify({
        current_password: $("studentSettingsCurrentPassword").value,
        new_password: newPassword,
        confirm_password: $("studentSettingsConfirmPassword").value,
        otp_code: $("studentSettingsOtp").value.trim(),
      })});
    currentUser = res.user;
    renderUserBadge();
    loadStudentSettings();
    msg.textContent = res.message;
    msg.classList.remove("hidden");
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove("hidden");
  }
};
$("logoutBtn").onclick = async () => {
  clearInterval(timerId); clearAutoSubmitTimers(); stopProctor();
  try { await api("/api/logout", { method: "POST", body: "{}" }); } catch { /* still log out locally */ }
  currentUser = null; quiz = null; lastResult = null;
  showLogin();
};
// ---- Admin notifications (bell icon + badge) ---------------------------
// The bell shows pending student account requests + warnings the Admin
// has not seen yet. It polls the server every 15 seconds (and on tab
// focus), so a new request/warning appears without refreshing the page.
// Clicking a notification row opens the relevant panel; opening Warning
// Proof marks warnings as seen and clears that part of the badge.
let notifTimer = null;
let notifCounts = { pending_requests: 0, new_warnings: 0, total: 0,
                    latest_warning_id: 0 };
let currentPanelId = null;
function seenWarningKey() {
  return "aiQuizSeenWarningId:" +
    (currentUser ? currentUser.username : "admin");
}
function seenWarningId() {
  try { return Math.max(0, parseInt(
    localStorage.getItem(seenWarningKey()) || "0", 10) || 0); }
  catch { return 0; }
}
function badgeText(n) { return n > 99 ? "99+" : String(n); }
function isAdminUser() {
  return !!currentUser &&
    String(currentUser.role || "").trim().toLowerCase() === "admin";
}
// Keep the bell visible for every logged-in Admin. Re-synced on panel
// changes and notification renders so a stale hidden class (e.g. from
// a cached page/session restore) can never leave the Admin bell-less.
function syncNotificationBell() {
  const wrap = $("notifWrap");
  if (wrap) wrap.classList.toggle("hidden", !isAdminUser());
}
function updateNavBadges() {
  const counts = { adminStudentsSection: notifCounts.pending_requests,
                   adminWarningsSection: notifCounts.new_warnings };
  document.querySelectorAll("#panelNav [data-panel]").forEach((btn) => {
    btn.querySelectorAll(".nav-badge").forEach((b) => b.remove());
    const n = counts[btn.dataset.panel] || 0;
    if (n > 0) {
      const badge = document.createElement("span");
      badge.className = "nav-badge";
      badge.textContent = badgeText(n);
      btn.appendChild(badge);
    }
  });
}
function renderNotifications() {
  syncNotificationBell();
  const total = notifCounts.total || 0;
  $("notifBadge").textContent = badgeText(total);
  $("notifBadge").classList.toggle("hidden", total <= 0);
  $("notifBtn").setAttribute("aria-label", total > 0
    ? `Notifications: ${notifCounts.pending_requests} new account ` +
      `requests, ${notifCounts.new_warnings} new warnings`
    : "Notifications: no new notifications");
  $("notifRequestsCount").textContent =
    badgeText(notifCounts.pending_requests || 0);
  $("notifWarningsCount").textContent =
    badgeText(notifCounts.new_warnings || 0);
  $("notifRequestsCount").classList.toggle(
    "zero", !(notifCounts.pending_requests > 0));
  $("notifWarningsCount").classList.toggle(
    "zero", !(notifCounts.new_warnings > 0));
  $("notifEmpty").classList.toggle("hidden", total > 0);
  updateNavBadges();
}
async function fetchNotifications() {
  if (!isAdminUser()) return;
  if (document.hidden) return; // no polling from a background tab
  try {
    const previousPending = notifCounts.pending_requests;
    notifCounts = await api(
      `/api/admin/notifications?since_warning_id=${seenWarningId()}`);
    renderNotifications();
    // Already looking at Warning Proof: show the new warning live
    // (loadWarningProof then marks it seen and clears the badge).
    if (currentPanelId === "adminWarningsSection" &&
        notifCounts.new_warnings > 0) loadWarningProof();
    // Already looking at Student Accounts and a request just arrived:
    // show it live. Only on a count change, so polling never wipes a
    // form the Admin is typing in.
    if (currentPanelId === "adminStudentsSection" &&
        notifCounts.pending_requests !== previousPending)
      loadAdminStudents();
  } catch { /* keep the last known counts; next poll retries */ }
}
function startNotificationPolling() {
  stopNotificationPolling();
  fetchNotifications();
  notifTimer = setInterval(fetchNotifications, 30000);
}
function stopNotificationPolling() {
  if (notifTimer) clearInterval(notifTimer);
  notifTimer = null;
  $("notifDropdown").classList.add("hidden");
  $("notifBtn").setAttribute("aria-expanded", "false");
}
function markWarningsSeen(latestId) {
  const latest = Math.max(seenWarningId(),
    Number(latestId) || 0, notifCounts.latest_warning_id || 0);
  try { localStorage.setItem(seenWarningKey(), String(latest)); }
  catch { /* badge still clears for this session below */ }
  notifCounts = { ...notifCounts, new_warnings: 0,
                  latest_warning_id: latest,
                  total: notifCounts.pending_requests || 0 };
  renderNotifications();
}
$("notifBtn").onclick = (e) => {
  e.stopPropagation();
  const dropdown = $("notifDropdown");
  const opening = dropdown.classList.contains("hidden");
  dropdown.classList.toggle("hidden", !opening);
  $("notifBtn").setAttribute("aria-expanded", String(opening));
  if (opening) fetchNotifications();
};
document.querySelectorAll("[data-notif-panel]").forEach((btn) => {
  btn.onclick = () => {
    $("notifDropdown").classList.add("hidden");
    $("notifBtn").setAttribute("aria-expanded", "false");
    showPanel(btn.dataset.notifPanel);
    if (btn.dataset.notifPanel === "adminStudentsSection")
      loadAdminStudents();
    if (btn.dataset.notifPanel === "adminWarningsSection")
      loadWarningProof();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
});
document.addEventListener("click", (e) => {
  if (!$("notifWrap").contains(e.target)) {
    $("notifDropdown").classList.add("hidden");
    $("notifBtn").setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) fetchNotifications();
});

// Only ONE panel is visible at a time: showing a panel hides every
// other panel, so the next/other panels never appear below it.
const PANEL_IDS = ["loginSection", "inputSection", "studentSection",
  "codeSection", "instructionsSection", "adminQuizzesSection",
  "adminStudentsSection", "adminWarningsSection", "studentDetailSection",
  "adminSettingsSection", "studentSettingsSection",
  "quizSection", "resultSection", "historySection"];
const DASHBOARD_PANELS = {
  admin: [["inputSection", "Add Notes"], ["adminQuizzesSection", "Published Quizzes"],
          ["adminStudentsSection", "Student Accounts"],
          ["historySection", "Student Attempts"],
          ["adminWarningsSection", "Warning Proof"],
          ["adminSettingsSection", "Admin Settings"]],
  student: [["studentSection", "Available Quizzes"],
            ["historySection", "My Previous Quizzes"],
            ["studentSettingsSection", "Student Settings"]],
};
function showPanel(panelId) {
  syncNotificationBell();
  currentPanelId = panelId;
  PANEL_IDS.forEach((id) => $(id).classList.toggle("hidden", id !== panelId));
  $("heroSection").classList.add("hidden");
  const nav = $("panelNav");
  const panels = currentUser ? (DASHBOARD_PANELS[currentUser.role] || []) : [];
  const onDashboard = panels.some(([id]) => id === panelId);
  nav.classList.toggle("hidden", !onDashboard);
  if (onDashboard) {
    nav.innerHTML = panels.map(([id, label]) =>
      `<button type="button" data-panel="${id}"${id === panelId ? ' class="active"' : ""}>${label}</button>`).join("");
    nav.querySelectorAll("[data-panel]").forEach((b) => {
      b.onclick = () => {
        showPanel(b.dataset.panel);
        if (b.dataset.panel === "historySection") loadHistory();
        if (b.dataset.panel === "adminWarningsSection") loadWarningProof();
        if (b.dataset.panel === "adminStudentsSection") loadAdminStudents();
        if (b.dataset.panel === "adminSettingsSection") loadAdminSettings();
        if (b.dataset.panel === "studentSettingsSection") loadStudentSettings();
        window.scrollTo({ top: 0, behavior: "smooth" });
      };
    });
    updateNavBadges();
  }
}
function showLogin() {
  pendingQuiz = null;
  stopNotificationPolling();
  $("notifWrap").classList.add("hidden");
  showPanel("loginSection");
  $("userBadge").classList.add("hidden");
  $("logoutBtn").classList.add("hidden");
  setStep(0);
}
function renderUserBadge() {
  if (!currentUser) return;
  $("userBadge").innerHTML =
    `${esc(currentUser.display_name || currentUser.username)} <span class="role-pill">${esc(currentUser.role)}</span>` +
    (currentUser.role === "student" && currentUser.branch
      ? ` <span class="role-pill">${esc(currentUser.branch)} / ${esc(currentUser.class_name || "-")}</span>` : "");
}
function showDashboard() {
  pendingQuiz = null;
  const isAdmin = isAdminUser();
  showPanel(isAdmin ? "inputSection" : "studentSection");
  renderUserBadge();
  $("userBadge").classList.remove("hidden");
  $("logoutBtn").classList.remove("hidden");
  // Notification bell is Admin-only; polling starts on login and
  // stops on logout (showLogin).
  syncNotificationBell();
  if (isAdmin) startNotificationPolling();
  else stopNotificationPolling();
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
function cohortText(q) {
  const branch = (q.branches && q.branches.length)
    ? q.branches.join(", ") : (q.branch || "All Branches");
  const cls = (q.classes && q.classes.length)
    ? q.classes.join(", ") : (q.class_name || "All Classes");
  return `For: ${branch} / ${cls}`;
}
function selectedChecklist(containerId, allLabel) {
  const checked = [...document.querySelectorAll(
    `#${containerId} input[type="checkbox"]:checked`)].map((b) => b.value);
  return checked.includes(allLabel) ? [allLabel] : checked;
}
function setupChecklistDropdown(containerId, summaryId, allLabel) {
  const boxes = [...document.querySelectorAll(
    `#${containerId} input[type="checkbox"]`)];
  const allBox = boxes.find((b) => b.value === allLabel);
  if (!allBox) return;
  const update = (changed) => {
    if (changed === allBox && allBox.checked)
      boxes.forEach((b) => { if (b !== allBox) b.checked = false; });
    else if (changed && changed !== allBox && changed.checked)
      allBox.checked = false;
    if (!boxes.some((b) => b.checked)) allBox.checked = true;
    const selected = selectedChecklist(containerId, allLabel);
    $(summaryId).textContent = selected.join(", ");
  };
  boxes.forEach((b) => b.addEventListener("change", () => update(b)));
  update();
}
setupChecklistDropdown("quizBranch", "quizBranchSummary", "All Branches");
setupChecklistDropdown("quizClass", "quizClassSummary", "All Classes");
setupChecklistDropdown("editQuizBranch", "editQuizBranchSummary", "All Branches");
setupChecklistDropdown("editQuizClass", "editQuizClassSummary", "All Classes");
function setChecklist(containerId, summaryId, allLabel, values) {
  const selected = (values && values.length) ? values : [allLabel];
  document.querySelectorAll(`#${containerId} input[type="checkbox"]`)
    .forEach((b) => { b.checked = selected.includes(b.value); });
  $(summaryId).textContent = selectedChecklist(containerId, allLabel).join(", ");
}
// datetime-local <-> ISO helpers for Edit Quiz / Reschedule forms.
function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInputValue(value) {
  return value ? new Date(value).toISOString() : null;
}
document.addEventListener("click", (e) => {
  document.querySelectorAll(".checklist-dropdown[open]").forEach((d) => {
    if (!d.contains(e.target)) d.removeAttribute("open");
  });
});
function scheduleText(q) {
  const fmt = (v) => new Date(v).toLocaleString();
  if (q.starts_at && q.ends_at)
    return `Schedule: ${fmt(q.starts_at)} to ${fmt(q.ends_at)}`;
  if (q.starts_at) return `Schedule: starts ${fmt(q.starts_at)}`;
  if (q.ends_at) return `Schedule: open until ${fmt(q.ends_at)}`;
  return "Schedule: open at any time";
}
function scheduleStatusLabel(q) {
  return { upcoming: "Upcoming", live: "Live now",
           ended: "Ended", open: "Open" }[q.schedule_status] || "Open";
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
      `${timerText(q)} &middot; Previous: ${q.allow_previous ? "Allowed" : "Not allowed"} &middot; ` +
      `Proctored: ${esc(proctorOptionsText(q))} &middot; ${esc(cohortText(q))}<br>` +
      `${esc(scheduleText(q))} &middot; <b>${esc(scheduleStatusLabel(q))}</b><br>` +
      `Published ${new Date(q.created_at).toLocaleString()}`;
    if (currentUser.role === "admin") {
      window._adminQuizzesById = Object.fromEntries(
        quizzes.map((q) => [q.quiz_id, q]));
      // Only the Admin sees each quiz's access code, to share with students.
      $("adminQuizList").innerHTML = quizzes.length ? quizzes.map((q) =>
        `<div class="quiz-item"><div><h3>${esc(q.title)}</h3>
         <div class="quiz-meta">${meta(q)}<br>Quiz Access Code:
         <span class="access-code">${esc(q.access_code || "-")}</span></div></div>
         <div class="quiz-actions"><span class="role-pill">${esc(scheduleStatusLabel(q))}</span>
         <button class="btn secondary" type="button" data-copy-code="${esc(q.access_code || "")}">Copy Code</button>
         <button class="btn secondary" type="button" data-edit-quiz="${esc(q.quiz_id)}">Edit Quiz</button>
         <button class="btn secondary" type="button" data-reschedule-quiz="${esc(q.quiz_id)}" data-quiz-title="${esc(q.title)}">Reschedule for Student</button>
         <button class="btn danger" type="button" data-delete-quiz="${esc(q.quiz_id)}" data-quiz-title="${esc(q.title)}">Delete Quiz</button></div></div>`).join("")
        : `<p class="muted">No quizzes published yet. Add notes above and generate your first quiz.</p>`;
      bindCopyButtons();
      bindDeleteButtons();
      bindEditQuizButtons();
      bindRescheduleButtons($("adminQuizList"));
    } else {
      $("quizList").innerHTML = quizzes.length ? quizzes.map((q) => {
        // One attempt only: a submitted quiz can never be restarted.
        const submitted = !!q.submitted;
        const open = !submitted && q.is_open !== false &&
          q.schedule_status !== "upcoming" && q.schedule_status !== "ended";
        const label = submitted ? "Quiz Submitted"
          : open ? "Start Quiz"
          : (q.schedule_status === "ended" ? "Ended" : "Upcoming");
        return `<div class="quiz-item"><div><h3>${esc(q.title)}</h3>
         <div class="quiz-meta">${meta(q)}<br>` +
          (submitted
            ? `<b>Quiz Submitted</b>${q.submitted_at
                ? " on " + esc(new Date(q.submitted_at).toLocaleString()) : ""}` +
              " &mdash; each student can attempt a quiz only once."
            : open ? "Access code required &mdash; given by your Admin" +
                (q.rescheduled_for_you
                  ? "<br><b>Rescheduled for you by your Admin</b> - the schedule above is your personal window."
                  : "")
                : esc(q.schedule_status === "ended"
                    ? "This quiz has ended and can no longer be started."
                    : "This quiz is scheduled. You can start it at the start date/time above.")) +
         `</div></div>
         <button class="btn ${submitted ? "secondary" : "primary"}" type="button" ${open ? "" : "disabled"} data-start-quiz="${esc(q.quiz_id)}" data-quiz-title="${esc(q.title)}">${label}</button></div>`;
      }).join("")
        : `<p class="muted">No quizzes are available yet. Please ask your Admin to publish a quiz.</p>`;
      document.querySelectorAll("[data-start-quiz]").forEach((btn) => {
        btn.onclick = () => showCodeEntry(btn.dataset.startQuiz, btn.dataset.quizTitle);
      });
    }
  } catch (e) { showError(e.message); }
}
async function loadAdminStudents() {
  if (!isAdminUser()) return;
  try {
    const { students, pending_requests } = await api("/api/admin/students");
    $("pendingRequests").innerHTML = pending_requests.length
      ? pending_requests.map((st) =>
        `<div class="quiz-item"><div><h3>${esc(st.display_name)}</h3>
         <div class="quiz-meta">Username (User ID / PRN): <b>${esc(st.username)}</b><br>Password: &bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; (hidden)<br>Email: ${esc(st.email || "-")}<br>Contact: ${esc(st.contact_number || "-")}<br>Branch / Class: ${esc(st.branch || "-")} / ${esc(st.class_name || "-")}` +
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
    // Approved accounts only: pending requests are shown above and
    // rejected accounts cannot log in, so neither belongs in this list.
    window._adminStudentsById = Object.fromEntries(
      students.map((st) => [st.username, st]));
    const approvedStudents = students.filter(
      (st) => (st.status || "approved") === "approved");
    $("allStudentsHeading").textContent =
      `All Students (Approved) — ${approvedStudents.length}`;
    $("studentList").innerHTML = approvedStudents.length
      ? `<div class="table-wrap"><table><tr><th>Student</th><th>Username (User ID / PRN)</th><th>Password</th><th>Email</th><th>Contact Number</th><th>Branch</th><th>Class</th><th>Status</th><th>Actions</th></tr>` +
        approvedStudents.map((st) => `<tr><td>${esc(st.display_name || "-")}</td><td><b>${esc(st.username)}</b></td>` +
          `<td title="Passwords are stored encrypted and cannot be shown. Use Edit to set a new password.">&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;</td>` +
          `<td>${esc(st.email || "-")}</td><td>${esc(st.contact_number || "-")}</td><td>${esc(st.branch || "-")}</td><td>${esc(st.class_name || "-")}</td><td>${esc(st.status)}</td>` +
          `<td><div class="student-actions">` +
          `<button class="btn secondary" type="button" data-student-info="${esc(st.username)}">View</button>` +
          `<button class="btn secondary" type="button" data-edit-student="${esc(st.username)}">Edit</button>` +
          `<button class="btn danger" type="button" data-remove-student="${esc(st.username)}" data-student-name="${esc(st.display_name || st.username)}">Remove</button>` +
          `</div></td></tr>`).join("") + "</table></div>"
      : `<p class="muted">No approved student accounts yet.</p>`;
    document.querySelectorAll("[data-student-info]").forEach((b) =>
      { b.onclick = () => showStudentDetail(b.dataset.studentInfo); });
    document.querySelectorAll("[data-edit-student]").forEach((b) =>
      { b.onclick = () => showEditStudent(b.dataset.editStudent); });
    bindRemoveStudentButtons();
  } catch (e) { showError(e.message); }
}
// Admin removes a student account (confirm first). The student can no
// longer log in; past attempts and warning photo proof stay in history.
async function removeStudent(username, name, btn) {
  if (!confirm(`Remove student "${name}" (${username})?\n\n` +
      `They will no longer be able to log in. Past attempts and ` +
      `warning photo proof will stay in Admin history.`)) return null;
  const oldText = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "Removing..."; }
  try {
    return await api(
      `/api/admin/students/${encodeURIComponent(username)}`,
      { method: "DELETE" });
  } catch (e) {
    alert(e.message);
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
    return null;
  }
}
function showAdminStudentsMsg(message) {
  $("adminStudentsMsg").textContent = message;
  $("adminStudentsMsg").classList.remove("hidden");
}
function bindRemoveStudentButtons() {
  document.querySelectorAll("[data-remove-student]").forEach((btn) => {
    btn.onclick = async () => {
      const res = await removeStudent(
        btn.dataset.removeStudent, btn.dataset.studentName, btn);
      if (!res) return;
      showAdminStudentsMsg(res.message);
      loadAdminStudents(); loadHistory(); loadWarningProof();
    };
  });
}
async function decideSignup(username, action) {
  try {
    const res = await api(
      `/api/admin/signup-requests/${encodeURIComponent(username)}/${action}`,
      { method: "POST", body: "{}" });
    $("adminStudentsMsg").textContent = res.message;
    $("adminStudentsMsg").classList.remove("hidden");
    await loadAdminStudents();
    fetchNotifications();
  } catch (e) { alert(e.message); }
}
let editingStudentUsername = null;
function showEditStudent(username) {
  const st = (window._adminStudentsById || {})[username];
  if (!st) return;
  editingStudentUsername = st.username;
  $("editStudentUsername").textContent = st.username;
  $("editStudentName").value = st.display_name || "";
  $("editStudentEmail").value = st.email || "";
  $("editStudentContact").value = st.contact_number || "";
  setCohortValue("editStudentBranch", "editStudentBranchOther",
    st.branch, BRANCH_OPTIONS);
  setCohortValue("editStudentClass", "editStudentClassOther",
    st.class_name, CLASS_OPTIONS);
  $("editStudentNewPassword").value = "";
  $("editStudentConfirmPassword").value = "";
  $("editStudentError").classList.add("hidden");
  $("editStudentForm").classList.remove("hidden");
  $("editStudentForm").scrollIntoView({ behavior: "smooth" });
}
$("cancelEditStudentBtn").onclick = () => {
  editingStudentUsername = null;
  $("editStudentNewPassword").value = "";
  $("editStudentConfirmPassword").value = "";
  $("editStudentForm").classList.add("hidden");
};
$("editStudentForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!editingStudentUsername) return;
  $("editStudentError").classList.add("hidden");
  const newPassword = $("editStudentNewPassword").value;
  const confirmPassword = $("editStudentConfirmPassword").value;
  if (newPassword || confirmPassword) {
    const problem = newPassword.length < 8
      ? "New password must be at least 8 characters."
      : newPassword !== confirmPassword
        ? "New password and confirm password do not match." : "";
    if (problem) {
      $("editStudentError").textContent = problem;
      $("editStudentError").classList.remove("hidden");
      return;
    }
  }
  try {
    const res = await api(
      `/api/admin/students/${encodeURIComponent(editingStudentUsername)}`,
      { method: "PUT", body: JSON.stringify({
        name: $("editStudentName").value.trim(),
        email: $("editStudentEmail").value.trim(),
        contact_number: $("editStudentContact").value.trim(),
        branch: cohortValue("editStudentBranch", "editStudentBranchOther"),
        class_name: cohortValue("editStudentClass", "editStudentClassOther"),
        new_password: newPassword,
        confirm_new_password: confirmPassword,
      })});
    $("editStudentNewPassword").value = "";
    $("editStudentConfirmPassword").value = "";
    editingStudentUsername = null;
    $("editStudentForm").classList.add("hidden");
    showAdminStudentsMsg(res.message);
    await loadAdminStudents();
  } catch (err) {
    $("editStudentError").textContent = err.message;
    $("editStudentError").classList.remove("hidden");
  }
};
$("createStudentForm").onsubmit = async (e) => {
  e.preventDefault();
  $("createStudentError").classList.add("hidden");
  try {
    const res = await api("/api/admin/students", { method: "POST", body: JSON.stringify({
      name: $("newStudentName").value.trim(),
      username: $("newStudentUsername").value.trim(),
      email: $("newStudentEmail").value.trim(),
      contact_number: $("newStudentContact").value.trim(),
      branch: cohortValue("newStudentBranch", "newStudentBranchOther"),
      class_name: cohortValue("newStudentClass", "newStudentClassOther"),
      password: $("newStudentPassword").value,
    })});
    $("adminStudentsMsg").textContent = res.message;
    $("adminStudentsMsg").classList.remove("hidden");
    e.target.reset();
    syncOtherInput("newStudentBranch", "newStudentBranchOther");
    syncOtherInput("newStudentClass", "newStudentClassOther");
    await loadAdminStudents();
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
// ---- Admin: Edit Quiz + Reschedule for one student ------------------
let editingQuizId = null;
function showEditQuiz(quizId) {
  const q = (window._adminQuizzesById || {})[quizId];
  if (!q) return;
  editingQuizId = quizId;
  $("rescheduleQuizForm").classList.add("hidden");
  $("editQuizTitle").value = q.title || "";
  $("editQuizDifficulty").value = q.difficulty || "medium";
  $("editQuizTimer").value = q.timer_per_question || 0;
  $("editQuizPerQuestionTimer").value = q.per_question_timer ? "1" : "0";
  $("editQuizProctored").value = q.proctored ? "1" : "0";
  setChecklistProctorOptions("edit", q.proctor_options);
  $("editQuizAllowPrevious").value = q.allow_previous ? "1" : "0";
  setChecklist("editQuizBranch", "editQuizBranchSummary",
    "All Branches", q.branches);
  setChecklist("editQuizClass", "editQuizClassSummary",
    "All Classes", q.classes);
  $("editQuizStartAt").value = toLocalInputValue(q.starts_at);
  $("editQuizEndAt").value = toLocalInputValue(q.ends_at);
  $("editQuizAccessCode").value = q.access_code || "";
  $("editQuizAccessCode").disabled = false;
  $("editQuizRegenerateCode").checked = false;
  $("editQuizError").classList.add("hidden");
  $("editQuizForm").classList.remove("hidden");
  $("editQuizForm").scrollIntoView({ behavior: "smooth" });
}
function bindEditQuizButtons() {
  document.querySelectorAll("[data-edit-quiz]").forEach((btn) => {
    btn.onclick = () => showEditQuiz(btn.dataset.editQuiz);
  });
}
$("editQuizRegenerateCode").onchange = (e) => {
  $("editQuizAccessCode").disabled = e.target.checked;
};
$("cancelEditQuizBtn").onclick = () => {
  editingQuizId = null;
  $("editQuizForm").classList.add("hidden");
};
$("editQuizForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!editingQuizId) return;
  $("editQuizError").classList.add("hidden");
  try {
    const res = await api(`/api/quizzes/${encodeURIComponent(editingQuizId)}`, {
      method: "PUT", body: JSON.stringify({
        title: $("editQuizTitle").value.trim(),
        difficulty: $("editQuizDifficulty").value,
        timer_per_question: Number($("editQuizTimer").value || 0),
        per_question_timer: $("editQuizPerQuestionTimer").value === "1",
        proctored: $("editQuizProctored").value === "1",
        proctor_options: getChecklistProctorOptions("edit"),
        allow_previous: $("editQuizAllowPrevious").value === "1",
        branches: selectedChecklist("editQuizBranch", "All Branches"),
        classes: selectedChecklist("editQuizClass", "All Classes"),
        starts_at: fromLocalInputValue($("editQuizStartAt").value),
        ends_at: fromLocalInputValue($("editQuizEndAt").value),
        access_code: $("editQuizAccessCode").value.trim(),
        regenerate_access_code: $("editQuizRegenerateCode").checked,
      })});
    editingQuizId = null;
    $("editQuizForm").classList.add("hidden");
    $("adminQuizMsg").textContent = res.message;
    $("adminQuizMsg").classList.remove("hidden");
    loadQuizLists();
  } catch (err) {
    $("editQuizError").textContent = err.message;
    $("editQuizError").classList.remove("hidden");
  }
};
let reschedulingQuizId = null;
async function loadRescheduleList() {
  if (!reschedulingQuizId) return;
  try {
    const { reschedules } = await api(
      `/api/admin/quizzes/${encodeURIComponent(reschedulingQuizId)}/reschedules`);
    $("rescheduleList").innerHTML = reschedules.length
      ? `<h4>Current reschedules for this quiz</h4>` + reschedules.map((r) =>
        `<div class="quiz-item"><div><h3>${esc(r.student_name || r.student)}</h3>` +
        `<div class="quiz-meta">${esc(r.student)}<br>${esc(scheduleText(r))} ` +
        `&middot; <b>${esc(scheduleStatusLabel(r))}</b></div></div>` +
        `<button class="btn danger" type="button" data-remove-reschedule="${esc(r.student)}">Remove</button></div>`).join("")
      : `<p class="muted">No student reschedules for this quiz yet.</p>`;
    document.querySelectorAll("[data-remove-reschedule]").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm(`Remove reschedule for ${btn.dataset.removeReschedule}?\n\n` +
            `The normal quiz schedule will apply to them again.`)) return;
        try {
          const res = await api(
            `/api/admin/quizzes/${encodeURIComponent(reschedulingQuizId)}` +
            `/reschedule/${encodeURIComponent(btn.dataset.removeReschedule)}`,
            { method: "DELETE" });
          $("adminQuizMsg").textContent = res.message;
          $("adminQuizMsg").classList.remove("hidden");
          loadRescheduleList();
        } catch (err) { alert(err.message); }
      };
    });
  } catch (err) {
    $("rescheduleList").innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}
async function showRescheduleQuiz(quizId, title, student) {
  reschedulingQuizId = quizId;
  $("editQuizForm").classList.add("hidden");
  showPanel("adminQuizzesSection");
  $("rescheduleQuizTitle").textContent = title || "Quiz";
  $("rescheduleStudent").value = student || "";
  $("rescheduleStartAt").value = "";
  $("rescheduleEndAt").value = "";
  $("rescheduleAllowRetake").checked = true;
  $("rescheduleError").classList.add("hidden");
  $("rescheduleQuizForm").classList.remove("hidden");
  $("rescheduleQuizForm").scrollIntoView({ behavior: "smooth" });
  // Student suggestions for the username field (typing also works).
  try {
    const { students } = await api("/api/admin/students");
    $("rescheduleStudentList").innerHTML = students
      .filter((st) => (st.status || "approved") === "approved")
      .map((st) => `<option value="${esc(st.username)}">${esc(st.display_name || "")}</option>`)
      .join("");
  } catch { /* datalist is only a convenience */ }
  loadRescheduleList();
}
function bindRescheduleButtons(container) {
  if (!container) return;
  container.querySelectorAll("[data-reschedule-quiz]").forEach((btn) => {
    btn.onclick = () => showRescheduleQuiz(
      btn.dataset.rescheduleQuiz, btn.dataset.quizTitle,
      btn.dataset.rescheduleStudent || "");
  });
}
$("cancelRescheduleBtn").onclick = () => {
  reschedulingQuizId = null;
  $("rescheduleQuizForm").classList.add("hidden");
};
$("rescheduleQuizForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!reschedulingQuizId) return;
  $("rescheduleError").classList.add("hidden");
  try {
    const res = await api(
      `/api/admin/quizzes/${encodeURIComponent(reschedulingQuizId)}/reschedule`, {
        method: "POST", body: JSON.stringify({
          student: $("rescheduleStudent").value.trim(),
          starts_at: fromLocalInputValue($("rescheduleStartAt").value),
          ends_at: fromLocalInputValue($("rescheduleEndAt").value),
          allow_retake: $("rescheduleAllowRetake").checked,
        })});
    $("adminQuizMsg").textContent = res.message;
    $("adminQuizMsg").classList.remove("hidden");
    loadRescheduleList(); loadQuizLists(); loadHistory();
  } catch (err) {
    $("rescheduleError").textContent = err.message;
    $("rescheduleError").classList.remove("hidden");
  }
};
// Student must enter the Admin's access code before the quiz can start.
function showCodeEntry(quizId, title) {
  pendingQuiz = { quiz_id: quizId, title };
  $("codeQuizTitle").textContent = title || "Quiz";
  $("accessCode").value = "";
  $("codeError").classList.add("hidden");
  showPanel("codeSection");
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
    `${meta.question_count} questions - One attempt only - ${timerText(meta)} - ` +
    `Previous question: ${meta.allow_previous ? "allowed" : "not allowed"} - ` +
    `${scheduleText(meta)} - ` +
    `Proctored Mode: ${proctorOptionsText(meta)}`;
  const options = meta.proctored
    ? normalizeProctorOptions(meta.proctor_options) : [];
  const has = (o) => options.includes(o);
  const items = [];
  if (!meta.proctored) items.push("Proctored Mode is <b>Off</b> for this quiz.");
  if (has("camera")) items.push("Your <b>camera will stay ON</b> during the quiz.");
  if (has("microphone")) items.push("Your <b>microphone will stay ON</b> during the quiz.");
  const detection = ["phone_detection", "second_person", "no_face",
    "look_away", "low_light"].filter(has)
    .map((o) => PROCTOR_OPTION_LABELS[o].toLowerCase());
  if (detection.length)
    items.push(`AI detection will watch for: <b>${detection.join(", ")}</b>.`);
  if (has("loud_audio")) items.push("<b>Loud audio</b> gives a warning - stay silent.");
  if (has("tab_switch")) items.push("<b>Tab switching / losing window focus</b> gives a warning.");
  if (has("multiple_tabs")) items.push("Opening this quiz in <b>multiple tabs</b> gives a warning.");
  if (has("fullscreen")) items.push("The quiz runs in <b>fullscreen</b>; leaving fullscreen gives a warning.");
  if (has("copy_paste")) items.push("<b>Copy, paste and right-click are disabled.</b>");
  if (has("screenshot")) items.push("<b>Screenshot shortcuts</b> are detected (best effort) and give a warning.");
  if (has("headphones")) items.push("<b>Headphone/headset devices</b> are checked (best effort).");
  if (meta.proctored) {
    items.push("<b>3 warnings will auto-submit your quiz.</b>");
    if (has("camera"))
      items.push("<b>Photo proof:</b> one camera snapshot is sent to the Admin only when a warning occurs. There is no continuous recording.");
  }
  items.push("<b>One attempt only:</b> once you submit, this quiz shows <b>Quiz Submitted</b> and cannot be started again.");
  $("instructionsList").innerHTML =
    items.map((i) => `<li>${i}</li>`).join("");
  $("agreeCheckbox").checked = false;
  $("startQuizBtn").disabled = true;
  $("instructionsError").classList.add("hidden");
  showPanel("instructionsSection");
  if (meta.proctored && normalizeProctorOptions(meta.proctor_options)
      .some((o) => ["phone_detection", "second_person", "no_face",
                    "look_away"].includes(o)))
    loadDetectionModels().catch(() => {});
  setStep(1);
  window.scrollTo({ top: 0, behavior: "smooth" });
}
$("startQuizBtn").onclick = async () => {
  if (!pendingQuiz || !$("agreeCheckbox").checked) return;
  ensureAudioContext();  // inside the click, so it is not suspended
  $("startQuizBtn").disabled = true;
  try {
    quiz = await api(`/api/quizzes/${encodeURIComponent(pendingQuiz.quiz_id)}/start`, {
      method: "POST",
      body: JSON.stringify({ access_code: pendingQuiz.access_code, agreed: true }),
    });
    pendingQuiz = null;
    quizSettings = { timer_per_question: quiz.timer_per_question,
      proctored: quiz.proctored, proctor_options: quiz.proctor_options,
      allow_previous: !!quiz.allow_previous };
    expiredQuestions = new Set();
    answers = Array(quiz.questions.length).fill(null);
    questionSecondsLeft = Array(quiz.questions.length)
      .fill(Number(quiz.timer_per_question || 0));
    current = 0; startedAt = Date.now(); submitting = false;
    quizSubmitted = false; clearTimeout(autoSubmitRetryTimer);
    showPanel("quizSection");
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
// Upload any document as notes: the server extracts the text
// (PDF/DOCX/PPTX/XLSX/ODT/TXT/MD/CSV/HTML/RTF) and it lands in the
// notes box for the Admin to check/edit before generating.
async function uploadNotesDocument(file) {
  if (!file) return;
  const status = $("uploadStatus");
  const show = (msg) => { status.textContent = msg; status.classList.toggle("hidden", !msg); };
  if (file.size > 10 * 1024 * 1024) { showError("File is too large (max 10 MB)."); return; }
  show(`Reading ${file.name}...`);
  showError("");
  try {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(API + "/api/extract-notes", {
      method: "POST", credentials: "include", body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not read this file.");
    $("notes").value = data.notes;
    $("notes").oninput();
    if (!$("quizTitleInput").value.trim()) {
      $("quizTitleInput").value = file.name.replace(/\.[^.]+$/, "")
        .replace(/[_-]+/g, " ").trim().slice(0, 120);
    }
    show(`Loaded ${data.filename} (${data.format}): ${data.words} words extracted. Check the notes above, then publish.` +
      (data.truncated ? " The document was very long, so only the first part was taken." : ""));
  } catch (e) {
    show("");
    showError(e.message);
  }
}
$("fileInput").onchange = (e) => {
  uploadNotesDocument(e.target.files[0]);
  e.target.value = "";  // allow re-selecting the same file
};
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  if (currentUser && currentUser.role === "admin") {
    uploadNotesDocument(e.dataTransfer.files[0]);
  }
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
  updateQuizSummary();
};

$("analyzeBtn").onclick = async () => {
  try {
    const a = await api("/api/analyze", { method: "POST", body: JSON.stringify({ notes: $("notes").value }) });
    $("analysis").innerHTML = `<div class="stats">
      <div><b>${a.word_count}</b>Words</div><div><b>${a.sentence_count}</b>Sentences</div>
      <div><b>${a.concept_count}</b>Key Concepts</div><div><b>${a.reading_time_minutes} min</b>Reading Time</div></div>
      <p><strong>Key concepts:</strong></p>` +
      a.key_concepts.map((c) => `<span class="chip">${esc(c.concept)} (${esc(c.frequency)})</span>`).join("");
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
$("timer").addEventListener("input", () => {
  lastTimeField = "timer"; syncTotalFromPerQuestion(); updateQuizSummary();
});
$("perQuestionTimer").onchange = () => {
  const on = $("perQuestionTimer").value === "1";
  $("timer").disabled = !on; $("totalTime").disabled = !on;
  if (!on) $("totalTimeSummary").innerHTML =
    "<b>Total quiz time: No timer</b> (per-question timer is Off)";
  else syncTotalFromPerQuestion();
  updateQuizSummary();
};
$("count").addEventListener("change", () => {
  syncTotalFromPerQuestion(); updateQuizSummary();
});
$("totalTime").addEventListener("input", () => { lastTimeField = "totalTime"; });
$("totalTime").addEventListener("change", () => {
  syncPerQuestionFromTotal(); updateQuizSummary();
});
["shuffle", "allowPrevious", "proctored", "quizStartAt", "quizEndAt"]
  .forEach((id) => $(id).addEventListener("change", updateQuizSummary));
document.querySelectorAll("#quizBranch input, #quizClass input")
  .forEach((b) => b.addEventListener("change", updateQuizSummary));
document.querySelectorAll(".create-proctor-option, #createProctorSelectAll")
  .forEach((b) => b.addEventListener("change", updateQuizSummary));

// One-line plain summary so the Admin can publish without opening
// Advanced Options: shows every default that will be used.
function updateQuizSummary() {
  const el = $("quizSummary");
  if (!el) return;
  const count = Number($("count").value) || 0;
  const timerOn = $("perQuestionTimer").value === "1";
  const per = Math.max(0, Math.min(600, Number($("timer").value) || 0));
  const time = timerOn && per
    ? `${per} sec per question (${formatDuration(per * count)} total)`
    : "no timer";
  const branches = selectedChecklist("quizBranch", "All Branches").join(", ");
  const classes = selectedChecklist("quizClass", "All Classes").join(", ");
  const start = $("quizStartAt").value, end = $("quizEndAt").value;
  const when = start || end
    ? `scheduled${start ? " from " + start.replace("T", " ") : ""}` +
      `${end ? " to " + end.replace("T", " ") : ""}`
    : "opens immediately";
  el.innerHTML = `<b>Ready to publish:</b> ${count} questions &middot; ` +
    `${difficulty[0].toUpperCase() + difficulty.slice(1)} &middot; ${time} ` +
    `&middot; Proctored ${$("proctored").value === "1"
      ? proctorOptionsText({ proctored: true,
          proctor_options: getChecklistProctorOptions("create") })
      : "Off"} ` +
    `&middot; ${esc(branches)} / ${esc(classes)} &middot; ${esc(when)}. ` +
    `Change anything in Advanced Options below if needed.`;
}
syncTotalFromPerQuestion();
updateQuizSummary();

// After a quiz is published, clear the whole Create Quiz form back to
// its defaults so the Admin can immediately create the next quiz.
// The published message (with the access code) is intentionally kept.
function resetCreateQuizForm() {
  $("quizTitleInput").value = "";
  $("notes").value = "";
  $("notes").oninput();
  $("fileInput").value = "";
  $("uploadStatus").textContent = "";
  $("uploadStatus").classList.add("hidden");
  difficulty = "medium";
  document.querySelectorAll("#difficulty button").forEach((b) =>
    b.classList.toggle("active", b.dataset.value === difficulty));
  $("count").value = "10";
  $("timer").value = "30";
  $("timer").disabled = false;
  $("totalTime").value = "5";
  $("totalTime").disabled = false;
  $("perQuestionTimer").value = "1";
  $("proctored").value = "1";
  setChecklistProctorOptions("create", null);
  $("allowPrevious").value = "0";
  $("shuffle").value = "1";
  [["quizBranch", "quizBranchSummary", "All Branches", "quizBranchDropdown"],
   ["quizClass", "quizClassSummary", "All Classes", "quizClassDropdown"],
  ].forEach(([containerId, summaryId, allLabel, dropdownId]) => {
    document.querySelectorAll(`#${containerId} input[type="checkbox"]`)
      .forEach((b) => { b.checked = b.value === allLabel; });
    $(summaryId).textContent = allLabel;
    $(dropdownId).removeAttribute("open");
  });
  $("quizStartAt").value = "";
  $("quizEndAt").value = "";
  $("analysis").innerHTML = "";
  $("analysis").classList.add("hidden");
  $("advancedOptions").removeAttribute("open");
  lastTimeField = "timer";
  syncTotalFromPerQuestion();
  updateQuizSummary();
}

$("generateBtn").onclick = async () => {
  // If the Admin last typed the total time, apply it before publishing.
  if (lastTimeField === "totalTime") syncPerQuestionFromTotal();
  // Optional schedule window: datetime-local is in the Admin's local
  // time; send ISO 8601 UTC so the server enforces the same instant
  // for every student. Blank = open immediately / no closing time.
  const startVal = $("quizStartAt").value, endVal = $("quizEndAt").value;
  const startsAt = startVal ? new Date(startVal) : null;
  const endsAt = endVal ? new Date(endVal) : null;
  if ((startsAt && isNaN(startsAt)) || (endsAt && isNaN(endsAt)) ||
      (startsAt && endsAt && endsAt <= startsAt)) {
    showError("Please enter a valid schedule: the quiz end date/time " +
              "must be after the start date/time.");
    return;
  }
  try {
    const published = await api("/api/generate", { method: "POST", body: JSON.stringify({
      notes: $("notes").value, title: $("quizTitleInput").value.trim(), difficulty,
      count: Number($("count").value), shuffle: $("shuffle").value === "1",
      per_question_timer: $("perQuestionTimer").value === "1",
      allow_previous: $("allowPrevious").value === "1",
      timer_per_question: $("perQuestionTimer").value === "1"
        ? Math.max(0, Math.min(600, Number($("timer").value) || 0)) : 0,
      total_time_seconds: $("perQuestionTimer").value === "1"
        ? Math.round((Number($("totalTime").value) || 0) * 60) : 0,
      proctored: $("proctored").value === "1",
      proctor_options: getChecklistProctorOptions("create"),
      branches: selectedChecklist("quizBranch", "All Branches"),
      classes: selectedChecklist("quizClass", "All Classes"),
      starts_at: startsAt ? startsAt.toISOString() : null,
      ends_at: endsAt ? endsAt.toISOString() : null,
    })});
    showError("");
    $("publishedMsg").innerHTML =
      `Quiz published successfully: <b>${esc(published.title)}</b> ` +
      `(${published.question_count} questions, ${esc(published.difficulty)}, ` +
      `${timerText(published)}, ${esc(cohortText(published))}, ` +
      `${esc(scheduleText(published))} - ${esc(scheduleStatusLabel(published))}).<br>` +
      `Quiz Access Code (only you can see this):<br>` +
      `<span class="access-code">${esc(published.access_code)}</span> ` +
      `<button class="btn secondary" type="button" data-copy-code="${esc(published.access_code)}">Copy Code</button><br>` +
      `Give this code to your students. After logging in, they must enter it to start the quiz.`;
    $("publishedMsg").classList.remove("hidden");
    bindCopyButtons();
    resetCreateQuizForm();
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
    if (questionSecondsLeft[current] <= 0 &&
        !expiredQuestions.has(current)) {
      expiredQuestions.add(current);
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
    btn.onclick = () => {
      if (proctor.autoSubmitted) return;  // locked: auto-submitting
      answers[current] = opt; renderQuestion();
    };
    $("options").appendChild(btn);
  });
  // Palette: clickable only if Admin allowed going back.
  $("palette").innerHTML = "";
  quiz.questions.forEach((_, i) => {
    const b = document.createElement(
      quizSettings.allow_previous ? "button" : "span");
    if (quizSettings.allow_previous) b.type = "button";
    b.textContent = i + 1;
    b.className = "palette-dot " + (answers[i] ? "answered " : "") +
      (i === current ? "current" : "");
    if (quizSettings.allow_previous)
      b.onclick = () => { current = i; renderQuestion(); };
    $("palette").appendChild(b);
  });
  // Expired (timed-out) questions can be viewed but not changed.
  // After maximum warnings the whole quiz is locked for auto-submit.
  if (expiredQuestions.has(current) || proctor.autoSubmitted)
    document.querySelectorAll("#options .option")
      .forEach((b) => { b.disabled = true; });
  const isLast = current === quiz.questions.length - 1;
  $("nextBtn").classList.toggle("hidden", isLast);
  $("nextBtn").disabled = proctor.autoSubmitted;
  // Submit is visible during the whole quiz, on every question.
  $("submitBtn").classList.remove("hidden");
  $("prevBtn").classList.toggle("hidden",
    !(quizSettings.allow_previous && current > 0));
  $("prevBtn").disabled = proctor.autoSubmitted;
  updateTimerDisplay();
}
$("nextBtn").onclick = () => {
  if (!quiz || proctor.autoSubmitted ||
      current >= quiz.questions.length - 1) return;
  if (!answers[current] && !quizSettings.allow_previous &&
      !confirm("You have not answered this question. You cannot come back " +
               "to it. Move to the next question?")) return;
  current++;
  renderQuestion();
};
$("prevBtn").onclick = () => {
  if (!quiz || proctor.autoSubmitted ||
      !quizSettings.allow_previous || current <= 0) return;
  current--; renderQuestion();
};
$("submitBtn").onclick = () => {
  // Already auto-submitting (maximum warnings): just make sure the
  // submit goes through, no confirmation needed.
  if (proctor.autoSubmitted) { submitQuiz(); return; }
  const left = answers.filter((a) => !a).length;
  if (left && !confirm(`${left} question(s) are unanswered. Submit anyway?`)) return;
  submitQuiz();
};

let submitting = false;
async function submitQuiz() {
  if (submitting || !quiz || quizSubmitted) return;
  submitting = true;
  clearInterval(timerId);
  const warnings = proctor.warnings, wasProctored = proctor.enabled;
  const autoSubmitted = proctor.autoSubmitted || warnings >= MAX_WARNINGS;
  if (autoSubmitted) {
    proctor.autoSubmitted = true;
    try { lockQuizUI(); } catch { /* ignore */ }
  }
  // Let warning photo-proof uploads finish (briefly) before submitting,
  // so the Admin sees the proof linked to this attempt. Shorter wait
  // when auto-submitting: the submit itself must not be delayed.
  if (pendingWarningUploads.length) {
    await Promise.race([
      Promise.allSettled(pendingWarningUploads.splice(0)),
      new Promise((r) => setTimeout(r, autoSubmitted ? 1500 : 3000)),
    ]);
  }
  stopProctor();
  try {
    // keepalive: the submit still completes if the student switches
    // tab/app right at the moment of auto-submit.
    lastResult = await api("/api/submit", { method: "POST", keepalive: true,
      body: JSON.stringify({
        quiz_id: quiz.quiz_id, answers,
        time_taken_seconds: Math.round((Date.now() - startedAt) / 1000),
        warnings: Math.min(warnings, MAX_WARNINGS),
        auto_submitted: autoSubmitted,
      })});
    quizSubmitted = true;
    clearAutoSubmitTimers();
    showPanel("resultSection");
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
      `<div class="review-item ${esc(r.status)}"><p><b>Q${i + 1}.</b> ${esc(r.question)}</p>
       <p>Your answer: <b>${esc(r.selected || "Not attempted")}</b></p>
       <p>Correct answer: <b>${esc(r.correct_answer)}</b></p></div>`).join("");
    await loadHistory();
    await loadQuizLists();
  } catch (e) {
    submitting = false;
    // Already submitted (e.g. in another tab, or an earlier attempt
    // actually saved but its response was lost): back to the list,
    // which now shows "Quiz Submitted" for this quiz.
    if (/quiz submitted|only once/i.test(e.message)) {
      quizSubmitted = true;
      clearAutoSubmitTimers();
      alert(e.message);
      goHome();
      return;
    }
    if (autoSubmitted) {
      // Maximum warnings reached: the quiz stays locked and the
      // auto-submit retries automatically until it lands. Never
      // leave the student answering at 3/3 warnings.
      try {
        showProctorNotice("Maximum warnings reached. Auto-submitting " +
          "your quiz... please wait, do not close this tab.");
        lockQuizUI();
      } catch { /* ignore */ }
      scheduleAutoSubmitRetry();
      return;
    }
    alert(e.message);
  }
}

function goHome() {
  clearInterval(timerId);
  clearAutoSubmitTimers();
  stopProctor();
  quizSubmitted = false;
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

function attemptsTable(attempts, isAdmin, showReschedule = isAdmin) {
  if (!attempts.length) return `<p class="muted">No quiz attempts yet.</p>`;
  const fmtDateTime = (value) => {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString();
  };
  return `<div class="table-wrap"><table><tr>${isAdmin ? "<th>Student</th>" : ""}<th>Quiz</th>` +
    `<th>Started At</th><th>Submitted At</th><th>Marks</th><th>Score</th><th>Warnings</th><th>Time Taken</th>` +
    `${showReschedule ? "<th>Action</th>" : ""}</tr>` +
    attempts.map((a) => {
      const submittedAt = a.submitted_at || a.created_at;
      // Existing attempts have no stored start time; derive it from the
      // submitted time minus time taken, so no database change is needed.
      const startedAt = a.started_at || (submittedAt
        ? new Date(new Date(submittedAt).getTime() -
            Math.max(0, Number(a.time_taken_seconds) || 0) * 1000).toISOString()
        : null);
      return `<tr>${isAdmin ? `<td>${esc(a.student_name || a.student || "-")}` +
        `${a.student_name && a.student ? `<br><small class="muted">${esc(a.student)}</small>` : ""}</td>` : ""}` +
      `<td>${esc(a.quiz_title || "Quiz")}` +
      `${a.reset_at ? "<br><small>Reset by Admin (retake allowed)</small>" : ""}</td>` +
      `<td>${fmtDateTime(startedAt)}</td>` +
      `<td>${fmtDateTime(submittedAt)}</td>` +
      `<td><b>${a.marks ?? a.correct} / ${a.max_marks ?? a.total}</b></td>` +
      `<td>${a.score}%</td>` +
      `<td>${a.warnings || 0} / ${MAX_WARNINGS}${a.auto_submitted ? "<br><small>Auto-submitted</small>" : ""}</td>` +
      `<td>${a.time_taken_seconds}s</td>` +
      `${showReschedule && a.quiz_id && a.student && !a.reset_at
        ? `<td><button class="btn secondary" type="button" data-reschedule-quiz="${esc(a.quiz_id)}" data-quiz-title="${esc(a.quiz_title || "Quiz")}" data-reschedule-student="${esc(a.student)}">Reschedule</button></td>`
        : showReschedule ? "<td>-</td>" : ""}</tr>`;
    }).join("") + "</table></div>";
}
async function loadHistory() {
  if (!currentUser) return;
  try {
    const { attempts } = await api("/api/history");
    const isAdmin = isAdminUser();
    $("historyTitle").textContent =
      isAdmin ? "Student Attempts" : "My Previous Quizzes";
    $("history").innerHTML = attempts.length
      ? attemptsTable(attempts, isAdmin)
      : `<p class="muted">${isAdmin ? "No quiz attempts yet."
          : "You have not attempted any quiz yet. Your previous quizzes and marks will appear here."}</p>`;
    bindRescheduleButtons($("history"));
  } catch (e) {
    $("history").innerHTML =
      `<p class="error">Could not load previous quizzes: ${esc(e.message)} ` +
      `Please tap Refresh.</p>`;
  }
}
$("refreshHistoryBtn").onclick = loadHistory;

// ---- Admin: warning photo proof + student information --------------------
function proofGrid(warnings, showStudent) {
  if (!warnings.length) {
    return `<p class="muted">No warning photo proof recorded.</p>`;
  }
  return `<div class="proof-grid">` + warnings.map((w) =>
    `<div class="proof-item">` +
    (w.photo
      ? `<img src="${esc(w.photo)}" alt="Camera snapshot captured when the warning was detected">`
      : `<div class="no-photo">No camera snapshot<br>(camera was off / unavailable)</div>`) +
    `<div class="proof-meta"><span class="proof-type">${esc(w.reason || w.warning_type)}</span><br>` +
    (showStudent
      ? `Student: <b>${esc(w.student_name || w.student || "-")}</b>` +
        `${w.student_name && w.student ? ` (${esc(w.student)})` : ""}<br>` : "") +
    `Quiz: ${esc(w.quiz_title || "Quiz")}<br>` +
    `Warning type: ${esc(w.warning_type)}<br>` +
    `Time: ${new Date(w.created_at).toLocaleString()}</div>` +
    `<button class="btn danger proof-delete" type="button" ` +
    `data-delete-warning="${esc(w.id)}" ` +
    `data-warning-label="${esc(w.reason || w.warning_type || "warning")}">` +
    `Delete Proof</button></div>`).join("") +
    `</div>`;
}
// Admin deletes one warning proof; refresh() redraws the panel it was in.
function bindProofDeleteButtons(container, refresh) {
  if (!container) return;
  container.querySelectorAll("[data-delete-warning]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(`Delete this warning proof (${btn.dataset.warningLabel})?\n\n` +
          `Only the photo record will be removed. The student's attempt, ` +
          `marks and warning count will stay unchanged.`)) return;
      btn.disabled = true; btn.textContent = "Deleting...";
      try {
        await api(`/api/admin/warnings/${encodeURIComponent(btn.dataset.deleteWarning)}`,
                  { method: "DELETE" });
        await refresh();
        fetchNotifications();
      } catch (e) {
        alert(e.message);
        btn.disabled = false; btn.textContent = "Delete Proof";
      }
    };
  });
}
function showWarningProofMsg(msg) {
  const el = $("warningProofMsg");
  if (!el) return;
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}
async function loadWarningProof() {
  if (!isAdminUser()) return;
  try {
    const { warnings } = await api("/api/admin/warnings");
    $("warningProofList").innerHTML = proofGrid(warnings, true);
    bindProofDeleteButtons($("warningProofList"), loadWarningProof);
    const delAll = $("deleteAllWarningsBtn");
    if (delAll) {
      delAll.disabled = !warnings.length;
      delAll.textContent = warnings.length
        ? `Delete All Proof (${warnings.length})` : "Delete All Proof";
    }
    // Viewing Warning Proof marks warnings as seen (clears the badge).
    // Background refreshes from other panels must not clear it.
    if (currentPanelId === "adminWarningsSection") {
      markWarningsSeen(warnings.reduce(
        (max, w) => Math.max(max, Number(w.id) || 0), 0));
    }
  } catch (e) { $("warningProofList").innerHTML = `<p class="error">${esc(e.message)}</p>`; }
}
$("refreshWarningsBtn").onclick = loadWarningProof;
$("deleteAllWarningsBtn").onclick = async (e) => {
  const btn = e.currentTarget;
  if (!confirm("Delete ALL warning photo proof?\n\n" +
      "Only the photo records will be removed. Students' attempts, " +
      "marks and warning counts will stay unchanged.")) return;
  btn.disabled = true; btn.textContent = "Deleting...";
  try {
    const res = await api("/api/admin/warnings", { method: "DELETE" });
    showWarningProofMsg(res.message);
    await loadWarningProof();
    fetchNotifications();
  } catch (err) {
    alert(err.message);
    btn.disabled = false; btn.textContent = "Delete All Proof";
  }
};
async function showStudentDetail(username, scroll = true) {
  try {
    const data = await api(`/api/admin/students/${encodeURIComponent(username)}`);
    const st = data.student;
    $("studentDetailTitle").textContent = st.display_name || st.username;
    $("studentDetailInfo").innerHTML =
      `<div class="quiz-meta">Username (User ID / PRN): <b>${esc(st.username)}</b><br>` +
      `Password: &bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; (hidden for security - use Edit in Student Accounts to set a new password)<br>` +
      `Email: ${esc(st.email || "-")}<br>Contact: ${esc(st.contact_number || "-")}<br>Branch / Class: <b>${esc(st.branch || "-")} / ${esc(st.class_name || "-")}</b><br>Status: ${esc(st.status)}` +
      `${st.created_at ? `<br>Account created: ${new Date(st.created_at).toLocaleString()}` : ""}<br>` +
      `Total quizzes attempted: <b>${data.attempts.length}</b> &middot; ` +
      `Warnings recorded: <b>${data.warnings.length}</b></div>` +
      `<div class="row wrap"><button class="btn danger" type="button" ` +
      `id="removeStudentDetailBtn">Remove Student Account</button></div>`;
    $("removeStudentDetailBtn").onclick = async (e) => {
      const res = await removeStudent(st.username,
        st.display_name || st.username, e.currentTarget);
      if (!res) return;
      showPanel("adminStudentsSection");
      showAdminStudentsMsg(res.message);
      loadAdminStudents(); loadHistory(); loadWarningProof();
    };
    $("studentDetailAttempts").innerHTML = attemptsTable(data.attempts, false, true);
    bindRescheduleButtons($("studentDetailAttempts"));
    $("studentDetailWarnings").innerHTML = proofGrid(data.warnings, false);
    bindProofDeleteButtons($("studentDetailWarnings"),
      () => showStudentDetail(username, false));
    showPanel("studentDetailSection");
    if (scroll) window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (e) { alert(e.message); }
}
$("backToStudentsBtn").onclick = () => {
  showPanel("adminStudentsSection");
  loadAdminStudents();
};
checkHealth();
restoreSession();
