// Browser-side proctoring detection logic (pure, testable).
// Detection itself runs locally in the browser (FaceDetector API and/or
// COCO-SSD object detection). No video is recorded or uploaded; only the
// counts below are used to decide whether to warn the student.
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
    if (this.streak < this.requiredStreak) return null;
    var last = this.lastWarnedAt[issue.type];
    if (last != null && now - last < this.cooldownMs) return null;
    this.lastWarnedAt[issue.type] = now;
    this.streak = 0; this.streakType = null;
    return issue;
  };
  IssueTracker.prototype.reset = function () {
    this.streakType = null; this.streak = 0; this.lastWarnedAt = {};
  };

  var api = { evaluateFrame: evaluateFrame, IssueTracker: IssueTracker };
  global.ProctorDetection = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
