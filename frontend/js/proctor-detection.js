// Browser-side proctoring detection logic (pure, testable).
// Detection itself runs locally in the browser (FaceDetector API and/or
// COCO-SSD object detection). No video is recorded; only the counts
// below decide whether to warn. On a warning, app.js captures one
// camera snapshot and sends it to the Admin as photo proof.
(function (global) {
  "use strict";

  // obs: { faceCount: number|null, personCount: number|null,
  //        phoneDetected: boolean }
  // null counts mean that detector is unavailable, so that check is skipped.
  function evaluateFrame(obs) {
    obs = obs || {};
    if (obs.phoneDetected) {
      return { type: "phone", reason: "Mobile phone detected in camera" };
    }
    if ((obs.faceCount != null && obs.faceCount > 1) ||
        (obs.personCount != null && obs.personCount > 1)) {
      return { type: "second-person", reason: "Second person detected in camera" };
    }
    if (obs.faceCount != null && obs.faceCount === 0) {
      return { type: "no-face", reason: "No face detected in camera" };
    }
    return null;
  }

  // Turns per-frame issues into warnings without spamming: an issue must
  // be seen in `requiredStreak` consecutive checks, and the same issue
  // type can warn at most once per `cooldownMs`.
  function IssueTracker(options) {
    options = options || {};
    this.requiredStreak = options.requiredStreak || 2;
    // Per-type overrides, e.g. a mobile phone warns on the first clear
    // detection while no-face needs a longer streak (students blink /
    // look down briefly). Cooldowns can also differ per type.
    this.requiredStreaks = options.requiredStreaks || {};
    this.cooldowns = options.cooldowns || {};
    this.cooldownMs = options.cooldownMs == null ? 15000 : options.cooldownMs;
    this.streakType = null;
    this.streak = 0;
    this.lastWarnedAt = {};
  }
  IssueTracker.prototype.observe = function (issue, now) {
    now = now == null ? Date.now() : now;
    if (!issue) { this.streakType = null; this.streak = 0; return null; }
    if (issue.type === this.streakType) this.streak++;
    else { this.streakType = issue.type; this.streak = 1; }
    var required = this.requiredStreaks[issue.type] || this.requiredStreak;
    if (this.streak < required) return null;
    var cooldown = this.cooldowns[issue.type] == null
      ? this.cooldownMs : this.cooldowns[issue.type];
    var last = this.lastWarnedAt[issue.type];
    if (last != null && now - last < cooldown) return null;
    this.lastWarnedAt[issue.type] = now;
    this.streak = 0; this.streakType = null;
    return issue;
  };
  IssueTracker.prototype.reset = function () {
    this.streakType = null; this.streak = 0; this.lastWarnedAt = {};
  };

  // Loud-audio monitor: counts loud time cumulatively. Normal speech
  // fluctuates and has brief pauses, so a short dip (graceMs) does not
  // reset the count; only sustained quiet does. A cough/short word
  // therefore does not warn, but talking/shouting does. The warning
  // goes through the same addWarning() path as every other warning,
  // so it counts toward the 3-warning auto-submit.
  function LoudAudioMonitor(options) {
    options = options || {};
    this.threshold = options.threshold == null ? 0.08 : options.threshold;
    this.sustainedMs = options.sustainedMs == null ? 1500 : options.sustainedMs;
    this.graceMs = options.graceMs == null ? 600 : options.graceMs;
    this.cooldownMs = options.cooldownMs == null ? 15000 : options.cooldownMs;
    this.loudMs = 0; this.quietMs = 0;
    this.lastAt = null; this.wasLoud = false; this.lastWarnedAt = null;
  }
  LoudAudioMonitor.prototype.observe = function (level, now) {
    now = now == null ? Date.now() : now;
    var dt = this.lastAt == null ? 0 : Math.max(0, Math.min(2500, now - this.lastAt));
    this.lastAt = now;
    if (level > this.threshold) {
      if (this.wasLoud) this.loudMs += dt;
      this.quietMs = 0; this.wasLoud = true;
    } else {
      this.quietMs += dt; this.wasLoud = false;
      if (this.quietMs > this.graceMs) this.loudMs = 0;
      return null;
    }
    if (this.loudMs < this.sustainedMs) return null;
    if (this.lastWarnedAt != null && now - this.lastWarnedAt < this.cooldownMs) return null;
    this.lastWarnedAt = now; this.loudMs = 0; this.quietMs = 0;
    return { type: "loud-audio",
             reason: "Loud audio detected. Please stay silent during the quiz" };
  };
  LoudAudioMonitor.prototype.reset = function () {
    this.loudMs = 0; this.quietMs = 0; this.lastAt = null;
    this.wasLoud = false; this.lastWarnedAt = null;
  };

  var api = { evaluateFrame: evaluateFrame, IssueTracker: IssueTracker,
              LoudAudioMonitor: LoudAudioMonitor };
  global.ProctorDetection = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
