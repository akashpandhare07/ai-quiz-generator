// Frontend logic: talks to the backend REST API. Answers are never
// received by the browser; evaluation is done by the server.
const API = location.protocol.startsWith("http") && location.port === "5000"
  ? "" : "http://127.0.0.1:5000";
const $ = (id) => document.getElementById(id);
let difficulty = "medium", quiz = null, current = 0, answers = [];
let timerId = null, secondsLeft = 0, startedAt = 0, lastResult = null;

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
    current = 0; startedAt = Date.now(); showError("");
    $("inputSection").classList.add("hidden");
    $("resultSection").classList.add("hidden");
    $("quizSection").classList.remove("hidden");
    $("quizTitle").textContent = `Quiz (${quiz.difficulty})`;
    setStep(1); startTimer(); renderQuestion();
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

async function submitQuiz() {
  clearInterval(timerId);
  try {
    lastResult = await api("/api/submit", { method: "POST", body: JSON.stringify({
      quiz_id: quiz.quiz_id, answers,
      time_taken_seconds: Math.round((Date.now() - startedAt) / 1000),
    })});
    $("quizSection").classList.add("hidden");
    $("resultSection").classList.remove("hidden");
    setStep(2);
    $("scorePercent").textContent = `${lastResult.percentage}%`;
    $("scoreGrade").textContent = `Grade ${lastResult.grade}`;
    $("scoreSummary").innerHTML =
      `Correct: <b>${lastResult.correct}</b><br>Wrong: <b>${lastResult.wrong}</b><br>` +
      `Skipped: <b>${lastResult.skipped}</b><br>Total Questions: <b>${lastResult.total}</b>`;
    $("review").innerHTML = lastResult.review.map((r, i) =>
      `<div class="review-item ${r.status}"><p><b>Q${i + 1}.</b> ${r.question}</p>
       <p>Your answer: <b>${r.selected || "Not attempted"}</b></p>
       <p>Correct answer: <b>${r.correct_answer}</b></p></div>`).join("");
    loadHistory();
  } catch (e) { alert(e.message); }
}

$("retryBtn").onclick = () => {
  $("resultSection").classList.add("hidden");
  $("inputSection").classList.remove("hidden"); setStep(0);
};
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
