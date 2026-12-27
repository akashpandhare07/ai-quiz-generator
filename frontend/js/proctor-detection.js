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

  // Loud-audio monitor: warns only when the microphone level stays
  // above `threshold` (RMS, 0..1) continuously for `sustainedMs`, so a
  // short cough or one word does not warn but talking/shouting or a
  // loud phone nearby does. Cooldown prevents warning spam.
  function LoudAudioMonitor(options) {
    options = options || {};
    this.threshold = options.threshold == null ? 0.25 : options.threshold;
    this.sustainedMs = options.sustainedMs == null ? 2000 : options.sustainedMs;
    this.cooldownMs = options.cooldownMs == null ? 15000 : options.cooldownMs;
    this.loudSince = null;
    this.lastWarnedAt = null;
  }
  // level: RMS 0..1. Returns an issue object when a warning is due.
  LoudAudioMonitor.prototype.observe = function (level, now) {
    now = now == null ? Date.now() : now;
    if (!(level > this.threshold)) { this.loudSince = null; return null; }
    if (this.loudSince == null) this.loudSince = now;
    if (now - this.loudSince < this.sustainedMs) return null;
    if (this.lastWarnedAt != null && now - this.lastWarnedAt < this.cooldownMs) {
      return null;
    }
    this.lastWarnedAt = now;
    this.loudSince = null;
    return { type: "loud-audio",
             reason: "Loud audio detected. Please stay silent during the quiz" };
  };
  LoudAudioMonitor.prototype.reset = function () {
    this.loudSince = null; this.lastWarnedAt = null;
  };

  var api = { evaluateFrame: evaluateFrame, IssueTracker: IssueTracker,
              LoudAudioMonitor: LoudAudioMonitor };
  global.ProctorDetection = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
