/**
 * LEO Dosimetry - SAA/GCR Separation & Pass-Audit Client-Side Parity Engine (v1.3.0)
 * Author: Gaston Dana (@GasMan), Volunteer Open-Science Contributor to NASA OSDR AWG.
 *
 * Mathematically mirrors `scripts/leo_saa_eval.py` for NASA OSDR AWG Thread #3665
 * ("LEO Dosimetry - SAA/GCR Separation Using ML"):
 *   - Default untuned 0.00 boundary baseline (Merge, gap=2.0 min; 0.50 in [0, 1] probability mode)
 *   - Toggleable Exploratory Hysteresis preset (+0.20 / -0.10 signed, 0.65 / 0.35 probability; tuned on W1/W2)
 *   - Auto-detection of `martin_saa` alongside `human_label` with quiet-background auto-orbit splitting
 *   - Hybrid "Arm-and-Confirm" two-stage trigger state machine (IDLE -> ARMED -> ACTIVE_SAA -> COOLDOWN)
 *   - Pass-level Precision / Recall / F1 + seeded pass-level bootstrap 95% CIs (1,000 resamples, seed=42)
 *   - Lag parity (#248): mean entry/exit lag (min, det - hum) + median entry lead (s, pos=earlier) & median exit lag (s)
 *   - Raw False Alarm (FA) counts alongside FA/observed day (#249) + SAA Dose Fraction (%)
 *   - SPACEDOS Collaborative Model Comparison CSV Exporter, Validator & Direct Interval Scorer (`pass_id,start_utc,end_utc`)
 *   - Automated Label Discrepancy Auditor & vector SVG publication snapshot generator
 */

export const LEO_SCHEMA_VERSION = "1.3.0";
export const DEFAULT_LEO_RULE = "merge";
export const DEFAULT_DEMO_ORIGIN_UTC = "2020-11-04T00:00:00Z";
export const SPACEDOS_CSV_HEADER = ["model_id", "start_utc", "end_utc"];
export const REFERENCE_MARKS_CSV_HEADER = ["pass_id", "start_utc", "end_utc"];

export const LAG_SIGN_CONVENTIONS = {
  entry_lead_lag_min:
    "mean(detector_start - human_start) in minutes (positive = late, negative = earlier)",
  exit_lag_min:
    "mean(detector_end - human_end) in minutes (positive = late exit, negative = early exit)",
  median_entry_lead_s:
    "median(human_start - detector_start) in seconds (positive = earlier; reconciles with #244/#247)",
  median_exit_lag_s:
    "median(detector_end - human_end) in seconds (positive = late exit)",
};

export const GROUND_TRUTH_SCOPE = {
  ruling_ref: "Martin Dec 8, 2026 (#255-#259)",
  official_reference_window: "15 Oct - 7 Nov 2020",
  train_window: "15 Oct - 3 Nov 2020",
  held_out_test_window: "4 - 7 Nov 2020",
  retired_non_ground_truth:
    "Late Nov / early Dec Window 2 marks and PASS_26 are retired as non-ground-truth working notes.",
  default_threshold_policy:
    "Default evaluation uses the untuned 0.00 boundary baseline (Merge); Hysteresis (+0.20 / -0.10) is retained as an exploratory preset (tuned on W1/W2).",
};

export const LEO_DEMO_BADGE =
  "Illustrative Synthetic LEO Demo - drop your own pass CSV/JSON to audit real telemetry";

export const LEO_PROVENANCE_PYTHON =
  "User-Loaded Cohort · leo_saa_eval.py Python";

export const LEO_PROVENANCE_BROWSER =
  "User-Loaded Cohort · Local Browser Eval";

export const DETECTOR_COLORS = {
  flux: "#f8fafc",
  human: "#34d399",      // Emerald
  nasa_flag: "#fb923c",  // Amber/Orange
  model_a: "#a78bfa",    // Violet
  model_b: "#38bdf8",    // Cyan
  hybrid: "#f472b6",     // Rose/Magenta (highlighted two-stage trigger)
};

const HARD_GAP_MIN = 5.0;
const OUTAGE_GAP_MIN = 360.0; // 6h gap excluded from observed_days for FA/day
export const DEFAULT_HYSTERESIS_ENTER = 0.65;
export const DEFAULT_HYSTERESIS_EXIT = 0.35;
export const DEFAULT_MERGE_THRESHOLD = 0.5;
export const DEFAULT_SIGNED_HYSTERESIS_ENTER = 0.2;
export const DEFAULT_SIGNED_HYSTERESIS_EXIT = -0.1;
export const DEFAULT_SIGNED_MERGE_THRESHOLD = 0.0;
const DEFAULT_MERGE_GAP_MIN = 2.0;
const DEFAULT_MIN_DURATION_MIN = 1.0;
const DEFAULT_BOOTSTRAP_RESAMPLES = 1000;
const DEFAULT_SEED = 42;

// Verified NASA ephemeris SAA box thresholds (OSDR AWG Thread #3665 / coordsFluxLabels.csv)
export const NASA_STRICT_B_UT = 23.0;       // 23,000 nT
export const NASA_TOLERANT_B_UT = 23.23;    // 23,230 nT (1% tolerance)
export const NASA_L_SHELL_MAX = 3.0;
export const SAA_AUTO_FLUX_THRESHOLD = 0.268;
const B_FIELD_NT_DETECT_THRESHOLD = 200.0;

export function getDefaultThresholds(scoreMode = "probability") {
  if (scoreMode === "signed") {
    return {
      enter_threshold: DEFAULT_SIGNED_HYSTERESIS_ENTER,
      exit_threshold: DEFAULT_SIGNED_HYSTERESIS_EXIT,
      merge_threshold: DEFAULT_SIGNED_MERGE_THRESHOLD,
      merge_gap_min: DEFAULT_MERGE_GAP_MIN,
      min_duration_min: DEFAULT_MIN_DURATION_MIN,
    };
  }
  return {
    enter_threshold: DEFAULT_HYSTERESIS_ENTER,
    exit_threshold: DEFAULT_HYSTERESIS_EXIT,
    merge_threshold: DEFAULT_MERGE_THRESHOLD,
    merge_gap_min: DEFAULT_MERGE_GAP_MIN,
    min_duration_min: DEFAULT_MIN_DURATION_MIN,
  };
}

function roundN(val, decimals) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(val * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round2(val) {
  return roundN(val, 2);
}

function round3(val) {
  return roundN(val, 3);
}

function medianValue(values) {
  if (!values || !values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function round4(val) {
  return roundN(val, 4);
}

function round6(val) {
  const r = roundN(val, 6);
  return r === null ? 0 : r;
}

function mulberry32(seed) {
  let state = (seed >>> 0) || 1;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (idx - lo) * (sortedAsc[hi] - sortedAsc[lo]);
}

/**
 * Return the accurate provenance pill text distinguishing:
 *   1. Built-in Illustrative Synthetic LEO Demo
 *   2. Python `leo_saa_eval.py` JSON import
 *   3. Direct browser CSV/TSV drop
 */
export function getLeoProvenanceBadgeText(dataset) {
  if (!dataset || dataset.isIllustrativeDemo) {
    return LEO_DEMO_BADGE;
  }
  const method = String(dataset.provenance?.method || "").toLowerCase();
  if (
    dataset.sourceKind === "leo_python_json" ||
    ((method.includes("leo_saa_eval.py") || method.includes("python")) &&
      !method.includes("browser"))
  ) {
    return LEO_PROVENANCE_PYTHON;
  }
  return LEO_PROVENANCE_BROWSER;
}

export function segmentEventsHysteresis(
  times,
  scores,
  enterThreshold = DEFAULT_HYSTERESIS_ENTER,
  exitThreshold = DEFAULT_HYSTERESIS_EXIT,
  minDurationMin = DEFAULT_MIN_DURATION_MIN
) {
  const n = times.length;
  if (n === 0) return [];
  const events = [];
  let active = false;
  let startIdx = 0;

  for (let i = 0; i < n; i += 1) {
    if (active && i > 0 && times[i] - times[i - 1] > HARD_GAP_MIN) {
      const startT = times[startIdx];
      const endT = times[i - 1];
      if (endT - startT >= minDurationMin - 1e-9) {
        events.push({ start: round6(startT), end: round6(endT) });
      }
      active = false;
    }

    const s = Number(scores[i]);
    if (!active) {
      if (s >= enterThreshold) {
        active = true;
        startIdx = i;
      }
    } else if (s < exitThreshold) {
      const startT = times[startIdx];
      const endT = times[i - 1];
      if (endT - startT >= minDurationMin - 1e-9) {
        events.push({ start: round6(startT), end: round6(endT) });
      }
      active = false;
    }
  }

  if (active) {
    const startT = times[startIdx];
    const endT = times[n - 1];
    if (endT - startT >= minDurationMin - 1e-9) {
      events.push({ start: round6(startT), end: round6(endT) });
    }
  }
  return events;
}

export function segmentEventsMerge(
  times,
  scores,
  threshold = DEFAULT_MERGE_THRESHOLD,
  mergeGapMin = DEFAULT_MERGE_GAP_MIN,
  minDurationMin = DEFAULT_MIN_DURATION_MIN
) {
  const n = times.length;
  if (n === 0) return [];

  const rawIntervals = [];
  let active = false;
  let startIdx = 0;

  for (let i = 0; i < n; i += 1) {
    if (active && i > 0 && times[i] - times[i - 1] > HARD_GAP_MIN) {
      rawIntervals.push([times[startIdx], times[i - 1]]);
      active = false;
    }
    const on = Number(scores[i]) >= threshold;
    if (!active && on) {
      active = true;
      startIdx = i;
    } else if (active && !on) {
      rawIntervals.push([times[startIdx], times[i - 1]]);
      active = false;
    }
  }
  if (active) {
    rawIntervals.push([times[startIdx], times[n - 1]]);
  }
  if (!rawIntervals.length) return [];

  const merged = [rawIntervals[0].slice()];
  for (let i = 1; i < rawIntervals.length; i += 1) {
    const [startT, endT] = rawIntervals[i];
    if (startT - merged[merged.length - 1][1] <= mergeGapMin + 1e-9) {
      merged[merged.length - 1][1] = endT;
    } else {
      merged.push([startT, endT]);
    }
  }

  const events = [];
  for (const [startT, endT] of merged) {
    if (endT - startT >= minDurationMin - 1e-9) {
      events.push({ start: round6(startT), end: round6(endT) });
    }
  }
  return events;
}

function normalizeBFieldRows(rows) {
  let maxB = -Infinity;
  let hasB = false;
  for (const r of rows) {
    if (r.b_field !== null && r.b_field !== undefined && Number.isFinite(Number(r.b_field))) {
      const fb = Number(r.b_field);
      hasB = true;
      if (fb > maxB) maxB = fb;
    }
  }
  if (!hasB) {
    return {
      rows: rows.map((r) => ({ ...r })),
      bFieldUnit: null,
      normalizedFromNt: false,
    };
  }
  const isNt = maxB > B_FIELD_NT_DETECT_THRESHOLD;
  return {
    rows: rows.map((r) => ({
      ...r,
      b_field:
        isNt && r.b_field !== null && r.b_field !== undefined && Number.isFinite(Number(r.b_field))
          ? Number(r.b_field) / 1000.0
          : r.b_field,
    })),
    bFieldUnit: isNt ? "nT" : "uT",
    normalizedFromNt: isNt,
  };
}

export function resolveScoringConfig(rows, options = {}) {
  let minScore = Infinity;
  let maxScore = -Infinity;
  for (const r of rows) {
    for (const col of ["model_a", "model_b"]) {
      const val = r[col];
      if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
        const fv = Number(val);
        if (fv < minScore) minScore = fv;
        if (fv > maxScore) maxScore = fv;
      }
    }
  }
  if (!Number.isFinite(minScore)) {
    minScore = 0.0;
    maxScore = 1.0;
  }

  const detectedMode =
    minScore < -1e-6 || maxScore > 1.0 + 1e-6 ? "signed" : "probability";
  const reqMode = String(options.scoreMode || "auto").trim().toLowerCase();
  const resolvedMode =
    reqMode === "signed" || reqMode === "probability" ? reqMode : detectedMode;

  const defaults = getDefaultThresholds(resolvedMode);
  const enterRaw =
    options.hysteresisEnter !== undefined &&
    options.hysteresisEnter !== null &&
    options.hysteresisEnter !== "" &&
    Number.isFinite(Number(options.hysteresisEnter))
      ? Number(options.hysteresisEnter)
      : defaults.enter_threshold;
  let exitRaw =
    options.hysteresisExit !== undefined &&
    options.hysteresisExit !== null &&
    options.hysteresisExit !== "" &&
    Number.isFinite(Number(options.hysteresisExit))
      ? Number(options.hysteresisExit)
      : defaults.exit_threshold;
  const mergeRaw =
    options.mergeThreshold !== undefined &&
    options.mergeThreshold !== null &&
    options.mergeThreshold !== "" &&
    Number.isFinite(Number(options.mergeThreshold))
      ? Number(options.mergeThreshold)
      : defaults.merge_threshold;
  const mergeGapRaw =
    options.mergeGapMin !== undefined &&
    options.mergeGapMin !== null &&
    Number.isFinite(Number(options.mergeGapMin))
      ? Number(options.mergeGapMin)
      : DEFAULT_MERGE_GAP_MIN;
  const minDurRaw =
    options.minDurationMin !== undefined &&
    options.minDurationMin !== null &&
    Number.isFinite(Number(options.minDurationMin))
      ? Number(options.minDurationMin)
      : DEFAULT_MIN_DURATION_MIN;

  if (exitRaw > enterRaw) {
    exitRaw = enterRaw;
  }

  return {
    score_mode: resolvedMode,
    detected_score_mode: detectedMode,
    score_min: round4(minScore),
    score_max: round4(maxScore),
    enter_threshold: round4(enterRaw),
    exit_threshold: round4(exitRaw),
    merge_threshold: round4(mergeRaw),
    merge_gap_min: round4(mergeGapRaw),
    min_duration_min: round4(minDurRaw),
  };
}

function computeObservedDurationMin(rows) {
  if (!rows.length) {
    return { durationMin: 1.0, observedMin: 1.0, outageGapCount: 0 };
  }
  const times = rows.map((r) => Number(r.time_min)).sort((a, b) => a - b);
  const durationMin = Math.max(times[times.length - 1] - times[0], 1.0);
  let observedMin = 0.0;
  let outageGapCount = 0;
  for (let i = 1; i < times.length; i += 1) {
    const dt = times[i] - times[i - 1];
    if (dt <= 0) continue;
    if (dt > OUTAGE_GAP_MIN) {
      outageGapCount += 1;
    } else {
      observedMin += dt;
    }
  }
  return {
    durationMin,
    observedMin: Math.max(observedMin, 1.0),
    outageGapCount,
  };
}

function computeNasaBoxDiagnostics(rows) {
  let samplesWithBl = 0;
  let strictBoxSamples = 0;
  let tolerantBoxSamples = 0;
  let saaAutoSamples = 0;
  let strictAgreements = 0;
  let offBoxHumanSamples = 0;

  for (const r of rows) {
    if (r.b_field === null || r.b_field === undefined || r.l_shell === null || r.l_shell === undefined) {
      continue;
    }
    const fb = Number(r.b_field);
    const fl = Number(r.l_shell);
    if (!Number.isFinite(fb) || !Number.isFinite(fl)) continue;

    samplesWithBl += 1;
    const inStrict = fb < NASA_STRICT_B_UT && fl < NASA_L_SHELL_MAX;
    const inTol = fb < NASA_TOLERANT_B_UT && fl < NASA_L_SHELL_MAX;
    if (inStrict) strictBoxSamples += 1;
    if (inTol) {
      tolerantBoxSamples += 1;
      if (Number(r.flux || 0) > SAA_AUTO_FLUX_THRESHOLD) {
        saaAutoSamples += 1;
      }
    }
    const nasaOn = r.nasa_flag !== null && r.nasa_flag !== undefined && Number(r.nasa_flag) >= 0.5;
    if (nasaOn === inStrict) strictAgreements += 1;
    const humanOn =
      r.human_label !== null && r.human_label !== undefined && Number(r.human_label) >= 0.5;
    if (humanOn && !inTol) offBoxHumanSamples += 1;
  }

  return {
    strict_b_ut: NASA_STRICT_B_UT,
    tolerant_b_ut: NASA_TOLERANT_B_UT,
    l_shell_max: NASA_L_SHELL_MAX,
    saa_auto_flux_threshold: SAA_AUTO_FLUX_THRESHOLD,
    samples_with_bl: samplesWithBl,
    strict_box_samples: strictBoxSamples,
    tolerant_box_samples: tolerantBoxSamples,
    saa_auto_samples: saaAutoSamples,
    nasa_flag_strict_agreement_pct:
      samplesWithBl > 0 ? round3((100.0 * strictAgreements) / samplesWithBl) : null,
    off_box_human_samples: offBoxHumanSamples,
  };
}

function segmentSignal(times, scores, rule, isBinary = false, cfg = null) {
  const enterThr = cfg?.enter_threshold ?? DEFAULT_HYSTERESIS_ENTER;
  const exitThr = cfg?.exit_threshold ?? DEFAULT_HYSTERESIS_EXIT;
  const mergeThr = cfg?.merge_threshold ?? DEFAULT_MERGE_THRESHOLD;
  const mergeGap = cfg?.merge_gap_min ?? DEFAULT_MERGE_GAP_MIN;
  const minDur = cfg?.min_duration_min ?? DEFAULT_MIN_DURATION_MIN;

  if (isBinary) {
    if (rule === "merge") {
      return segmentEventsMerge(times, scores, 0.5, mergeGap, minDur);
    }
    return segmentEventsHysteresis(times, scores, 0.5, 0.5, minDur);
  }
  if (rule === "merge") {
    return segmentEventsMerge(times, scores, mergeThr, mergeGap, minDur);
  }
  return segmentEventsHysteresis(times, scores, enterThr, exitThr, minDur);
}

function eventsToMask(times, events) {
  return times.map((t) =>
    events.some((ev) => ev.start - 1e-5 <= t && t <= ev.end + 1e-5)
  );
}

export function runHybridArmAndConfirm(times, nasaFlags, bFields, lShells, modelBEvents) {
  const n = times.length;
  const mbMask = eventsToMask(times, modelBEvents);

  let state = "IDLE";
  let armedStart = null;
  let confirmStart = null;

  const confirmedEvents = [];
  const disarmedArms = [];
  const statesTrace = [];

  for (let i = 0; i < n; i += 1) {
    const t = times[i];
    const nf = nasaFlags[i];
    let posArm = false;
    if (nf !== null && nf !== undefined) {
      posArm = Number(nf) >= 0.5;
    } else if (bFields[i] !== null && bFields[i] !== undefined && lShells[i] !== null && lShells[i] !== undefined) {
      const rawB = Number(bFields[i]);
      const bUt = rawB > B_FIELD_NT_DETECT_THRESHOLD ? rawB / 1000.0 : rawB;
      posArm = bUt < NASA_STRICT_B_UT && Number(lShells[i]) < NASA_L_SHELL_MAX;
    }
    const mbOn = mbMask[i];

    if (state === "IDLE") {
      if (mbOn) {
        state = "ACTIVE_SAA";
        armedStart = t;
        confirmStart = t;
      } else if (posArm) {
        state = "ARMED";
        armedStart = t;
      }
    } else if (state === "ARMED") {
      if (mbOn) {
        state = "ACTIVE_SAA";
        confirmStart = t;
      } else if (!posArm) {
        if (armedStart !== null) {
          disarmedArms.push({
            start: round6(armedStart),
            end: round6(times[Math.max(0, i - 1)]),
          });
        }
        state = "IDLE";
        armedStart = null;
      }
    } else if (state === "ACTIVE_SAA") {
      if (!mbOn) {
        const endT = times[Math.max(0, i - 1)];
        confirmedEvents.push({
          start: round6(armedStart),
          armed_start: round6(armedStart),
          confirm_start: round6(confirmStart),
          end: round6(endT),
          pre_alert_lead_min: round4(confirmStart - armedStart),
        });
        armedStart = null;
        confirmStart = null;
        state = posArm ? "COOLDOWN" : "IDLE";
      }
    } else if (state === "COOLDOWN") {
      if (mbOn) {
        state = "ACTIVE_SAA";
        armedStart = t;
        confirmStart = t;
      } else if (!posArm) {
        state = "IDLE";
      }
    }
    statesTrace.push(state);
  }

  if (state === "ACTIVE_SAA" && armedStart !== null && confirmStart !== null) {
    const endT = times[n - 1];
    confirmedEvents.push({
      start: round6(armedStart),
      armed_start: round6(armedStart),
      confirm_start: round6(confirmStart),
      end: round6(endT),
      pre_alert_lead_min: round4(confirmStart - armedStart),
    });
  } else if (state === "ARMED" && armedStart !== null) {
    disarmedArms.push({ start: round6(armedStart), end: round6(times[n - 1]) });
  }

  return {
    events: confirmedEvents,
    disarmed_arms: disarmedArms,
    states: statesTrace,
  };
}

function intervalOverlap(a, b) {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

function matchPassEvents(gtEvents, predEvents) {
  const pairs = [];
  for (let gi = 0; gi < gtEvents.length; gi += 1) {
    for (let pi = 0; pi < predEvents.length; pi += 1) {
      const ov = intervalOverlap(gtEvents[gi], predEvents[pi]);
      if (ov > 0) pairs.push({ ov, gi, pi });
    }
  }
  pairs.sort((a, b) => b.ov - a.ov);

  const matchedG = new Set();
  const matchedP = new Set();
  const entryLags = [];
  const exitLags = [];
  const ious = [];

  for (const { ov, gi, pi } of pairs) {
    if (matchedG.has(gi) || matchedP.has(pi)) continue;
    matchedG.add(gi);
    matchedP.add(pi);
    const g = gtEvents[gi];
    const p = predEvents[pi];
    const union = Math.max(g.end, p.end) - Math.min(g.start, p.start);
    ious.push(union > 0 ? ov / union : 1.0);
    entryLags.push(p.start - g.start);
    exitLags.push(p.end - g.end);
  }

  return {
    tp: matchedG.size,
    fp: predEvents.length - matchedP.size,
    fn: gtEvents.length - matchedG.size,
    entry_lags: entryLags,
    exit_lags: exitLags,
    ious,
  };
}

function computePrf(tp, fp, fn) {
  const prec = tp + fp > 0 ? tp / (tp + fp) : 0;
  const rec = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
  return { prec, rec, f1 };
}

function buildPassBootstrapIndices(nPasses, nBoot = DEFAULT_BOOTSTRAP_RESAMPLES, seed = DEFAULT_SEED) {
  if (nPasses === 0 || nBoot <= 0) return null;
  const rng = mulberry32(seed);
  const indices = new Array(nBoot);
  for (let b = 0; b < nBoot; b += 1) {
    const draw = new Array(nPasses);
    for (let k = 0; k < nPasses; k += 1) {
      draw[k] = Math.floor(rng() * nPasses);
    }
    indices[b] = draw;
  }
  return indices;
}

function passBootstrapCi(perPassCounts, bootIndices) {
  if (!bootIndices || !perPassCounts.length) {
    return {
      ci: { precision: [0, 0], recall: [0, 0], f1: [0, 0] },
      f1Draws: null,
    };
  }
  const nBoot = bootIndices.length;
  const precs = new Array(nBoot);
  const recs = new Array(nBoot);
  const f1Draws = new Array(nBoot);

  for (let b = 0; b < nBoot; b += 1) {
    const draw = bootIndices[b];
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (let k = 0; k < draw.length; k += 1) {
      const c = perPassCounts[draw[k]];
      tp += c[0];
      fp += c[1];
      fn += c[2];
    }
    const { prec, rec, f1 } = computePrf(tp, fp, fn);
    precs[b] = prec;
    recs[b] = rec;
    f1Draws[b] = f1;
  }

  const precsSorted = precs.slice().sort((a, b) => a - b);
  const recsSorted = recs.slice().sort((a, b) => a - b);
  const f1Sorted = f1Draws.slice().sort((a, b) => a - b);

  return {
    ci: {
      precision: [round4(percentile(precsSorted, 2.5)) || 0, round4(percentile(precsSorted, 97.5)) || 0],
      recall: [round4(percentile(recsSorted, 2.5)) || 0, round4(percentile(recsSorted, 97.5)) || 0],
      f1: [round4(percentile(f1Sorted, 2.5)) || 0, round4(percentile(f1Sorted, 97.5)) || 0],
    },
    f1Draws,
  };
}

function computePassSampleDts(times) {
  const n = times.length;
  if (n === 0) return [];
  if (n === 1) return [0.5];
  const dts = new Array(n);
  for (let i = 0; i < n; i += 1) {
    let dt;
    if (i === 0) dt = times[1] - times[0];
    else if (i === n - 1) dt = times[n - 1] - times[n - 2];
    else dt = 0.5 * (times[i + 1] - times[i - 1]);
    dts[i] = Math.max(0, Math.min(dt, HARD_GAP_MIN));
  }
  return dts;
}

function evaluateRule(groupedPasses, rule, observedDays, scoringConfig, nBoot, seed) {
  const cfg = scoringConfig || {
    score_mode: "probability",
    enter_threshold: DEFAULT_HYSTERESIS_ENTER,
    exit_threshold: DEFAULT_HYSTERESIS_EXIT,
    merge_threshold: DEFAULT_MERGE_THRESHOLD,
    merge_gap_min: DEFAULT_MERGE_GAP_MIN,
    min_duration_min: DEFAULT_MIN_DURATION_MIN,
  };
  const detectorKeys = ["nasa_flag", "model_a", "model_b", "hybrid"];
  const detectorLabels = {
    nasa_flag: "NASA Flag",
    model_a: "Model A (Sensor)",
    model_b: "Model B (Sensor + B/L)",
    hybrid: "Hybrid (Arm & Confirm)",
  };

  const perPassCounts = Object.fromEntries(detectorKeys.map((k) => [k, []]));
  const entryLagsAll = Object.fromEntries(detectorKeys.map((k) => [k, []]));
  const exitLagsAll = Object.fromEntries(detectorKeys.map((k) => [k, []]));
  const detectorDose = Object.fromEntries(detectorKeys.map((k) => [k, 0]));
  let humanDose = 0;
  let totalDose = 0;

  const passSummaries = [];
  const discrepancies = [];

  for (const [passId, rows] of groupedPasses) {
    const times = rows.map((r) => r.time_min);
    const fluxes = rows.map((r) => r.flux);
    const bFields = rows.map((r) => r.b_field);
    const lShells = rows.map((r) => r.l_shell);
    const nasaArr = rows.map((r) => r.nasa_flag);
    const maArr = rows.map((r) => r.model_a);
    const mbArr = rows.map((r) => r.model_b);
    const humanArr = rows.map((r) => r.human_label);

    const humanEvents = segmentSignal(times, humanArr, rule, true, cfg);
    const nasaEvents = segmentSignal(times, nasaArr, rule, true, cfg);
    const maEvents = segmentSignal(times, maArr, rule, false, cfg);
    const mbEvents = segmentSignal(times, mbArr, rule, false, cfg);
    const hybridRes = runHybridArmAndConfirm(times, nasaArr, bFields, lShells, mbEvents);
    const hybridEvents = hybridRes.events;

    const eventsByDet = {
      human: humanEvents,
      nasa_flag: nasaEvents,
      model_a: maEvents,
      model_b: mbEvents,
      hybrid: hybridEvents,
    };

    const dts = computePassSampleDts(times);
    for (let i = 0; i < times.length; i += 1) {
      totalDose += fluxes[i] * dts[i];
    }

    const hMask = eventsToMask(times, humanEvents);
    const maMask = eventsToMask(times, maEvents);
    const mbMask = eventsToMask(times, mbEvents);
    for (let i = 0; i < times.length; i += 1) {
      if (hMask[i]) humanDose += fluxes[i] * dts[i];
    }

    // Per-pass NASA box diagnostics & off-box high-flux sample tracking
    let strictBoxSamples = 0;
    let tolerantBoxSamples = 0;
    let saaAutoSamples = 0;
    let offBoxHumanSamples = 0;
    let offBoxHighFluxSamples = 0;
    let hasBlSamples = false;

    for (let i = 0; i < times.length; i += 1) {
      const bv = bFields[i];
      const lv = lShells[i];
      if (bv === null || bv === undefined || lv === null || lv === undefined) continue;
      hasBlSamples = true;
      const inStrict = bv < NASA_STRICT_B_UT && lv < NASA_L_SHELL_MAX;
      const inTol = bv < NASA_TOLERANT_B_UT && lv < NASA_L_SHELL_MAX;
      if (inStrict) strictBoxSamples += 1;
      if (inTol) {
        tolerantBoxSamples += 1;
        if (fluxes[i] > SAA_AUTO_FLUX_THRESHOLD) saaAutoSamples += 1;
      } else {
        if (hMask[i]) offBoxHumanSamples += 1;
        if (fluxes[i] > SAA_AUTO_FLUX_THRESHOLD && (hMask[i] || maMask[i] || mbMask[i])) {
          offBoxHighFluxSamples += 1;
        }
      }
    }

    const perDetMatch = {};
    for (const det of detectorKeys) {
      const m = matchPassEvents(humanEvents, eventsByDet[det]);
      perDetMatch[det] = m;
      perPassCounts[det].push([m.tp, m.fp, m.fn]);
      entryLagsAll[det].push(...m.entry_lags);
      exitLagsAll[det].push(...m.exit_lags);

      const dMask = eventsToMask(times, eventsByDet[det]);
      for (let i = 0; i < times.length; i += 1) {
        if (dMask[i]) detectorDose[det] += fluxes[i] * dts[i];
      }
    }

    const autoCount =
      (nasaEvents.length > 0 ? 1 : 0) +
      (maEvents.length > 0 ? 1 : 0) +
      (mbEvents.length > 0 ? 1 : 0);
    const peakFlux = fluxes.length ? Math.max(...fluxes) : 0;
    let discrepancyItem = null;

    const isOffBoxHighFlux =
      hasBlSamples &&
      ((nasaEvents.length === 0 &&
        (humanEvents.length > 0 || maEvents.length > 0 || mbEvents.length > 0) &&
        offBoxHighFluxSamples >= 3) ||
        (tolerantBoxSamples === 0 && peakFlux > 1.0 && offBoxHighFluxSamples >= 2));

    if (autoCount === 3 && humanEvents.length === 0) {
      discrepancyItem = {
        pass_id: passId,
        code: "MISSING_HUMAN_LABEL",
        severity: "high",
        priority: 1,
        detectors_active: 3,
        peak_flux: round3(peakFlux),
        summary: "3/3 Automated Detectors Active · Missing Human Label",
        detail: `NASA Flag, Model A, and Model B all detected an SAA pass (peak flux ${peakFlux.toFixed(1)}) while human_label is absent. Flagged for expert annotation review.`,
      };
    } else if (humanEvents.length > 0 && mbEvents.length > 0) {
      const mbM = perDetMatch.model_b;
      const hyM = perDetMatch.hybrid;
      const maxExitDiv = Math.max(0, ...mbM.exit_lags.map((x) => Math.abs(x)));
      const maxEntryDiv = Math.max(0, ...mbM.entry_lags.map((x) => Math.abs(x)));
      const minIou = mbM.ious.length ? Math.min(...mbM.ious) : 0;
      if (maxExitDiv >= 2.5 || maxEntryDiv >= 2.5 || minIou < 0.65) {
        const signDelta = mbM.exit_lags.length
          ? `${mbM.exit_lags[0] >= 0 ? "+" : ""}${mbM.exit_lags[0].toFixed(1)} min`
          : "";
        discrepancyItem = {
          pass_id: passId,
          code: "BOUNDARY_DIVERGENCE",
          severity: "medium",
          priority: 2,
          detectors_active: autoCount,
          peak_flux: round3(peakFlux),
          summary: signDelta
            ? `Human vs. Model B Boundary Divergence (IoU ${minIou.toFixed(2)}, exit delta ${signDelta})`
            : `Human vs. Model B Boundary Divergence (IoU ${minIou.toFixed(2)})`,
          detail: `Human boundary and Model B / Hybrid boundary diverge strongly (Model B exit delta ${maxExitDiv.toFixed(1)} min, Hybrid exit delta ${(hyM.exit_lags.length ? Math.abs(hyM.exit_lags[0]) : 0).toFixed(1)} min). Inspect flux shoulder before freezing training labels.`,
        };
      }
    }

    if (!discrepancyItem && isOffBoxHighFlux) {
      discrepancyItem = {
        pass_id: passId,
        code: "OFF_BOX_HIGH_FLUX",
        severity: "medium",
        priority: 2,
        detectors_active: autoCount,
        peak_flux: round3(peakFlux),
        summary: `Off-Box High-Flux Pass (${offBoxHighFluxSamples} samples outside L<3, B<23,230 nT)`,
        detail: `High radiation flux (peak ${peakFlux.toFixed(2)} > ${SAA_AUTO_FLUX_THRESHOLD}) occurred outside the 1% tolerant NASA SAA box (B < ${NASA_TOLERANT_B_UT.toFixed(2)} uT / 23,230 nT, L < ${NASA_L_SHELL_MAX.toFixed(1)}). Review for outer-belt, polar-horn, or solar particle activity.`,
      };
    } else if (
      !discrepancyItem &&
      nasaEvents.length > 0 &&
      maEvents.length === 0 &&
      mbEvents.length === 0 &&
      humanEvents.length === 0
    ) {
      discrepancyItem = {
        pass_id: passId,
        code: "NASA_UNCONFIRMED_ARM",
        severity: "low",
        priority: 3,
        detectors_active: 1,
        peak_flux: round3(peakFlux),
        summary: "NASA Position False Alarm · Suppressed by Hybrid Arm-and-Confirm",
        detail: `NASA Flag activated on GCR-level background (peak flux ${peakFlux.toFixed(1)}) without Model A/B or Human confirmation; Hybrid entered ARMED and disarmed with 0 false alarm.`,
      };
    }

    if (discrepancyItem) {
      discrepancyItem.window_start = round4(times[0]);
      discrepancyItem.window_end = round4(times[times.length - 1]);
      discrepancies.push(discrepancyItem);
    }

    const validBs = bFields.filter((b) => b !== null && b !== undefined);
    const validLs = lShells.filter((l) => l !== null && l !== undefined);

    passSummaries.push({
      pass_id: passId,
      start_min: round4(times[0]),
      end_min: round4(times[times.length - 1]),
      peak_flux: round3(peakFlux),
      min_b_field: validBs.length ? round3(Math.min(...validBs)) : null,
      min_l_shell: validLs.length ? round3(Math.min(...validLs)) : null,
      has_human_saa: humanEvents.length > 0,
      strict_box_samples: strictBoxSamples,
      tolerant_box_samples: tolerantBoxSamples,
      saa_auto_samples: saaAutoSamples,
      off_box_human_samples: offBoxHumanSamples,
      off_box_high_flux_samples: offBoxHighFluxSamples,
      events: eventsByDet,
      hybrid_disarmed_arms: hybridRes.disarmed_arms,
      metrics: {
        hybrid_entry_lag_min: perDetMatch.hybrid.entry_lags.length
          ? round3(perDetMatch.hybrid.entry_lags[0])
          : null,
        hybrid_exit_lag_min: perDetMatch.hybrid.exit_lags.length
          ? round3(perDetMatch.hybrid.exit_lags[0])
          : null,
        hybrid_entry_lead_s: perDetMatch.hybrid.entry_lags.length
          ? round2(-perDetMatch.hybrid.entry_lags[0] * 60.0)
          : null,
        hybrid_exit_lag_s: perDetMatch.hybrid.exit_lags.length
          ? round2(perDetMatch.hybrid.exit_lags[0] * 60.0)
          : null,
        nasa_entry_lag_min: perDetMatch.nasa_flag.entry_lags.length
          ? round3(perDetMatch.nasa_flag.entry_lags[0])
          : null,
        nasa_exit_lag_min: perDetMatch.nasa_flag.exit_lags.length
          ? round3(perDetMatch.nasa_flag.exit_lags[0])
          : null,
        nasa_entry_lead_s: perDetMatch.nasa_flag.entry_lags.length
          ? round2(-perDetMatch.nasa_flag.entry_lags[0] * 60.0)
          : null,
        nasa_exit_lag_s: perDetMatch.nasa_flag.exit_lags.length
          ? round2(perDetMatch.nasa_flag.exit_lags[0] * 60.0)
          : null,
      },
      discrepancy_code: discrepancyItem ? discrepancyItem.code : null,
      discrepancy_severity: discrepancyItem ? discrepancyItem.severity : null,
    });
  }

  discrepancies.sort((a, b) => a.priority - b.priority || a.pass_id.localeCompare(b.pass_id));

  const scoreboard = {};
  const sharedBootIndices = buildPassBootstrapIndices(groupedPasses.length, nBoot, seed);
  const bootF1ByDet = {};
  const f1PointByDet = {};

  for (const det of detectorKeys) {
    let tpSum = 0;
    let fpSum = 0;
    let fnSum = 0;
    for (const [tp, fp, fn] of perPassCounts[det]) {
      tpSum += tp;
      fpSum += fp;
      fnSum += fn;
    }
    const { prec, rec, f1 } = computePrf(tpSum, fpSum, fnSum);
    const { ci, f1Draws } = passBootstrapCi(perPassCounts[det], sharedBootIndices);
    bootF1ByDet[det] = f1Draws;
    f1PointByDet[det] = f1;

    const eLags = entryLagsAll[det];
    const xLags = exitLagsAll[det];
    const entryMean = eLags.length
      ? eLags.reduce((acc, v) => acc + v, 0) / eLags.length
      : null;
    const exitMean = xLags.length
      ? xLags.reduce((acc, v) => acc + v, 0) / xLags.length
      : null;
    const medianEntryLeadS = eLags.length ? medianValue(eLags.map((v) => -v * 60.0)) : null;
    const medianExitLagS = xLags.length ? medianValue(xLags.map((v) => v * 60.0)) : null;
    const faPerDay = fpSum / Math.max(observedDays, 1 / 24);
    const dosePct = totalDose > 0 ? (100 * detectorDose[det]) / totalDose : 0;

    scoreboard[det] = {
      id: det,
      label: detectorLabels[det],
      tp: tpSum,
      fp: fpSum,
      fn: fnSum,
      false_alarms_raw: fpSum,
      precision: round4(prec),
      recall: round4(rec),
      f1: round4(f1),
      ci_95: ci,
      delta_f1_vs_nasa: null,
      entry_lead_lag_min: round3(entryMean),
      exit_lag_min: round3(exitMean),
      median_entry_lead_s: round2(medianEntryLeadS),
      median_exit_lag_s: round2(medianExitLagS),
      false_alarms_per_day: round3(faPerDay),
      saa_dose_fraction_pct: round3(dosePct),
    };
  }

  // Paired pass-level bootstrap Delta F1 vs. NASA Flag (CI excludes 0 => significant)
  const nasaF1Point = f1PointByDet.nasa_flag || 0;
  const nasaF1Draws = bootF1ByDet.nasa_flag;
  for (const det of ["model_a", "model_b", "hybrid"]) {
    const deltaPoint = round4(f1PointByDet[det] - nasaF1Point) || 0;
    const detDraws = bootF1ByDet[det];
    let lo = deltaPoint;
    let hi = deltaPoint;
    if (detDraws && nasaF1Draws) {
      const diffs = detDraws.map((v, i) => v - nasaF1Draws[i]).sort((a, b) => a - b);
      lo = round4(percentile(diffs, 2.5)) || 0;
      hi = round4(percentile(diffs, 97.5)) || 0;
    }
    scoreboard[det].delta_f1_vs_nasa = {
      delta: deltaPoint,
      ci_95: [lo, hi],
      significant: lo > 0 || hi < 0,
    };
  }

  return {
    rule,
    parameters:
      rule === "hysteresis"
        ? {
            score_mode: cfg.score_mode,
            enter_threshold: round4(cfg.enter_threshold),
            exit_threshold: round4(cfg.exit_threshold),
            min_duration_min: round4(cfg.min_duration_min),
            preset_id: "exploratory_hysteresis",
            preset_label: "Exploratory (tuned on W1/W2)",
            is_exploratory: true,
          }
        : {
            score_mode: cfg.score_mode,
            threshold: round4(cfg.merge_threshold),
            merge_gap_min: round4(cfg.merge_gap_min),
            min_duration_min: round4(cfg.min_duration_min),
            preset_id: "baseline_000",
            preset_label:
              cfg.score_mode === "signed"
                ? "0.00 Baseline (untuned)"
                : "0.50 Baseline (untuned)",
            is_exploratory: false,
          },
    scoreboard,
    human_saa_dose_fraction_pct: round3(totalDose > 0 ? (100 * humanDose) / totalDose : 0),
    passes: passSummaries,
    discrepancies,
  };
}

const ISO_UTC_Z_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

export function formatUtcIsoZ(epochMs) {
  const roundedMs = Math.round(Number(epochMs));
  const dt = new Date(roundedMs);
  if (!Number.isFinite(dt.getTime())) {
    throw new Error(`Invalid UTC timestamp epoch: ${epochMs}`);
  }
  const iso = dt.toISOString();
  if (iso.endsWith(".000Z")) {
    return `${iso.slice(0, -5)}Z`;
  }
  return iso.replace(/(\.\d*?[1-9])0+Z$/, "$1Z");
}

export function parseSpacedosUtcIsoZ(raw) {
  const s = String(raw ?? "").trim();
  const match = ISO_UTC_Z_REGEX.exec(s);
  if (!match) {
    throw new Error(
      `Timestamp '${s}' must be ISO 8601 UTC ending in 'Z' (e.g., 2020-11-04T05:12:00Z).`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] || "";
  const ms = fracRaw ? Math.round(Number(`0.${fracRaw}`) * 1000) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Timestamp '${s}' contains out-of-range calendar or clock values.`);
  }
  const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(epochMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new Error(`Timestamp '${s}' is not a valid calendar date.`);
  }
  return epochMs;
}

function resolveOriginUtcFromRows(rows, fallbackOriginUtc = null) {
  for (const r of rows) {
    if (r.epoch_s !== null && r.epoch_s !== undefined && Number.isFinite(Number(r.epoch_s))) {
      const originEpochMs = (Number(r.epoch_s) - Number(r.time_min || 0) * 60.0) * 1000.0;
      return formatUtcIsoZ(originEpochMs);
    }
  }
  return fallbackOriginUtc || null;
}

export function evaluateLeoRows(rows, options = {}) {
  const bootstrapResamples = options.bootstrapResamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const seed = options.seed ?? DEFAULT_SEED;
  const defaultRule =
    String(options.defaultRule || DEFAULT_LEO_RULE).trim().toLowerCase() === "hysteresis"
      ? "hysteresis"
      : DEFAULT_LEO_RULE;
  const datasetLabel = options.datasetLabel || "LEO Dosimetry SAA/GCR Pass Cohort";
  const note =
    options.note ||
    `Computed locally in browser from ${rows.length} samples (pass-level bootstrap=${bootstrapResamples}, seed=${seed}; no server upload).`;

  const { rows: normRows, bFieldUnit, normalizedFromNt } = normalizeBFieldRows(rows);
  const scoringConfig = resolveScoringConfig(normRows, options);
  const originUtc = resolveOriginUtcFromRows(normRows, options.originUtc || null);

  const groupedMap = new Map();
  for (const row of normRows) {
    const pid = String(row.pass_id);
    if (!groupedMap.has(pid)) groupedMap.set(pid, []);
    groupedMap.get(pid).push({ ...row });
  }
  const groupedPasses = Array.from(groupedMap.entries());

  const { durationMin, observedMin, outageGapCount } = computeObservedDurationMin(normRows);
  const durationDays = Math.max(durationMin / 1440.0, 1.0 / 24.0);
  const observedDays = Math.max(observedMin / 1440.0, 1.0 / 24.0);
  const nasaBoxDiagnostics = computeNasaBoxDiagnostics(normRows);

  const rules = {
    hysteresis: evaluateRule(
      groupedPasses,
      "hysteresis",
      observedDays,
      scoringConfig,
      bootstrapResamples,
      seed
    ),
    merge: evaluateRule(
      groupedPasses,
      "merge",
      observedDays,
      scoringConfig,
      bootstrapResamples,
      seed
    ),
  };

  const passTraces = {};
  for (const [pid, prows] of groupedPasses) {
    passTraces[pid] = prows.map((r) => ({
      time_min: round4(r.time_min),
      flux: round3(r.flux),
      b_field: round3(r.b_field),
      l_shell: round3(r.l_shell),
      nasa_flag: round3(r.nasa_flag),
      model_a: round3(r.model_a),
      model_b: round3(r.model_b),
      human_label: round3(r.human_label),
    }));
  }

  const isIllustrativeDemo = Boolean(options.isIllustrativeDemo);

  return {
    schema_version: LEO_SCHEMA_VERSION,
    summary: {
      total_samples: normRows.length,
      total_passes: groupedPasses.length,
      duration_min: round3(durationMin),
      duration_days: round4(durationDays),
      observed_min: round3(observedMin),
      observed_days: round4(observedDays),
      outage_gap_count: outageGapCount,
      default_rule: defaultRule,
      origin_utc: originUtc,
      score_mode: scoringConfig.score_mode,
      detected_score_mode: scoringConfig.detected_score_mode,
      score_range: [scoringConfig.score_min, scoringConfig.score_max],
      b_field_unit: bFieldUnit,
      b_field_normalized_to_ut: normalizedFromNt,
      nasa_box_diagnostics: nasaBoxDiagnostics,
      lag_sign_conventions: { ...LAG_SIGN_CONVENTIONS },
      ground_truth_scope: { ...GROUND_TRUTH_SCOPE },
      bootstrap_resamples: bootstrapResamples,
      seed,
    },
    rules,
    pass_traces: passTraces,
    provenance: {
      method:
        options.method ||
        "Pass-level SAA/GCR Eval - 0.00 Baseline (Merge) & Exploratory Hysteresis - Hybrid Arm-and-Confirm - Bootstrap 95% CI (local browser JS v1.2.0)",
      dataset_label: datasetLabel,
      note,
    },
    isIllustrativeDemo,
    sourceKind: isIllustrativeDemo ? "illustrative_demo" : "browser_csv",
  };
}

function parseDelimitedText(rawText, filename = "") {
  const cleaned = String(rawText || "").replace(/^\uFEFF/, "").trim();
  if (!cleaned) throw new Error("Uploaded radiation pass file is empty.");
  const firstNl = cleaned.indexOf("\n");
  const headerLine = firstNl === -1 ? cleaned : cleaned.slice(0, firstNl);
  const tabCount = (headerLine.match(/\t/g) || []).length;
  const commaCount = (headerLine.match(/,/g) || []).length;
  const delimiter = /\.tsv$|\.txt$/i.test(filename) || tabCount > commaCount ? "\t" : ",";

  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 7) {
    throw new Error("Radiation pass CSV/TSV must contain a header row and at least 6 telemetry rows.");
  }

  const parseLine = (line) => {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = parseLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseLine(lines[i]);
    const obj = {};
    for (let j = 0; j < headers.length; j += 1) {
      obj[headers[j]] = cells[j] ?? "";
    }
    rows.push(obj);
  }
  return { headers, rows };
}

function toNumOrNull(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseTimestampMs(rawTs) {
  const s = String(rawTs || "").trim();
  if (!s) return NaN;
  const iso = s.replace(/^(\d{4}-\d{2}-\d{2})\s+/, "$1T");
  return Date.parse(iso);
}

export function parseLeoCsvText(csvText, filename = "leo_passes.csv") {
  const { headers, rows: rawDicts } = parseDelimitedText(csvText, filename);
  const hMap = new Map(headers.map((h) => [h.toLowerCase(), h]));
  const pick = (...cands) => cands.map((c) => hMap.get(c)).find(Boolean) || null;

  const timeCol = pick("time_min", "elapsed_min", "t_min", "minutes");
  const tsCol = pick("timestamp_utc", "timestamp", "time_utc", "utc");
  const fluxCol = pick("flux", "dose_rate", "count_rate", "proton_flux", "rate");
  const bCol = pick("b_field", "b_ut", "b_nt", "b_mag", "b");
  const lCol = pick("l_shell", "l_mcilwain", "l");
  const nasaCol = pick("nasa_flag", "nasa_saa", "ephemeris_flag", "saa_flag");
  const maCol = pick("model_a", "model_a_score", "sensor_model", "ocsvm_a", "svm_a");
  const mbCol = pick("model_b", "model_b_score", "sensor_bl_model", "ocsvm_b", "svm_b");
  const humanCol = pick(
    "human_label",
    "martin_saa",
    "human_saa",
    "martins_marks",
    "martin_label",
    "ground_truth",
    "label",
    "saa"
  );
  const passCol = pick("pass_id", "orbit_id", "pass", "orbit");

  if (!timeCol && !tsCol) {
    throw new Error("Input CSV/TSV must include a 'time_min' or 'timestamp_utc' column.");
  }
  if (!fluxCol) {
    throw new Error("Input CSV/TSV must include a numeric 'flux' column.");
  }

  let originMs = null;
  const parsed = [];
  for (const r of rawDicts) {
    let tVal = timeCol ? toNumOrNull(r[timeCol]) : null;
    let epochS = null;
    if (tsCol && r[tsCol]) {
      const ms = parseTimestampMs(r[tsCol]);
      if (Number.isFinite(ms)) {
        if (originMs === null) originMs = ms;
        epochS = ms / 1000.0;
        if (tVal === null) {
          tVal = (ms - originMs) / 60000;
        }
      }
    }
    const fluxVal = toNumOrNull(r[fluxCol]);
    if (tVal === null || fluxVal === null) continue;

    const rowObj = {
      time_min: tVal,
      flux: fluxVal,
      b_field: bCol ? toNumOrNull(r[bCol]) : null,
      l_shell: lCol ? toNumOrNull(r[lCol]) : null,
      nasa_flag: nasaCol ? toNumOrNull(r[nasaCol]) : null,
      model_a: maCol ? toNumOrNull(r[maCol]) : null,
      model_b: mbCol ? toNumOrNull(r[mbCol]) : null,
      human_label: humanCol ? toNumOrNull(r[humanCol]) : null,
      pass_id: passCol ? String(r[passCol] || "").trim() : "",
    };
    if (epochS !== null) {
      rowObj.epoch_s = epochS;
    }
    parsed.push(rowObj);
  }

  if (parsed.length < 6) {
    throw new Error(`Expected at least 6 valid radiation telemetry rows; found ${parsed.length}.`);
  }

  parsed.sort((a, b) => a.time_min - b.time_min);

  const sortedFlux = parsed.map((r) => r.flux).sort((a, b) => a - b);
  const p25 = percentile(sortedFlux, 25);
  const p95 = percentile(sortedFlux, 95);
  const span = Math.max(p95 - p25, 1e-6);

  // Detect nT vs uT for fallback B/L classification (retain raw b_field so evaluateLeoRows records source units)
  let maxB = -Infinity;
  for (const r of parsed) {
    if (r.b_field !== null && r.b_field > maxB) maxB = r.b_field;
  }
  const bScale = maxB > B_FIELD_NT_DETECT_THRESHOLD ? 1000.0 : 1.0;

  const hasExplicitPass = parsed.some((r) => Boolean(r.pass_id));
  let autoPassIdx = 1;
  let pendingOrbitSplit = false;
  const t0 = parsed[0].time_min;

  for (let i = 0; i < parsed.length; i += 1) {
    const row = parsed[i];
    const bUt = row.b_field !== null ? row.b_field / bScale : null;
    const inStrictBox =
      bUt !== null &&
      row.l_shell !== null &&
      bUt < NASA_STRICT_B_UT &&
      row.l_shell < NASA_L_SHELL_MAX;
    const inTolBox =
      bUt !== null &&
      row.l_shell !== null &&
      bUt < NASA_TOLERANT_B_UT &&
      row.l_shell < NASA_L_SHELL_MAX;

    const normFlux = Math.max(0, Math.min(1, (row.flux - p25) / span));
    if (row.nasa_flag === null) {
      row.nasa_flag = inStrictBox ? 1.0 : 0.0;
    }
    if (row.model_a === null) {
      row.model_a = round4(normFlux);
    }
    if (row.model_b === null) {
      const blBoost = inTolBox ? 0.15 : bUt !== null && bUt > 33.0 ? -0.1 : 0.0;
      row.model_b = round4(Math.max(0, Math.min(1, normFlux + blBoost)));
    }
    if (row.human_label === null) {
      row.human_label = 0.0;
    }

    if (!hasExplicitPass) {
      if (i > 0) {
        const prevRow = parsed[i - 1];
        const dt = row.time_min - prevRow.time_min;
        if (dt > HARD_GAP_MIN) {
          autoPassIdx += 1;
          pendingOrbitSplit = false;
        } else {
          if (
            Math.floor((row.time_min - t0) / 92) !== Math.floor((prevRow.time_min - t0) / 92)
          ) {
            pendingOrbitSplit = true;
          }
          if (pendingOrbitSplit) {
            const curActive = row.human_label >= 0.5 || row.nasa_flag >= 0.5;
            const prevActive = prevRow.human_label >= 0.5 || prevRow.nasa_flag >= 0.5;
            if (!curActive && !prevActive) {
              autoPassIdx += 1;
              pendingOrbitSplit = false;
            }
          }
        }
      }
      row.pass_id = `PASS_${String(autoPassIdx).padStart(2, "0")}`;
    } else if (!row.pass_id) {
      row.pass_id = i > 0 ? parsed[i - 1].pass_id : "PASS_01";
    }
  }

  return parsed;
}

export function evaluateLeoCsvText(csvText, options = {}) {
  const filename = options.filename || "leo_passes.csv";
  const parsed = parseLeoCsvText(csvText, filename);

  return evaluateLeoRows(parsed, {
    datasetLabel: options.datasetLabel || filename.replace(/\.(csv|tsv|txt)$/i, ""),
    note: options.note,
    bootstrapResamples: options.bootstrapResamples ?? DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: options.seed ?? DEFAULT_SEED,
    isIllustrativeDemo: Boolean(options.isIllustrativeDemo),
    scoreMode: options.scoreMode,
    hysteresisEnter: options.hysteresisEnter,
    hysteresisExit: options.hysteresisExit,
    mergeThreshold: options.mergeThreshold,
    mergeGapMin: options.mergeGapMin,
    minDurationMin: options.minDurationMin,
  });
}

export function extractRowsFromEvalPayload(payload) {
  if (!payload || !payload.pass_traces) return [];
  const originUtc = payload.summary?.origin_utc || null;
  let originEpochS = null;
  if (originUtc) {
    try {
      originEpochS = parseSpacedosUtcIsoZ(originUtc) / 1000.0;
    } catch {
      originEpochS = null;
    }
  }
  const rows = [];
  for (const [passId, trace] of Object.entries(payload.pass_traces)) {
    for (const pt of trace || []) {
      const row = {
        pass_id: passId,
        time_min: pt.time_min,
        flux: pt.flux,
        b_field: pt.b_field ?? null,
        l_shell: pt.l_shell ?? null,
        nasa_flag: pt.nasa_flag ?? 0,
        model_a: pt.model_a ?? 0,
        model_b: pt.model_b ?? 0,
        human_label: pt.human_label ?? 0,
      };
      if (originEpochS !== null && Number.isFinite(Number(pt.time_min))) {
        row.epoch_s = originEpochS + Number(pt.time_min) * 60.0;
      }
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.time_min - b.time_min);
  return rows;
}

export function validateLeoEvalJson(payload, sourceName = "leo_eval.json") {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid LEO evaluation JSON: expected an object from scripts/leo_saa_eval.py.");
  }
  if (!payload.rules || !payload.rules.hysteresis || !payload.rules.merge) {
    throw new Error("Invalid LEO evaluation JSON: missing 'rules.hysteresis' and 'rules.merge'.");
  }
  if (!payload.pass_traces || typeof payload.pass_traces !== "object") {
    throw new Error("Invalid LEO evaluation JSON: missing 'pass_traces'.");
  }
  const passIds = Object.keys(payload.pass_traces);
  if (passIds.length === 0) {
    throw new Error("Invalid LEO evaluation JSON: 'pass_traces' has zero orbital passes.");
  }

  const prov = payload.provenance || {};
  const label = String(prov.dataset_label || sourceName.replace(/\.json$/i, ""));
  const note = String(prov.note || "Loaded from scripts/leo_saa_eval.py JSON export.");
  const method = String(
    prov.method || "Pass-level SAA/GCR Eval · leo_saa_eval.py (Python)"
  );
  const lower = `${label} ${note}`.toLowerCase();
  const isIllustrativeDemo =
    Boolean(payload.isIllustrativeDemo) || lower.includes("illustrative synthetic leo demo");
  const sourceKind = isIllustrativeDemo
    ? "illustrative_demo"
    : method.toLowerCase().includes("browser")
      ? "browser_csv"
      : "leo_python_json";

  return {
    ...payload,
    provenance: { method, dataset_label: label, note },
    isIllustrativeDemo,
    sourceKind,
  };
}

/**
 * Generate the exact same deterministic 12-pass synthetic LEO dataset as
 * `scripts/leo_saa_eval.py::generate_illustrative_demo_rows()` (explicitly synthetic demo).
 */
export function generateIllustrativeLeoDemoRows() {
  const passSpecs = [
    ["PASS_01", 0.0, "saa", 5.0, 13.0, 32.0, 0.5, 4.5, 1.5, 1.0, null],
    ["PASS_02", 129.0, "saa", 4.5, 13.5, 38.0, 1.0, 4.5, 1.5, 1.0, null],
    ["PASS_03", 258.0, "nasa_fa", 6.0, 11.5, 3.1, 0.0, 0.0, 0.0, 0.0, null],
    ["PASS_04", 387.0, "saa", 5.0, 13.5, 35.0, 0.5, 4.5, 2.0, 1.5, null],
    ["PASS_05", 516.0, "nasa_fa", 7.0, 12.0, 3.2, 0.0, 0.0, 0.0, 0.0, null],
    ["PASS_06", 645.0, "saa", 4.5, 14.0, 40.0, 1.0, 4.5, 1.5, 1.0, "ma_dip"],
    ["PASS_07", 774.0, "saa", 5.5, 13.0, 29.0, 0.5, 4.0, 2.0, 1.5, null],
    ["PASS_08", 903.0, "missed_human", 5.0, 13.0, 34.0, 0.5, 4.5, 1.5, 1.0, null],
    ["PASS_09", 1032.0, "saa", 4.5, 13.5, 39.0, 1.0, 4.5, 1.5, 1.0, null],
    ["PASS_10", 1161.0, "nasa_fa", 6.5, 11.5, 3.0, 0.0, 0.0, 0.0, 0.0, null],
    ["PASS_11", 1290.0, "saa", 4.5, 13.5, 36.0, 0.5, 4.5, 1.5, 1.0, "human_early_cut"],
    ["PASS_12", 1420.0, "quiet_gcr", 0.0, 0.0, 3.3, 0.0, 0.0, 0.0, 0.0, null],
  ];

  const rows = [];
  for (let pIdx = 0; pIdx < passSpecs.length; pIdx += 1) {
    const [pid, t0, kind, sStart, sEnd, peak, nLead, nTail, maLag, mbLag, special] = passSpecs[pIdx];
    const center = 0.5 * (sStart + sEnd);
    const halfW = Math.max(0.5 * (sEnd - sStart), 1.0);

    for (let step = 0; step < 41; step += 1) {
      const rel = step * 0.5;
      const tMin = t0 + rel;
      const gcr = 2.85 + 0.32 * Math.sin(0.37 * rel + pIdx * 1.1) + 0.14 * Math.cos(0.71 * rel + pIdx);

      let flux;
      let bField;
      let lShell;
      let humanFlag;
      let nasaFlag;
      let maScore;
      let mbScore;

      if (kind === "saa" || kind === "missed_human") {
        const z = (rel - center) / (halfW * 0.62);
        let saaBump = peak * Math.exp(-0.5 * z * z);
        if (rel > center) {
          saaBump += 0.14 * peak * Math.exp(-0.5 * Math.pow((rel - (sEnd - 0.8)) / 1.1, 2));
        }
        flux = gcr + saaBump;
        bField = 37.5 - 16.5 * Math.exp(-0.5 * Math.pow((rel - center) / (halfW * 0.88), 2));
        lShell = 2.65 - 1.32 * Math.exp(-0.5 * Math.pow((rel - center) / (halfW * 0.92), 2));

        const humanEnd = special === "human_early_cut" ? sEnd - 3.0 : sEnd;
        humanFlag = kind === "saa" && rel >= sStart && rel <= humanEnd ? 1 : 0;
        nasaFlag = rel >= sStart - nLead && rel <= sEnd + nTail ? 1 : 0;

        const maOnStart = sStart + maLag;
        const maOnEnd = sEnd + 0.5;
        const mbOnStart = sStart + mbLag;
        const mbOnEnd = sEnd + 0.5;

        if (rel >= maOnStart && rel <= maOnEnd) {
          maScore = 0.88 - 0.14 * Math.abs((rel - center) / Math.max(halfW, 1.0));
        } else if (rel >= maOnStart - 0.5 && rel < maOnStart) {
          maScore = 0.42;
        } else {
          maScore = 0.08 + 0.05 * Math.sin(rel + pIdx);
        }

        if (special === "ma_dip") {
          if (rel >= 8.5 && rel <= 9.5) {
            maScore = 0.40;
          } else if (Math.abs(rel - (maOnEnd + 0.5)) < 1e-6) {
            maScore = 0.22;
          } else if (rel >= maOnEnd + 1.0 && rel <= maOnEnd + 1.5) {
            maScore = 0.55;
          }
        }

        if (rel >= mbOnStart && rel <= mbOnEnd) {
          mbScore = 0.94 - 0.12 * Math.abs((rel - center) / Math.max(halfW, 1.0));
        } else if (rel >= mbOnStart - 0.5 && rel < mbOnStart) {
          mbScore = 0.44;
        } else {
          mbScore = 0.05 + 0.03 * Math.cos(rel + pIdx);
        }

        if (pid === "PASS_04") {
          if (Math.abs(rel - (mbOnEnd + 0.5)) < 1e-6) {
            mbScore = 0.20;
          } else if (rel >= mbOnEnd + 1.0 && rel <= mbOnEnd + 1.5) {
            mbScore = 0.54;
          }
        }
      } else if (kind === "nasa_fa") {
        flux = gcr + 0.18 * Math.exp(-0.5 * Math.pow((rel - center) / 2.2, 2));
        bField = 29.8 - 2.6 * Math.exp(-0.5 * Math.pow((rel - center) / 3.0, 2));
        lShell = 1.92 - 0.18 * Math.exp(-0.5 * Math.pow((rel - center) / 3.0, 2));
        humanFlag = 0;
        nasaFlag = rel >= sStart && rel <= sEnd ? 1 : 0;
        maScore = 0.11 + 0.04 * Math.sin(rel + pIdx);
        mbScore = 0.09 + 0.03 * Math.cos(rel + pIdx);
      } else {
        flux = gcr + 0.25 * Math.sin(0.25 * rel);
        bField = 43.2 + 1.4 * Math.cos(0.2 * rel);
        lShell = 3.35 + 0.25 * Math.sin(0.18 * rel);
        humanFlag = 0;
        nasaFlag = 0;
        maScore = 0.06 + 0.02 * Math.sin(rel);
        mbScore = 0.04 + 0.02 * Math.cos(rel);
      }

      rows.push({
        pass_id: pid,
        time_min: round4(tMin),
        flux: round3(Math.max(0.2, flux)),
        b_field: round3(bField),
        l_shell: round3(lShell),
        nasa_flag: nasaFlag,
        model_a: round3(Math.max(0.01, Math.min(0.99, maScore))),
        model_b: round3(Math.max(0.01, Math.min(0.99, mbScore))),
        human_label: humanFlag,
      });
    }
  }
  return rows;
}

export function serializeDemoRowsToCsv() {
  const rows = generateIllustrativeLeoDemoRows();
  const header = "pass_id,time_min,flux,b_field,l_shell,nasa_flag,model_a,model_b,human_label";
  const body = rows.map((r) =>
    [
      r.pass_id,
      r.time_min,
      r.flux,
      r.b_field,
      r.l_shell,
      r.nasa_flag,
      r.model_a,
      r.model_b,
      r.human_label,
    ].join(",")
  );
  return `${header}\n${body.join("\n")}\n`;
}

export function buildLeoDemoDataset() {
  const rows = generateIllustrativeLeoDemoRows();
  return evaluateLeoRows(rows, {
    datasetLabel: "Illustrative Synthetic LEO Demo: 12 Orbital Passes (Thread #3665)",
    note: `${LEO_DEMO_BADGE}. Synthetic 12-pass simulation only - not empirical RadLab, SPACEDOS, or ISS mission telemetry.`,
    method: "Pass-level SAA/GCR Eval · Merge & Hysteresis · Hybrid Arm-and-Confirm · Bootstrap 95% CI",
    bootstrapResamples: DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: DEFAULT_SEED,
    isIllustrativeDemo: true,
  });
}

function csvCell(val) {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Serialize flagged orbital pass discrepancies into a review-ready CSV table:
 *   pass_id,priority,code,reason,peak_flux,window_start,window_end
 */
export function serializeDiscrepanciesToCsv(discrepancies = [], passes = []) {
  const passById = new Map((passes || []).map((p) => [p.pass_id, p]));
  const header = "pass_id,priority,code,reason,peak_flux,window_start,window_end";
  const rows = (discrepancies || []).map((d) => {
    const passInfo = passById.get(d.pass_id);
    const winStart = d.window_start ?? passInfo?.start_min ?? "";
    const winEnd = d.window_end ?? passInfo?.end_min ?? "";
    const reason = d.summary || d.detail || "";
    return [
      d.pass_id,
      d.priority,
      d.code,
      reason,
      d.peak_flux ?? passInfo?.peak_flux ?? "",
      winStart,
      winEnd,
    ]
      .map(csvCell)
      .join(",");
  });
  return `${header}\n${rows.join("\n")}${rows.length ? "\n" : ""}`;
}

/**
 * Export predicted SAA intervals strictly matching the Dec 10, 2026 SPACEDOS Collaborative
 * Model Comparison Participant Brief (Post #264):
 *   - UTF-8 CSV with exact header: model_id,start_utc,end_utc
 *   - ISO 8601 UTC timestamps ending in 'Z'
 *   - Strictly sorted by start_utc
 *   - Positive-duration (end_utc > start_utc), non-overlapping [start, end) intervals
 */
export function exportSpacedosIntervalsCsv(dataset, options = {}) {
  const modelId = String(options.modelId || "").trim();
  if (!modelId) {
    throw new Error("modelId must be a non-empty string for SPACEDOS CSV export.");
  }
  const detector = options.detector || "hybrid";
  const ruleKey = options.rule || dataset?.summary?.default_rule || DEFAULT_LEO_RULE;
  const ruleObj = dataset?.rules?.[ruleKey];
  if (!ruleObj) {
    throw new Error(`Unknown rule '${ruleKey}'; expected 'merge' or 'hysteresis'.`);
  }

  const originStr =
    options.originUtc ||
    dataset?.summary?.origin_utc ||
    (dataset?.isIllustrativeDemo ? DEFAULT_DEMO_ORIGIN_UTC : null);
  if (!originStr) {
    throw new Error(
      "Dataset has relative time_min only (no UTC timestamps). Provide originUtc (ISO 8601 UTC ending in 'Z')."
    );
  }
  const originMs = parseSpacedosUtcIsoZ(originStr);

  const rawIntervals = [];
  for (const passObj of ruleObj.passes || []) {
    const events = passObj?.events?.[detector] || [];
    for (const ev of events) {
      const sMin = Number(ev.start);
      const eMin = Number(ev.end);
      if (!Number.isFinite(sMin) || !Number.isFinite(eMin) || eMin <= sMin) continue;
      const sMs = originMs + sMin * 60000.0;
      const eMs = originMs + eMin * 60000.0;
      if (eMs > sMs) rawIntervals.push([sMs, eMs]);
    }
  }

  rawIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged = [];
  for (const [sMs, eMs] of rawIntervals) {
    if (!merged.length) {
      merged.push([sMs, eMs]);
      continue;
    }
    const prev = merged[merged.length - 1];
    if (sMs < prev[1] - 1e-3 || Math.abs(sMs - prev[0]) < 1e-3) {
      prev[1] = Math.max(prev[1], eMs);
    } else {
      merged.push([sMs, eMs]);
    }
  }

  const lines = [SPACEDOS_CSV_HEADER.join(",")];
  for (const [sMs, eMs] of merged) {
    const sStr = formatUtcIsoZ(sMs);
    const eStr = formatUtcIsoZ(eMs);
    if (parseSpacedosUtcIsoZ(eStr) <= parseSpacedosUtcIsoZ(sStr)) continue;
    lines.push([modelId, sStr, eStr].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function parseCsvLineStrict(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Validate a SPACEDOS Collaborative Model Comparison interval CSV against the Dec 10, 2026
 * Participant Brief schema (exact parity with scripts/leo_saa_eval.py::validate_spacedos_csv_text).
 */
export function validateSpacedosCsvText(csvText, options = {}) {
  const errors = [];
  const warnings = [];
  const cleaned = String(csvText ?? "").replace(/^\uFEFF/, "");
  const rawLines = cleaned.split(/\r?\n/).filter((l) => l.trim() !== "");

  if (!rawLines.length) {
    errors.push({
      row: null,
      code: "EMPTY_FILE",
      message: "SPACEDOS CSV is empty. Expected header: model_id,start_utc,end_utc.",
    });
    return {
      valid: false,
      schema: "spacedos_saa_intervals_v1",
      expected_header: [...SPACEDOS_CSV_HEADER],
      row_count: 0,
      model_ids: [],
      total_duration_s: 0,
      errors,
      warnings,
    };
  }

  const header = parseCsvLineStrict(rawLines[0]);
  const headerMatches =
    header.length === SPACEDOS_CSV_HEADER.length &&
    header.every((col, idx) => col === SPACEDOS_CSV_HEADER[idx]);
  if (!headerMatches) {
    errors.push({
      row: 1,
      code: "INVALID_HEADER",
      message: `Header must be exactly 'model_id,start_utc,end_utc' (found: '${header.join(",")}').`,
    });
    return {
      valid: false,
      schema: "spacedos_saa_intervals_v1",
      expected_header: [...SPACEDOS_CSV_HEADER],
      row_count: Math.max(0, rawLines.length - 1),
      model_ids: [],
      total_duration_s: 0,
      errors,
      warnings,
    };
  }

  const dataLines = rawLines.slice(1);
  if (!dataLines.length) {
    warnings.push({
      row: null,
      code: "NO_INTERVAL_ROWS",
      message: "Header is valid, but file contains 0 predicted interval rows.",
    });
  }

  const expectedMid =
    options.expectedModelId !== undefined && options.expectedModelId !== null && String(options.expectedModelId).trim() !== ""
      ? String(options.expectedModelId).trim()
      : null;
  const allowMultipleModels = Boolean(options.allowMultipleModels);
  const seenModelIds = [];
  const seenModelSet = new Set();
  let firstModelId = null;
  let prevStartMs = null;
  let prevRowNum = null;
  let maxEndMs = null;
  let maxEndRowNum = null;
  let totalDurationS = 0;

  for (let i = 0; i < dataLines.length; i += 1) {
    const rowNum = i + 2;
    const cols = parseCsvLineStrict(dataLines[i]);
    if (cols.length !== 3) {
      errors.push({
        row: rowNum,
        code: "INVALID_COLUMN_COUNT",
        message: `Row ${rowNum} has ${cols.length} columns; expected exactly 3 (model_id,start_utc,end_utc).`,
      });
      continue;
    }

    const mid = cols[0].trim();
    const startRaw = cols[1].trim();
    const endRaw = cols[2].trim();

    if (!mid) {
      errors.push({
        row: rowNum,
        code: "EMPTY_MODEL_ID",
        message: `Row ${rowNum} has an empty model_id.`,
      });
    } else {
      if (!seenModelSet.has(mid)) {
        seenModelSet.add(mid);
        seenModelIds.push(mid);
      }
      if (expectedMid !== null && mid !== expectedMid) {
        errors.push({
          row: rowNum,
          code: "MODEL_ID_MISMATCH",
          message: `Row ${rowNum} model_id '${mid}' does not match expected '${expectedMid}'.`,
        });
      }
      if (firstModelId === null) {
        firstModelId = mid;
      } else if (!allowMultipleModels && mid !== firstModelId) {
        errors.push({
          row: rowNum,
          code: "INCONSISTENT_MODEL_ID",
          message: `Row ${rowNum} model_id '${mid}' differs from first row model_id '${firstModelId}'.`,
        });
      }
    }

    let startMs = null;
    let endMs = null;
    try {
      startMs = parseSpacedosUtcIsoZ(startRaw);
    } catch (err) {
      errors.push({
        row: rowNum,
        code: "INVALID_TIMESTAMP",
        message: `Row ${rowNum} start_utc invalid: ${err.message}`,
      });
    }
    try {
      endMs = parseSpacedosUtcIsoZ(endRaw);
    } catch (err) {
      errors.push({
        row: rowNum,
        code: "INVALID_TIMESTAMP",
        message: `Row ${rowNum} end_utc invalid: ${err.message}`,
      });
    }

    if (startMs === null || endMs === null) continue;

    const durS = (endMs - startMs) / 1000.0;
    if (durS <= 0) {
      errors.push({
        row: rowNum,
        code: "NON_POSITIVE_DURATION",
        message: `Row ${rowNum} has non-positive duration (${durS.toFixed(3)}s): end_utc '${endRaw}' must be strictly after start_utc '${startRaw}'.`,
      });
    } else {
      totalDurationS += durS;
    }

    if (prevStartMs !== null) {
      if (startMs < prevStartMs) {
        errors.push({
          row: rowNum,
          code: "UNSORTED_INTERVALS",
          message: `Row ${rowNum} start_utc '${startRaw}' is earlier than row ${prevRowNum} start_utc '${formatUtcIsoZ(prevStartMs)}'.`,
        });
      } else if (startMs === prevStartMs) {
        errors.push({
          row: rowNum,
          code: "DUPLICATE_START_UTC",
          message: `Row ${rowNum} start_utc '${startRaw}' duplicates row ${prevRowNum} (intervals must be strictly sorted by start_utc).`,
        });
      } else if (maxEndMs !== null && startMs < maxEndMs) {
        const overlapS = (maxEndMs - startMs) / 1000.0;
        errors.push({
          row: rowNum,
          code: "OVERLAPPING_INTERVALS",
          message: `Row ${rowNum} overlaps row ${maxEndRowNum} by ${overlapS.toFixed(3)}s under [start, end): start_utc '${startRaw}' < previous end_utc '${formatUtcIsoZ(maxEndMs)}'.`,
        });
      }
    }

    prevStartMs = startMs;
    prevRowNum = rowNum;
    if (maxEndMs === null || endMs > maxEndMs) {
      maxEndMs = endMs;
      maxEndRowNum = rowNum;
    }
  }

  return {
    valid: errors.length === 0,
    schema: "spacedos_saa_intervals_v1",
    expected_header: [...SPACEDOS_CSV_HEADER],
    row_count: dataLines.length,
    model_ids: seenModelIds,
    total_duration_s: round3(totalDurationS) || 0,
    errors,
    warnings,
  };
}

/**
 * Parse and validate an interval CSV in either:
 *   - Reference pass list schema: `pass_id,start_utc,end_utc` (e.g. martin_reference_marks_*.csv)
 *   - SPACEDOS prediction schema: `model_id,start_utc,end_utc` (Post #264 / Dec 10 Brief)
 *
 * Exact mathematical parity with `scripts/leo_saa_eval.py::parse_interval_csv_text`.
 */
export function parseIntervalCsvText(csvText, options = {}) {
  const expectedKind = options.expectedKind || "auto";
  const errors = [];
  const warnings = [];
  const cleaned = String(csvText ?? "").replace(/^\uFEFF/, "");
  const rawLines = cleaned.split(/\r?\n/).filter((l) => l.trim() !== "");

  if (!rawLines.length) {
    errors.push({
      row: null,
      code: "EMPTY_FILE",
      message:
        "Interval CSV is empty. Expected header: pass_id,start_utc,end_utc or model_id,start_utc,end_utc.",
    });
    return {
      valid: false,
      kind: "unknown",
      header: [],
      intervals: [],
      model_ids: [],
      row_count: 0,
      total_duration_s: 0,
      errors,
      warnings,
    };
  }

  const header = parseCsvLineStrict(rawLines[0]).map((c) => c.trim());
  const isRef =
    header.length === REFERENCE_MARKS_CSV_HEADER.length &&
    header.every((col, idx) => col === REFERENCE_MARKS_CSV_HEADER[idx]);
  const isPred =
    header.length === SPACEDOS_CSV_HEADER.length &&
    header.every((col, idx) => col === SPACEDOS_CSV_HEADER[idx]);
  const kind = isRef ? "reference_marks" : isPred ? "spacedos_prediction" : "unknown";

  if (kind === "unknown") {
    const expectedDesc =
      expectedKind === "reference_marks"
        ? "'pass_id,start_utc,end_utc'"
        : expectedKind === "spacedos_prediction"
          ? "'model_id,start_utc,end_utc'"
          : "'pass_id,start_utc,end_utc' or 'model_id,start_utc,end_utc'";
    errors.push({
      row: 1,
      code: "INVALID_HEADER",
      message: `Header must be ${expectedDesc} (found: '${header.join(",")}').`,
    });
    return {
      valid: false,
      kind: "unknown",
      header,
      intervals: [],
      model_ids: [],
      row_count: Math.max(0, rawLines.length - 1),
      total_duration_s: 0,
      errors,
      warnings,
    };
  }

  if (
    (expectedKind === "reference_marks" || expectedKind === "spacedos_prediction") &&
    kind !== expectedKind
  ) {
    const expectedHdr =
      expectedKind === "reference_marks"
        ? REFERENCE_MARKS_CSV_HEADER.join(",")
        : SPACEDOS_CSV_HEADER.join(",");
    errors.push({
      row: 1,
      code: "INVALID_HEADER",
      message: `Header must be exactly '${expectedHdr}' (found: '${header.join(",")}').`,
    });
    return {
      valid: false,
      kind,
      header,
      intervals: [],
      model_ids: [],
      row_count: Math.max(0, rawLines.length - 1),
      total_duration_s: 0,
      errors,
      warnings,
    };
  }

  const idColName = header[0];
  const dataLines = rawLines.slice(1);
  if (!dataLines.length) {
    warnings.push({
      row: null,
      code: "NO_INTERVAL_ROWS",
      message: "Header is valid, but file contains 0 interval rows.",
    });
  }

  const expectedMid =
    options.expectedModelId !== undefined &&
    options.expectedModelId !== null &&
    String(options.expectedModelId).trim() !== ""
      ? String(options.expectedModelId).trim()
      : null;
  const allowMultipleModels = Boolean(options.allowMultipleModels);
  const seenIds = [];
  const seenIdSet = new Set();
  let firstModelId = null;
  let prevStartMs = null;
  let prevRowNum = null;
  let maxEndMs = null;
  let maxEndRowNum = null;
  let totalDurationS = 0;
  const intervals = [];

  for (let i = 0; i < dataLines.length; i += 1) {
    const rowNum = i + 2;
    const cols = parseCsvLineStrict(dataLines[i]);
    if (cols.length !== 3) {
      errors.push({
        row: rowNum,
        code: "INVALID_COLUMN_COUNT",
        message: `Row ${rowNum} has ${cols.length} columns; expected exactly 3 (${header.join(",")}).`,
      });
      continue;
    }

    const idRaw = cols[0].trim();
    const startRaw = cols[1].trim();
    const endRaw = cols[2].trim();

    if (!idRaw) {
      errors.push({
        row: rowNum,
        code: "EMPTY_ID",
        message: `Row ${rowNum} has an empty ${idColName}.`,
      });
    } else if (kind === "reference_marks") {
      if (seenIdSet.has(idRaw)) {
        errors.push({
          row: rowNum,
          code: "DUPLICATE_PASS_ID",
          message: `Row ${rowNum} duplicates pass_id '${idRaw}'.`,
        });
      } else {
        seenIdSet.add(idRaw);
        seenIds.push(idRaw);
      }
    } else {
      if (!seenIdSet.has(idRaw)) {
        seenIdSet.add(idRaw);
        seenIds.push(idRaw);
      }
      if (expectedMid !== null && idRaw !== expectedMid) {
        errors.push({
          row: rowNum,
          code: "MODEL_ID_MISMATCH",
          message: `Row ${rowNum} model_id '${idRaw}' does not match expected '${expectedMid}'.`,
        });
      }
      if (firstModelId === null) {
        firstModelId = idRaw;
      } else if (!allowMultipleModels && idRaw !== firstModelId) {
        errors.push({
          row: rowNum,
          code: "INCONSISTENT_MODEL_ID",
          message: `Row ${rowNum} model_id '${idRaw}' differs from first row model_id '${firstModelId}'.`,
        });
      }
    }

    let startMs = null;
    let endMs = null;
    try {
      startMs = parseSpacedosUtcIsoZ(startRaw);
    } catch (err) {
      errors.push({
        row: rowNum,
        code: "INVALID_TIMESTAMP",
        message: `Row ${rowNum} start_utc invalid: ${err.message}`,
      });
    }
    try {
      endMs = parseSpacedosUtcIsoZ(endRaw);
    } catch (err) {
      errors.push({
        row: rowNum,
        code: "INVALID_TIMESTAMP",
        message: `Row ${rowNum} end_utc invalid: ${err.message}`,
      });
    }
    if (startMs === null || endMs === null) continue;

    const durS = (endMs - startMs) / 1000.0;
    if (durS <= 0) {
      errors.push({
        row: rowNum,
        code: "NON_POSITIVE_DURATION",
        message: `Row ${rowNum} has non-positive duration (${durS.toFixed(3)}s): end_utc '${endRaw}' must be strictly after start_utc '${startRaw}'.`,
      });
    } else {
      totalDurationS += durS;
    }

    if (prevStartMs !== null) {
      if (startMs < prevStartMs) {
        errors.push({
          row: rowNum,
          code: "UNSORTED_INTERVALS",
          message: `Row ${rowNum} start_utc '${startRaw}' is earlier than row ${prevRowNum} start_utc '${formatUtcIsoZ(prevStartMs)}'.`,
        });
      } else if (startMs === prevStartMs) {
        errors.push({
          row: rowNum,
          code: "DUPLICATE_START_UTC",
          message: `Row ${rowNum} start_utc '${startRaw}' duplicates row ${prevRowNum} (intervals must be strictly sorted by start_utc).`,
        });
      } else if (maxEndMs !== null && startMs < maxEndMs) {
        const overlapS = (maxEndMs - startMs) / 1000.0;
        errors.push({
          row: rowNum,
          code: "OVERLAPPING_INTERVALS",
          message: `Row ${rowNum} overlaps row ${maxEndRowNum} by ${overlapS.toFixed(3)}s under [start, end): start_utc '${startRaw}' < previous end_utc '${formatUtcIsoZ(maxEndMs)}'.`,
        });
      }
    }

    prevStartMs = startMs;
    prevRowNum = rowNum;
    if (maxEndMs === null || endMs > maxEndMs) {
      maxEndMs = endMs;
      maxEndRowNum = rowNum;
    }

    intervals.push({
      id: idRaw,
      start_utc: startRaw,
      end_utc: endRaw,
      start_s: startMs / 1000.0,
      end_s: endMs / 1000.0,
      duration_s: round3(durS) || 0,
    });
  }

  return {
    valid: errors.length === 0,
    kind,
    header,
    intervals,
    model_ids: kind === "spacedos_prediction" ? seenIds : [],
    row_count: dataLines.length,
    total_duration_s: round3(totalDurationS) || 0,
    errors,
    warnings,
  };
}

/**
 * Directly score a SPACEDOS interval submission CSV (`model_id,start_utc,end_utc`) against a
 * reference pass list CSV (`pass_id,start_utc,end_utc`, e.g. Martin's 209-pass file).
 *
 * Exact mathematical parity with `scripts/leo_saa_eval.py::score_spacedos_intervals_text`.
 */
export function scoreSpacedosIntervalsText(referenceCsvText, predictionCsvText, options = {}) {
  const refParsed = parseIntervalCsvText(referenceCsvText, { expectedKind: "auto" });
  if (!refParsed.valid) {
    const msgs = refParsed.errors.slice(0, 3).map((e) => e.message).join("; ");
    throw new Error(`Reference interval CSV failed validation: ${msgs}`);
  }
  const predParsed = parseIntervalCsvText(predictionCsvText, {
    expectedKind: "auto",
    expectedModelId: options.expectedModelId,
  });
  if (!predParsed.valid) {
    const msgs = predParsed.errors.slice(0, 3).map((e) => e.message).join("; ");
    throw new Error(`Prediction interval CSV failed validation: ${msgs}`);
  }

  const winStartUtc = options.windowStartUtc ? String(options.windowStartUtc).trim() : null;
  const winEndUtc = options.windowEndUtc ? String(options.windowEndUtc).trim() : null;
  const winStartS = winStartUtc ? parseSpacedosUtcIsoZ(winStartUtc) / 1000.0 : null;
  const winEndS = winEndUtc ? parseSpacedosUtcIsoZ(winEndUtc) / 1000.0 : null;
  if (winStartS !== null && winEndS !== null && winEndS <= winStartS) {
    throw new Error("windowEndUtc must be strictly after windowStartUtc.");
  }

  const inWindow = (iv) => {
    if (winStartS !== null && iv.end_s <= winStartS) return false;
    if (winEndS !== null && iv.start_s >= winEndS) return false;
    return true;
  };

  const refIvs = refParsed.intervals.filter(inWindow);
  const predIvs = predParsed.intervals.filter(inWindow);

  const pairs = [];
  const refOverlapCounts = new Array(refIvs.length).fill(0);
  const predOverlapCounts = new Array(predIvs.length).fill(0);

  for (let ri = 0; ri < refIvs.length; ri += 1) {
    for (let pi = 0; pi < predIvs.length; pi += 1) {
      const ov = Math.max(
        0,
        Math.min(refIvs[ri].end_s, predIvs[pi].end_s) - Math.max(refIvs[ri].start_s, predIvs[pi].start_s)
      );
      if (ov > 0) {
        pairs.push({ ov, ri, pi });
        refOverlapCounts[ri] += 1;
        predOverlapCounts[pi] += 1;
      }
    }
  }

  pairs.sort((a, b) => b.ov - a.ov || a.ri - b.ri || a.pi - b.pi);

  const matchedR = new Set();
  const matchedP = new Set();
  const matchedPairs = [];
  const entryLagsS = [];
  const exitLagsS = [];
  const ious = [];

  for (const { ov, ri, pi } of pairs) {
    if (matchedR.has(ri) || matchedP.has(pi)) continue;
    matchedR.add(ri);
    matchedP.add(pi);
    const r = refIvs[ri];
    const p = predIvs[pi];
    const union = Math.max(r.end_s, p.end_s) - Math.min(r.start_s, p.start_s);
    const iou = union > 0 ? ov / union : 1.0;
    const entryLagS = p.start_s - r.start_s;
    const exitLagS = p.end_s - r.end_s;
    entryLagsS.push(entryLagS);
    exitLagsS.push(exitLagS);
    ious.push(iou);
    matchedPairs.push({
      pass_id: r.id,
      model_id: p.id,
      ref_start_utc: r.start_utc,
      ref_end_utc: r.end_utc,
      pred_start_utc: p.start_utc,
      pred_end_utc: p.end_utc,
      overlap_s: round2(ov),
      iou: round4(iou),
      entry_lead_s: round2(-entryLagS),
      exit_lag_s: round2(exitLagS),
    });
  }

  matchedPairs.sort((a, b) => a.ref_start_utc.localeCompare(b.ref_start_utc));
  const missedPasses = refIvs
    .filter((_, ri) => !matchedR.has(ri))
    .map((r) => ({
      pass_id: r.id,
      start_utc: r.start_utc,
      end_utc: r.end_utc,
      duration_s: r.duration_s,
    }));
  const falseAlarms = predIvs
    .filter((_, pi) => !matchedP.has(pi))
    .map((p) => ({
      model_id: p.id,
      start_utc: p.start_utc,
      end_utc: p.end_utc,
      duration_s: p.duration_s,
    }));

  const tp = matchedR.size;
  const fp = falseAlarms.length;
  const fn = missedPasses.length;
  const { prec, rec, f1 } = computePrf(tp, fp, fn);

  const unitCounts = [];
  for (let ri = 0; ri < refIvs.length; ri += 1) {
    unitCounts.push(matchedR.has(ri) ? [1, 0, 0] : [0, 0, 1]);
  }
  for (let k = 0; k < falseAlarms.length; k += 1) {
    unitCounts.push([0, 1, 0]);
  }
  const nBoot = options.bootstrapResamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const seed = options.seed ?? DEFAULT_SEED;
  const bootIdx = buildPassBootstrapIndices(unitCounts.length, nBoot, seed);
  const { ci: ci95 } = passBootstrapCi(unitCounts, bootIdx);

  let spanDays = 1.0;
  let spanSource = "interval_calendar_span";
  if (options.observedDays !== undefined && options.observedDays !== null && Number(options.observedDays) > 0) {
    spanDays = Number(options.observedDays);
    spanSource = "explicit_observed_days";
  } else if (winStartS !== null && winEndS !== null) {
    spanDays = Math.max((winEndS - winStartS) / 86400.0, 1.0 / 1440.0);
    spanSource = "evaluation_window";
  } else {
    const allIvs = [...refIvs, ...predIvs];
    if (allIvs.length) {
      let minS = Infinity;
      let maxE = -Infinity;
      for (const iv of allIvs) {
        if (iv.start_s < minS) minS = iv.start_s;
        if (iv.end_s > maxE) maxE = iv.end_s;
      }
      spanDays = Math.max((maxE - minS) / 86400.0, 1.0 / 1440.0);
    }
  }

  const meanVal = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const meanEntryLagS = meanVal(entryLagsS);
  const meanExitLagS = meanVal(exitLagsS);
  const medianEntryLeadS = entryLagsS.length ? medianValue(entryLagsS.map((x) => -x)) : null;
  const medianExitLagS = exitLagsS.length ? medianValue(exitLagsS) : null;
  const meanIou = meanVal(ious);
  const medianIou = ious.length ? medianValue(ious) : null;

  return {
    schema_version: LEO_SCHEMA_VERSION,
    mode: "direct_interval_scoring",
    reference_schema: refParsed.header.join(","),
    prediction_schema: predParsed.header.join(","),
    model_ids: predParsed.model_ids.length
      ? predParsed.model_ids
      : predIvs.length
        ? [predIvs[0].id]
        : [],
    window: {
      start_utc: winStartUtc,
      end_utc: winEndUtc,
      observed_days: round4(spanDays),
      span_source: spanSource,
    },
    counts: {
      reference_passes: refIvs.length,
      predicted_intervals: predIvs.length,
      tp,
      fp,
      fn,
      split_reference_passes: refOverlapCounts.filter((c) => c >= 2).length,
      merged_prediction_intervals: predOverlapCounts.filter((c) => c >= 2).length,
    },
    metrics: {
      precision: round4(prec),
      recall: round4(rec),
      f1: round4(f1),
      ci_95: ci95,
      mean_iou: round4(meanIou),
      median_iou: round4(medianIou),
      entry_lead_lag_min: meanEntryLagS !== null ? round2(meanEntryLagS / 60.0) : null,
      exit_lag_min: meanExitLagS !== null ? round2(meanExitLagS / 60.0) : null,
      mean_entry_lead_s: meanEntryLagS !== null ? round2(-meanEntryLagS) : null,
      mean_exit_lag_s: meanExitLagS !== null ? round2(meanExitLagS) : null,
      median_entry_lead_s: round2(medianEntryLeadS),
      median_exit_lag_s: round2(medianExitLagS),
      false_alarms_raw: fp,
      false_alarms_per_day: round3(fp / spanDays),
    },
    lag_sign_conventions: LAG_SIGN_CONVENTIONS,
    ground_truth_scope: GROUND_TRUTH_SCOPE,
    matched_pairs: matchedPairs,
    missed_passes: missedPasses,
    false_alarms: falseAlarms,
  };
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generate a crisp, publication-ready vector SVG snapshot for the selected LEO orbital pass
 * and pass-level detector scoreboard.
 */
export function generateLeoSvgSnapshot(dataset, options = {}) {
  const defaultRule = dataset?.summary?.default_rule || DEFAULT_LEO_RULE;
  const ruleKey =
    options.rule === "hysteresis" || options.rule === "merge" ? options.rule : defaultRule;
  const ruleData = dataset.rules[ruleKey];
  const passId = options.passId || ruleData.passes[0]?.pass_id;
  const passSummary =
    ruleData.passes.find((p) => p.pass_id === passId) || ruleData.passes[0];
  const trace = dataset.pass_traces[passSummary.pass_id] || [];
  const visibleLayers = new Set(
    options.visibleLayers || ["nasa_flag", "model_a", "model_b", "hybrid", "human"]
  );

  const width = 1120;
  const height = 700;
  const plotX = 74;
  const plotY = 104;
  const plotW = 670;
  const plotH = 380;

  const tStart = trace.length ? trace[0].time_min : 0;
  const tEnd = trace.length ? trace[trace.length - 1].time_min : 20;
  const tSpan = Math.max(tEnd - tStart, 1);
  const maxFlux = Math.max(1.0, ...trace.map((pt) => pt.flux)) * 1.12;

  const mapX = (t) => plotX + ((t - tStart) / tSpan) * plotW;
  const mapY = (f) => plotY + plotH - (f / maxFlux) * plotH;

  const fluxPoints = trace
    .map((pt) => `${mapX(pt.time_min).toFixed(1)},${mapY(pt.flux).toFixed(1)}`)
    .join(" ");
  const fluxArea =
    trace.length > 1
      ? `${mapX(trace[0].time_min).toFixed(1)},${(plotY + plotH).toFixed(1)} ${fluxPoints} ${mapX(trace[trace.length - 1].time_min).toFixed(1)},${(plotY + plotH).toFixed(1)}`
      : "";

  const layerTracks = [
    { key: "human", label: "Human", color: DETECTOR_COLORS.human, y: plotY + plotH + 22 },
    { key: "hybrid", label: "Hybrid", color: DETECTOR_COLORS.hybrid, y: plotY + plotH + 44 },
    { key: "model_b", label: "Model B", color: DETECTOR_COLORS.model_b, y: plotY + plotH + 66 },
    { key: "model_a", label: "Model A", color: DETECTOR_COLORS.model_a, y: plotY + plotH + 88 },
    { key: "nasa_flag", label: "NASA Flag", color: DETECTOR_COLORS.nasa_flag, y: plotY + plotH + 110 },
  ];

  const shadedRects = [];
  const laneBars = [];
  for (const lane of layerTracks) {
    if (!visibleLayers.has(lane.key)) continue;
    const evs = passSummary.events[lane.key] || [];
    laneBars.push(
      `<text x="${plotX - 8}" y="${lane.y + 10}" fill="${lane.color}" font-size="10.5" font-weight="700" text-anchor="end">${lane.label}</text>`
    );
    laneBars.push(
      `<rect x="${plotX}" y="${lane.y}" width="${plotW}" height="12" rx="3" fill="#0f172a" />`
    );
    for (const ev of evs) {
      const x1 = mapX(ev.start);
      const x2 = Math.max(x1 + 3, mapX(ev.end));
      if (lane.key === "hybrid" || lane.key === "human") {
        shadedRects.push(
          `<rect x="${x1.toFixed(1)}" y="${plotY}" width="${(x2 - x1).toFixed(1)}" height="${plotH}" fill="${lane.color}" fill-opacity="${lane.key === "hybrid" ? "0.14" : "0.10"}" />`
        );
      }
      if (lane.key === "hybrid" && ev.confirm_start > ev.armed_start) {
        const xc = mapX(ev.confirm_start);
        laneBars.push(
          `<rect x="${x1.toFixed(1)}" y="${lane.y}" width="${Math.max(3, xc - x1).toFixed(1)}" height="12" rx="3" fill="#fbbf24" fill-opacity="0.9" />`
        );
        laneBars.push(
          `<rect x="${xc.toFixed(1)}" y="${lane.y}" width="${Math.max(3, x2 - xc).toFixed(1)}" height="12" rx="3" fill="${lane.color}" fill-opacity="0.92" />`
        );
      } else {
        laneBars.push(
          `<rect x="${x1.toFixed(1)}" y="${lane.y}" width="${(x2 - x1).toFixed(1)}" height="12" rx="3" fill="${lane.color}" fill-opacity="0.9" />`
        );
      }
    }
  }

  const badgeText = escapeXml(getLeoProvenanceBadgeText(dataset));
  const badgeStroke = dataset.isIllustrativeDemo ? "#f59e0b" : "#10b981";
  const badgeFill = dataset.isIllustrativeDemo
    ? "rgba(245, 158, 11, 0.14)"
    : "rgba(16, 185, 129, 0.14)";
  const badgeTextColor = dataset.isIllustrativeDemo ? "#fcd34d" : "#6ee7b7";

  const sbOrder = ["nasa_flag", "model_a", "model_b", "hybrid"];
  const sbCards = sbOrder
    .map((key, idx) => {
      const s = ruleData.scoreboard[key];
      const y = 132 + idx * 108;
      const col = DETECTOR_COLORS[key];
      const entryTxt =
        s.entry_lead_lag_min !== null
          ? `${s.entry_lead_lag_min >= 0 ? "+" : ""}${s.entry_lead_lag_min.toFixed(2)}m`
          : "N/A";
      const exitTxt =
        s.exit_lag_min !== null
          ? `${s.exit_lag_min >= 0 ? "+" : ""}${s.exit_lag_min.toFixed(2)}m`
          : "N/A";
      const medLeadTxt =
        s.median_entry_lead_s !== null && s.median_entry_lead_s !== undefined
          ? `${s.median_entry_lead_s >= 0 ? "+" : ""}${s.median_entry_lead_s.toFixed(0)}s`
          : "N/A";
      const medExitTxt =
        s.median_exit_lag_s !== null && s.median_exit_lag_s !== undefined
          ? `${s.median_exit_lag_s >= 0 ? "+" : ""}${s.median_exit_lag_s.toFixed(0)}s`
          : "N/A";
      const rawFa = s.false_alarms_raw ?? s.fp ?? 0;
      const df = s.delta_f1_vs_nasa;
      const deltaLine = df
        ? `ΔF1 vs NASA: ${df.delta >= 0 ? "+" : ""}${df.delta.toFixed(3)} [${df.ci_95[0] >= 0 ? "+" : ""}${df.ci_95[0].toFixed(2)}, ${df.ci_95[1] >= 0 ? "+" : ""}${df.ci_95[1].toFixed(2)}]${df.significant ? " ★Sig" : ""}`
        : `95% Pass Bootstrap CI: [${s.ci_95.f1[0].toFixed(2)}, ${s.ci_95.f1[1].toFixed(2)}]`;
      return `<g>
      <rect x="766" y="${y}" width="318" height="96" rx="9" fill="#0f172a" stroke="${key === "hybrid" ? col : "#1e293b"}" stroke-width="${key === "hybrid" ? "1.6" : "1"}" />
      <circle cx="784" cy="${y + 20}" r="5" fill="${col}" />
      <text x="796" y="${y + 24}" fill="#f8fafc" font-size="12.5" font-weight="700">${escapeXml(s.label)}</text>
      <text x="1070" y="${y + 24}" fill="${col}" font-size="13" font-weight="800" text-anchor="end">F1 ${s.f1.toFixed(3)}</text>
      <text x="780" y="${y + 45}" fill="${df?.significant ? "#34d399" : "#94a3b8"}" font-size="10.5" font-weight="${df?.significant ? "700" : "500"}">${escapeXml(deltaLine)}</text>
      <text x="780" y="${y + 64}" fill="#cbd5e1" font-size="10.4">Mean E/X: ${entryTxt}/${exitTxt} | Med Lead/Exit: ${medLeadTxt}/${medExitTxt}</text>
      <text x="780" y="${y + 82}" fill="#cbd5e1" font-size="10.4">FA: ${rawFa} (${s.false_alarms_per_day.toFixed(2)}/d) | SAA Dose: ${s.saa_dose_fraction_pct.toFixed(1)}%</text>
    </g>`;
    })
    .join("\n    ");

  const scoreModeLabel =
    (ruleData.parameters?.score_mode || dataset.summary?.score_mode) === "signed"
      ? "Signed SVM"
      : "[0,1] Prob";
  const presetTag =
    ruleKey === "hysteresis"
      ? "EXPLORATORY (TUNED ON W1/W2)"
      : "UNTUNED BASELINE";
  const thrSummary =
    ruleKey === "hysteresis"
      ? `${scoreModeLabel} Exploratory (enter ${Number(ruleData.parameters?.enter_threshold ?? 0.65).toFixed(2)}, exit ${Number(ruleData.parameters?.exit_threshold ?? 0.35).toFixed(2)})`
      : `${scoreModeLabel} Baseline (thr ${Number(ruleData.parameters?.threshold ?? 0.5).toFixed(2)}, gap ${Number(ruleData.parameters?.merge_gap_min ?? 2.0).toFixed(1)}m)`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="LEO Dosimetry SAA/GCR Pass ${escapeXml(passSummary.pass_id)}">
  <title>LEO Dosimetry - ${escapeXml(passSummary.pass_id)} (${ruleKey})</title>
  <rect width="${width}" height="${height}" fill="#080d17" rx="14" />
  <rect x="18" y="18" width="${width - 36}" height="${height - 36}" fill="#0d1424" stroke="#1e293b" stroke-width="1.2" rx="12" />

  <text x="38" y="52" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="750">LEO Dosimetry - SAA/GCR Pass-Audit (${escapeXml(passSummary.pass_id)} | ${presetTag})</text>
  <text x="38" y="73" fill="#94a3b8" font-family="system-ui, -apple-system, sans-serif" font-size="11.5">${escapeXml(dataset.provenance.dataset_label)} · ${escapeXml(thrSummary)}</text>

  <rect x="646" y="32" width="438" height="28" rx="14" fill="${badgeFill}" stroke="${badgeStroke}" stroke-width="1" />
  <text x="865" y="50" fill="${badgeTextColor}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="650" text-anchor="middle">${badgeText}</text>

  <!-- Plot Panel -->
  <rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" rx="8" fill="#060a12" stroke="#1e293b" />
  ${shadedRects.join("\n  ")}
  ${fluxArea ? `<polygon points="${fluxArea}" fill="#38bdf8" fill-opacity="0.14" />` : ""}
  ${fluxPoints ? `<polyline points="${fluxPoints}" fill="none" stroke="#f8fafc" stroke-width="2.2" stroke-linejoin="round" />` : ""}

  <text x="${plotX + 8}" y="${plotY + 18}" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="11">Peak Flux: ${Number(passSummary.peak_flux || 0).toFixed(1)} · Window: ${tStart.toFixed(1)}-${tEnd.toFixed(1)} min</text>

  <!-- Detector Span Lanes -->
  <g font-family="system-ui, -apple-system, sans-serif">
    ${laneBars.join("\n    ")}
  </g>

  <!-- Pass-Level Scoreboard -->
  <g font-family="system-ui, -apple-system, sans-serif">
    <text x="766" y="120" fill="#7dd3fc" font-size="10.8" font-weight="750" letter-spacing="0.4">PASS-LEVEL SCOREBOARD (${dataset.summary.total_passes} PASSES · ${ruleKey.toUpperCase()})</text>
    ${sbCards}
  </g>

  <text x="38" y="652" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="11">Method: ${escapeXml(dataset.provenance.method)}</text>
  <text x="38" y="670" fill="#64748b" font-family="system-ui, sans-serif" font-size="10.5">Provenance: ${escapeXml(dataset.provenance.note)}</text>
</svg>`;
}
