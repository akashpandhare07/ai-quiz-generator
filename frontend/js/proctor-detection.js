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
  function evaluateFrame(obs, options) {
    obs = obs || {};
    // options = Admin-selected checks; null/undefined = all (legacy).
    var on = function (name) {
      return !options || options.indexOf(name) !== -1;
    };
    if (on("phone_detection") && obs.phoneDetected) {
      return { type: "phone", reason: "Mobile phone detected in camera" };
    }
    if (on("second_person") &&
        ((obs.faceCount != null && obs.faceCount > 1) ||
         (obs.personCount != null && obs.personCount > 1))) {
      return { type: "second-person", reason: "Second person detected in camera" };
    }
    if (on("no_face") && obs.faceCount != null && obs.faceCount === 0) {
      return { type: "no-face", reason: "No face detected in camera" };
    }
    if (on("look_away") && obs.lookAway) {
      return { type: "look-away", reason: "Looking away from the screen detected" };
    }
    if (on("low_light") && obs.brightness != null && obs.brightness < 35) {
      return { type: "low-light",
               reason: "Camera image is too dark (low light). Please improve the lighting" };
    }
    return null;
  }

  // Approximate head turn from BlazeFace landmarks:
  // [rightEye, leftEye, nose, mouth, rightEar, leftEar] (image x,y).
  // Nose far from the eye midpoint (relative to eye distance) means
  // the head is turned sideways; nose close to the mouth line
  // relative to eye-nose distance suggests looking down. This is an
  // estimate, so app.js requires a streak before warning.
  function headTurned(landmarks) {
    if (!landmarks || landmarks.length < 4) return false;
    var pt = function (p) {
      return Array.isArray(p) ? p : [p.x, p.y];
    };
    var re = pt(landmarks[0]), le = pt(landmarks[1]);
    var nose = pt(landmarks[2]), mouth = pt(landmarks[3]);
    var eyeDist = Math.hypot(le[0] - re[0], le[1] - re[1]);
    if (!eyeDist) return false;
    var midX = (re[0] + le[0]) / 2;
    var yaw = Math.abs(nose[0] - midX) / eyeDist;
    var eyeY = (re[1] + le[1]) / 2;
    var noseDrop = (nose[1] - eyeY) / eyeDist;
    var mouthDrop = (mouth[1] - nose[1]) / eyeDist;
    return yaw > 0.55 || (noseDrop > 1.15 && mouthDrop < 0.35);
  }

  // Mean brightness (0-255) of sampled RGBA pixels.
  function frameBrightness(data) {
    if (!data || !data.length) return null;
    var total = 0, count = 0;
    for (var i = 0; i < data.length; i += 16) {
      total += 0.299 * data[i] + 0.587 * data[i + 1] +
               0.114 * data[i + 2];
      count++;
    }
    return count ? total / count : null;
  }

  // Turns per-frame issues into warnings without spamming: an issue
  // must be seen `requiredStreak` times within `windowMs`, and the same
  // issue type can warn at most once per `cooldownMs`. Sightings are
  // counted in a sliding window instead of requiring strictly
  // consecutive checks: camera models flicker (a second person is seen,
  // missed for one check, seen again), and resetting on every clear
  // frame meant such warnings never fired.
  function IssueTracker(options) {
    options = options || {};
    this.requiredStreak = options.requiredStreak || 2;
    // Per-type overrides, e.g. a mobile phone warns on the first clear
    // detection while no-face needs a longer streak (students blink /
    // look down briefly). Cooldowns can also differ per type.
    this.requiredStreaks = options.requiredStreaks || {};
    this.cooldowns = options.cooldowns || {};
    this.cooldownMs = options.cooldownMs == null ? 15000 : options.cooldownMs;
    this.windowMs = options.windowMs == null ? 6000 : options.windowMs;
    this.sightings = {};   // type -> [timestamps within the window]
    this.lastWarnedAt = {};
  }
  IssueTracker.prototype.observe = function (issue, now) {
    now = now == null ? Date.now() : now;
    if (!issue) return null;  // clear frame: sightings expire by time
    var seen = (this.sightings[issue.type] || [])
      .filter(function (at) { return now - at <= this.windowMs; }, this);
    seen.push(now);
    this.sightings[issue.type] = seen;
    var required = this.requiredStreaks[issue.type] || this.requiredStreak;
    if (seen.length < required) return null;
    var cooldown = this.cooldowns[issue.type] == null
      ? this.cooldownMs : this.cooldowns[issue.type];
    var last = this.lastWarnedAt[issue.type];
    if (last != null && now - last < cooldown) return null;
    this.lastWarnedAt[issue.type] = now;
    this.sightings[issue.type] = [];
    return issue;
  };
  IssueTracker.prototype.reset = function () {
    this.sightings = {}; this.lastWarnedAt = {};
  };

  // Loud-audio monitor: counts loud time cumulatively. Normal speech
  // fluctuates and has brief pauses, so a short dip (graceMs) does not
  // reset the count; only sustained quiet does. A cough/short word
  // therefore does not warn, but talking/shouting does. The warning
  // goes through the same addWarning() path as every other warning,
  // so it counts toward the 3-warning auto-submit.
  function LoudAudioMonitor(options) {
    options = options || {};
    // Phone/laptop microphones report normal-to-loud speech at a low
    // RMS (often 0.02-0.06), so the old 0.08 threshold rarely fired.
    this.threshold = options.threshold == null ? 0.035 : options.threshold;
    this.sustainedMs = options.sustainedMs == null ? 1000 : options.sustainedMs;
    this.graceMs = options.graceMs == null ? 900 : options.graceMs;
    this.cooldownMs = options.cooldownMs == null ? 10000 : options.cooldownMs;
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

  // Effective loudness from one analyser frame. Speech peaks are much
  // higher than its RMS, so a peak-aware level detects talking far
  // more reliably than RMS alone; the sustained-time requirement in
  // LoudAudioMonitor still stops a cough or click from warning.
  function audioLevel(rms, peak) {
    return Math.max(rms || 0, (peak || 0) * 0.5);
  }

  // COCO-SSD predictions -> counts. Thresholds are deliberately low:
  // a phone held at arm's length / a second person partly behind the
  // student often scores only 0.25-0.4, so the old >0.35 cut missed
  // both. The tracker streak/cooldown still guards against one-off
  // false positives for second-person; phone warns on first sighting.
  function summarizePredictions(preds) {
    preds = preds || [];
    var persons = preds.filter(function (p) {
      return p.class === "person" && p.score > 0.30; });
    var phones = preds.filter(function (p) {
      return p.class === "cell phone" && p.score > 0.25; });
    return { personCount: persons.length,
             phoneDetected: phones.length > 0,
             phoneScore: phones.length
               ? Math.max.apply(null, phones.map(function (p) { return p.score; }))
               : 0 };
  }

  var api = { evaluateFrame: evaluateFrame, IssueTracker: IssueTracker,
              summarizePredictions: summarizePredictions, headTurned: headTurned,
              frameBrightness: frameBrightness,
              LoudAudioMonitor: LoudAudioMonitor, audioLevel: audioLevel };
  global.ProctorDetection = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
