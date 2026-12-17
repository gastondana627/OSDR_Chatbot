#!/usr/bin/env python3
"""
LEO Dosimetry - SAA/GCR Separation & Pass-Audit Frozen Evaluation Harness (`scripts/leo_saa_eval.py`)
Version 1.3.0 - Author: Gaston Dana (@GasMan), Volunteer Open-Science Contributor to NASA OSDR AWG.

Deterministic CLI and library for NASA OSDR AWG Thread #3665 ("LEO Dosimetry - SAA/GCR
Separation Using ML"). Evaluates radiation pass detectors at the ORBITAL PASS level
(eliminating sample-level autocorrelation bias in confidence intervals):

  1. Boundary Segmentation Rules (with native [0, 1] Probability & Raw Signed SVM Auto-Detection):
     - `merge` (DEFAULT baseline, untuned): single threshold + gap-merging (`merge_gap_min=2.0`)
       - raw signed One-Class SVM mode (`-decision_function`, positive=SAA): `threshold=0.00` (untuned baseline)
       - `[0, 1]` probability mode: `threshold=0.50`
     - `hysteresis` (Exploratory preset, tuned on W1/W2): Schmitt-trigger enter/exit thresholds
       - raw signed One-Class SVM mode: `enter=+0.20`, `exit=-0.10`
       - `[0, 1]` probability mode: `enter=0.65`, `exit=0.35`
  2. Ground-Truth Scope Alignment (Martin Dec 8 Ruling, #255-#259):
     - Official reference annotations cover 15 Oct - 7 Nov 2020 only (train 15 Oct - 3 Nov,
       held-out test 4 - 7 Nov). Late Nov / early Dec Window 2 marks and PASS_26 are retired
       as non-ground-truth working notes.
  3. Hybrid "Arm-and-Confirm" State Machine & Verified NASA Box Diagnostics:
     - Uses explicit NASA ephemeris flag (or verified NASA box `L < 3.0`, `B < 23,000 nT` / `23.0 uT`
       fallback when `nasa_flag` is absent; auto-detects `nT` vs `uT`) as early `ARMED` pre-alert
     - Confirms `ACTIVE_SAA` when Model B fires (suppressing position-only false alarms)
     - Triggers a clean `EXIT` + post-exit cooldown when Model B drops (cutting NASA's exit tail)
     - Reports 1% tolerant box (`B < 23,230 nT` / `23.23 uT`, `L < 3.0`), `SAA_auto` (`flux > 0.268`),
       and flags `OFF_BOX_HIGH_FLUX` passes.
  4. Pass-Level Scoring + Lag Parity (#248) + Raw FA Count (#249) + Pass-Level Bootstrap 95% CIs:
     - Precision, Recall, F1 (+ 95% bootstrap CI & Paired Delta F1 vs NASA)
     - Mean Entry Lead/Lag (min; detector - human: negative = earlier, positive = late)
     - Mean Exit Lag (min; detector - human: positive = late exit)
     - Median Entry Lead (s; human - detector: positive = earlier; reconciles with #244/#247)
     - Median Exit Lag (s; detector - human: positive = late exit)
     - Raw False Alarm (FA) counts alongside False Alarms / Observed Day (excludes outages > 6h)
     - SAA Dose Fraction (%)
  5. SPACEDOS Collaborative Model Comparison CSV Exporter, Validator & Direct Interval Scorer (Post #264 / #271):
     - Auto-detects `martin_saa` alongside `human_label` on reference timeseries CSVs (deferring automatic 92-min
       orbit splits until quiet background so multi-week continuous streams never chop active SAA passes).
     - Exports and validates UTF-8 interval CSVs with exact header `model_id,start_utc,end_utc`,
       ISO 8601 UTC timestamps ending in `Z`, strictly sorted by `start_utc`, positive duration,
       and non-overlapping `[start, end)` intervals.
     - Directly scores any submission interval CSV (`model_id,start_utc,end_utc`) against a reference pass list
       (`pass_id,start_utc,end_utc`, e.g. Martin's 209-pass file) for event-level F1 (with 95% bootstrap CI),
       Precision, Recall, IoU, mean/median entry lead & exit lag, raw FA count + FA/day, and split/merge diagnostics.

Outputs a deterministic, public-safe JSON payload directly loadable into `/leo-dosimetry`.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

SCHEMA_VERSION = "1.3.0"
DEFAULT_RULE = "merge"  # Untuned 0.00 signed / 0.50 probability boundary baseline (Martin Dec 8 ruling)
HARD_GAP_MIN = 5.0
OUTAGE_GAP_MIN = 360.0  # 6h gap excluded from active observed_days for FA/day
DEFAULT_HYSTERESIS_ENTER = 0.65
DEFAULT_HYSTERESIS_EXIT = 0.35
DEFAULT_MERGE_THRESHOLD = 0.50
DEFAULT_SIGNED_HYSTERESIS_ENTER = 0.20
DEFAULT_SIGNED_HYSTERESIS_EXIT = -0.10
DEFAULT_SIGNED_MERGE_THRESHOLD = 0.0
DEFAULT_MERGE_GAP_MIN = 2.0
DEFAULT_MIN_DURATION_MIN = 1.0
DEFAULT_BOOTSTRAP_RESAMPLES = 1000
DEFAULT_SEED = 42

# Verified NASA ephemeris SAA box thresholds (OSDR AWG Thread #3665 / coordsFluxLabels.csv)
NASA_STRICT_B_UT = 23.0       # 23,000 nT
NASA_TOLERANT_B_UT = 23.23    # 23,230 nT (1% tolerance)
NASA_L_SHELL_MAX = 3.0
SAA_AUTO_FLUX_THRESHOLD = 0.268
B_FIELD_NT_DETECT_THRESHOLD = 200.0  # LEO B is ~18-65 uT; >200 indicates nT units

SPACEDOS_CSV_HEADER = ("model_id", "start_utc", "end_utc")
REFERENCE_MARKS_CSV_HEADER = ("pass_id", "start_utc", "end_utc")
DEFAULT_DEMO_ORIGIN_UTC = "2020-11-04T00:00:00Z"
_ISO_UTC_Z_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$")

LAG_SIGN_CONVENTIONS: Dict[str, str] = {
    "entry_lead_lag_min": "mean(detector_start - human_start) in minutes (positive = late, negative = earlier)",
    "exit_lag_min": "mean(detector_end - human_end) in minutes (positive = late exit, negative = early exit)",
    "median_entry_lead_s": "median(human_start - detector_start) in seconds (positive = earlier; reconciles with #244/#247)",
    "median_exit_lag_s": "median(detector_end - human_end) in seconds (positive = late exit)",
}

GROUND_TRUTH_SCOPE: Dict[str, str] = {
    "ruling_ref": "Martin Dec 8, 2026 (#255-#259)",
    "official_reference_window": "15 Oct - 7 Nov 2020",
    "train_window": "15 Oct - 3 Nov 2020",
    "held_out_test_window": "4 - 7 Nov 2020",
    "retired_non_ground_truth": (
        "Late Nov / early Dec Window 2 marks and PASS_26 are retired as non-ground-truth working notes."
    ),
    "default_threshold_policy": (
        "Default evaluation uses the untuned 0.00 boundary baseline (Merge); "
        "Hysteresis (+0.20 / -0.10) is retained as an exploratory preset (tuned on W1/W2)."
    ),
}


def _round2(val: Optional[float]) -> Optional[float]:
    if val is None or not math.isfinite(val):
        return None
    r = round(float(val), 2)
    return 0.0 if r == 0.0 else r


def _round4(val: Optional[float]) -> Optional[float]:
    if val is None or not math.isfinite(val):
        return None
    r = round(float(val), 4)
    return 0.0 if r == 0.0 else r


def _round3(val: Optional[float]) -> Optional[float]:
    if val is None or not math.isfinite(val):
        return None
    r = round(float(val), 3)
    return 0.0 if r == 0.0 else r


def _round6(val: float) -> float:
    if not math.isfinite(val):
        return 0.0
    r = round(float(val), 6)
    return 0.0 if r == 0.0 else r


def _detect_delimiter(path: Path, text: str) -> str:
    if path.suffix.lower() in {".tsv", ".txt"}:
        return "\t"
    first = text.splitlines()[0] if text else ""
    return "\t" if first.count("\t") > first.count(",") else ","


def _parse_iso_timestamp_epoch(ts: str) -> float:
    cleaned = ts.strip().replace("Z", "+00:00")
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _parse_iso_timestamp_minutes(ts: str, origin_epoch: Optional[float]) -> Tuple[float, float, float]:
    epoch = _parse_iso_timestamp_epoch(ts)
    if origin_epoch is None:
        return 0.0, epoch, epoch
    return (epoch - origin_epoch) / 60.0, origin_epoch, epoch


def format_utc_iso_z(epoch_s: float) -> str:
    """Format POSIX UTC seconds as strict ISO 8601 UTC ending in 'Z'."""
    dt = datetime.fromtimestamp(float(epoch_s), tz=timezone.utc)
    # Round to nearest millisecond to eliminate binary float drift (e.g. .999999 -> next second)
    ms_total = int(round(dt.timestamp() * 1000.0))
    dt_clean = datetime.fromtimestamp(ms_total / 1000.0, tz=timezone.utc)
    if dt_clean.microsecond == 0:
        return dt_clean.strftime("%Y-%m-%dT%H:%M:%SZ")
    frac = f"{dt_clean.microsecond:06d}".rstrip("0")
    return dt_clean.strftime("%Y-%m-%dT%H:%M:%S") + f".{frac}Z"


def parse_spacedos_utc_iso_z(raw: str) -> datetime:
    """Strictly parse an ISO 8601 UTC timestamp ending in 'Z' (Dec 10 Participant Brief)."""
    s = str(raw or "").strip()
    if not _ISO_UTC_Z_RE.match(s):
        raise ValueError(
            f"Timestamp '{s}' must be ISO 8601 UTC ending in 'Z' (e.g., 2020-11-04T05:12:00Z)."
        )
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    return dt.astimezone(timezone.utc)


def _to_float_or_none(raw: Optional[str]) -> Optional[float]:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def load_leo_table(path: Path) -> List[Dict[str, Any]]:
    """Load any LEO radiation pass CSV/TSV into sorted, normalized sample rows."""
    text = path.read_text(encoding="utf-8-sig")
    if not text.strip():
        raise ValueError(f"Input table is empty: {path}")
    delimiter = _detect_delimiter(path, text)
    reader = csv.DictReader(text.splitlines(), delimiter=delimiter)
    if not reader.fieldnames:
        raise ValueError(f"Could not read headers from {path}")

    header_map = {h.strip().lower(): h.strip() for h in reader.fieldnames if h is not None}

    def pick(*names: str) -> Optional[str]:
        for name in names:
            if name in header_map:
                return header_map[name]
        return None

    time_col = pick("time_min", "elapsed_min", "t_min", "minutes")
    ts_col = pick("timestamp_utc", "timestamp", "time_utc", "utc")
    flux_col = pick("flux", "dose_rate", "count_rate", "proton_flux", "rate")
    b_col = pick("b_field", "b_ut", "b_nt", "b_mag", "b")
    l_col = pick("l_shell", "l_mcilwain", "l")
    nasa_col = pick("nasa_flag", "nasa_saa", "ephemeris_flag", "saa_flag")
    ma_col = pick("model_a", "model_a_score", "sensor_model", "ocsvm_a", "svm_a")
    mb_col = pick("model_b", "model_b_score", "sensor_bl_model", "ocsvm_b", "svm_b")
    human_col = pick(
        "human_label",
        "martin_saa",
        "human_saa",
        "martins_marks",
        "martin_label",
        "ground_truth",
        "label",
        "saa",
    )
    pass_col = pick("pass_id", "orbit_id", "pass", "orbit")

    if time_col is None and ts_col is None:
        raise ValueError("Input table must contain 'time_min' or 'timestamp_utc'.")
    if flux_col is None:
        raise ValueError("Input table must contain a numeric 'flux' column.")

    raw_rows: List[Dict[str, Any]] = []
    origin_epoch: Optional[float] = None

    for raw in reader:
        cleaned = {
            (k.strip() if k is not None else ""): (v.strip() if v is not None else "")
            for k, v in raw.items()
        }
        if not any(cleaned.values()):
            continue

        t_val: Optional[float] = None
        epoch_val: Optional[float] = None
        if time_col is not None:
            t_val = _to_float_or_none(cleaned.get(time_col))
        if ts_col is not None and cleaned.get(ts_col):
            try:
                parsed_min, origin_epoch, epoch_val = _parse_iso_timestamp_minutes(
                    cleaned[ts_col], origin_epoch
                )
                if t_val is None:
                    t_val = parsed_min
            except ValueError:
                if t_val is None:
                    raise

        flux_val = _to_float_or_none(cleaned.get(flux_col))
        if t_val is None or flux_val is None:
            continue

        b_val = _to_float_or_none(cleaned.get(b_col)) if b_col else None
        l_val = _to_float_or_none(cleaned.get(l_col)) if l_col else None
        nasa_val = _to_float_or_none(cleaned.get(nasa_col)) if nasa_col else None
        ma_val = _to_float_or_none(cleaned.get(ma_col)) if ma_col else None
        mb_val = _to_float_or_none(cleaned.get(mb_col)) if mb_col else None
        human_val = _to_float_or_none(cleaned.get(human_col)) if human_col else None
        pid = cleaned.get(pass_col, "") if pass_col else ""

        row_obj: Dict[str, Any] = {
            "time_min": float(t_val),
            "flux": float(flux_val),
            "b_field": b_val,
            "l_shell": l_val,
            "nasa_flag": nasa_val,
            "model_a": ma_val,
            "model_b": mb_val,
            "human_label": human_val,
            "pass_id": pid,
        }
        if epoch_val is not None:
            row_obj["epoch_s"] = float(epoch_val)
        raw_rows.append(row_obj)

    if len(raw_rows) < 6:
        raise ValueError(f"Expected at least 6 valid radiation telemetry rows; found {len(raw_rows)}.")

    raw_rows.sort(key=lambda r: r["time_min"])

    # Derive fallback scores cleanly if optional detector columns were omitted
    flux_vals = np.array([r["flux"] for r in raw_rows], dtype=np.float64)
    p25 = float(np.percentile(flux_vals, 25))
    p95 = float(np.percentile(flux_vals, 95))
    span = max(p95 - p25, 1e-6)

    # Detect nT vs uT before computing optional B/L fallbacks (keep raw b_field so evaluate_leo_rows records source units)
    finite_b = [float(r["b_field"]) for r in raw_rows if r["b_field"] is not None]
    b_scale = 1000.0 if (finite_b and max(finite_b) > B_FIELD_NT_DETECT_THRESHOLD) else 1.0

    # Assign pass_id cleanly if omitted (group contiguous segments separated by > HARD_GAP_MIN or 92-min orbit windows,
    # deferring 92-min orbit boundaries until quiet background so active SAA passes are never split in half).
    has_explicit_pass = any(bool(r["pass_id"]) for r in raw_rows)
    auto_pass_idx = 1
    pending_orbit_split = False
    t0 = raw_rows[0]["time_min"]

    for idx, row in enumerate(raw_rows):
        b_ut = (float(row["b_field"]) / b_scale) if row["b_field"] is not None else None
        in_strict_box = (
            b_ut is not None
            and row["l_shell"] is not None
            and b_ut < NASA_STRICT_B_UT
            and float(row["l_shell"]) < NASA_L_SHELL_MAX
        )
        in_tolerant_box = (
            b_ut is not None
            and row["l_shell"] is not None
            and b_ut < NASA_TOLERANT_B_UT
            and float(row["l_shell"]) < NASA_L_SHELL_MAX
        )

        norm_flux = max(0.0, min(1.0, (row["flux"] - p25) / span))
        if row["nasa_flag"] is None:
            row["nasa_flag"] = 1.0 if in_strict_box else 0.0
        if row["model_a"] is None:
            row["model_a"] = _round4(norm_flux)
        if row["model_b"] is None:
            bl_boost = (
                0.15
                if in_tolerant_box
                else -0.10
                if (b_ut is not None and b_ut > 33.0)
                else 0.0
            )
            row["model_b"] = _round4(max(0.0, min(1.0, norm_flux + bl_boost)))
        if row["human_label"] is None:
            row["human_label"] = 0.0

        if not has_explicit_pass:
            if idx > 0:
                prev_row = raw_rows[idx - 1]
                dt = row["time_min"] - prev_row["time_min"]
                if dt > HARD_GAP_MIN:
                    auto_pass_idx += 1
                    pending_orbit_split = False
                else:
                    if int((row["time_min"] - t0) // 92.0) != int((prev_row["time_min"] - t0) // 92.0):
                        pending_orbit_split = True
                    if pending_orbit_split:
                        cur_active = (row["human_label"] >= 0.5) or (row["nasa_flag"] >= 0.5)
                        prev_active = (prev_row["human_label"] >= 0.5) or (prev_row["nasa_flag"] >= 0.5)
                        if not cur_active and not prev_active:
                            auto_pass_idx += 1
                            pending_orbit_split = False
            row["pass_id"] = f"PASS_{auto_pass_idx:02d}"
        elif not row["pass_id"]:
            row["pass_id"] = raw_rows[idx - 1]["pass_id"] if idx > 0 else "PASS_01"

    return raw_rows


def _normalize_b_field_rows(
    rows: Sequence[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], Optional[str], bool]:
    """Detect nT vs uT B-field units and normalize all rows internally to microtesla (uT)."""
    finite_b = [
        float(r["b_field"])
        for r in rows
        if r.get("b_field") is not None and math.isfinite(float(r["b_field"]))
    ]
    if not finite_b:
        return [dict(r) for r in rows], None, False

    is_nt = max(finite_b) > B_FIELD_NT_DETECT_THRESHOLD
    unit = "nT" if is_nt else "uT"
    normalized: List[Dict[str, Any]] = []
    for r in rows:
        copied = dict(r)
        if is_nt and copied.get("b_field") is not None:
            copied["b_field"] = float(copied["b_field"]) / 1000.0
        normalized.append(copied)
    return normalized, unit, is_nt


def resolve_scoring_config(
    rows: Sequence[Dict[str, Any]],
    *,
    score_mode: str = "auto",
    hysteresis_enter: Optional[float] = None,
    hysteresis_exit: Optional[float] = None,
    merge_threshold: Optional[float] = None,
    merge_gap_min: float = DEFAULT_MERGE_GAP_MIN,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> Dict[str, Any]:
    """Auto-detect [0, 1] probability vs raw signed SVM scores and resolve active thresholds."""
    score_vals: List[float] = []
    for r in rows:
        for col in ("model_a", "model_b"):
            val = r.get(col)
            if val is not None:
                fv = float(val)
                if math.isfinite(fv):
                    score_vals.append(fv)

    min_score = min(score_vals) if score_vals else 0.0
    max_score = max(score_vals) if score_vals else 1.0
    detected_mode = (
        "signed"
        if (min_score < -1e-6 or max_score > 1.0 + 1e-6)
        else "probability"
    )
    normalized_req = str(score_mode or "auto").strip().lower()
    if normalized_req in ("signed", "probability"):
        resolved_mode = normalized_req
    else:
        resolved_mode = detected_mode

    if resolved_mode == "signed":
        enter = DEFAULT_SIGNED_HYSTERESIS_ENTER if hysteresis_enter is None else float(hysteresis_enter)
        exit_t = DEFAULT_SIGNED_HYSTERESIS_EXIT if hysteresis_exit is None else float(hysteresis_exit)
        merge_t = DEFAULT_SIGNED_MERGE_THRESHOLD if merge_threshold is None else float(merge_threshold)
    else:
        enter = DEFAULT_HYSTERESIS_ENTER if hysteresis_enter is None else float(hysteresis_enter)
        exit_t = DEFAULT_HYSTERESIS_EXIT if hysteresis_exit is None else float(hysteresis_exit)
        merge_t = DEFAULT_MERGE_THRESHOLD if merge_threshold is None else float(merge_threshold)

    if exit_t > enter:
        exit_t = enter

    return {
        "score_mode": resolved_mode,
        "detected_score_mode": detected_mode,
        "score_min": _round4(min_score),
        "score_max": _round4(max_score),
        "enter_threshold": _round4(enter),
        "exit_threshold": _round4(exit_t),
        "merge_threshold": _round4(merge_t),
        "merge_gap_min": _round4(float(merge_gap_min)),
        "min_duration_min": _round4(float(min_duration_min)),
    }


def _compute_observed_duration_min(rows: Sequence[Dict[str, Any]]) -> Tuple[float, float, int]:
    """Compute calendar span and active observed span excluding multi-hour outages (> 360 min)."""
    if not rows:
        return 1.0, 1.0, 0
    times = sorted(float(r["time_min"]) for r in rows)
    calendar_min = max(times[-1] - times[0], 1.0)
    observed_min = 0.0
    outage_gaps = 0
    for i in range(1, len(times)):
        dt = times[i] - times[i - 1]
        if dt <= 0.0:
            continue
        if dt > OUTAGE_GAP_MIN:
            outage_gaps += 1
        else:
            observed_min += dt
    return calendar_min, max(observed_min, 1.0), outage_gaps


def _compute_nasa_box_diagnostics(rows: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute verified NASA ephemeris box agreement (L < 3, B < 23,000 nT / 23,230 nT 1% tol)."""
    samples_with_bl = 0
    strict_box_samples = 0
    tolerant_box_samples = 0
    saa_auto_samples = 0
    strict_agreements = 0
    off_box_human_samples = 0

    for r in rows:
        b = r.get("b_field")
        l_val = r.get("l_shell")
        if b is None or l_val is None:
            continue
        fb = float(b)
        fl = float(l_val)
        if not (math.isfinite(fb) and math.isfinite(fl)):
            continue
        samples_with_bl += 1
        in_strict = fb < NASA_STRICT_B_UT and fl < NASA_L_SHELL_MAX
        in_tol = fb < NASA_TOLERANT_B_UT and fl < NASA_L_SHELL_MAX
        if in_strict:
            strict_box_samples += 1
        if in_tol:
            tolerant_box_samples += 1
            if float(r.get("flux", 0.0)) > SAA_AUTO_FLUX_THRESHOLD:
                saa_auto_samples += 1
        nasa_on = r.get("nasa_flag") is not None and float(r["nasa_flag"]) >= 0.5
        if nasa_on == in_strict:
            strict_agreements += 1
        human_on = r.get("human_label") is not None and float(r["human_label"]) >= 0.5
        if human_on and not in_tol:
            off_box_human_samples += 1

    agreement_pct = (
        _round3(100.0 * strict_agreements / samples_with_bl)
        if samples_with_bl > 0
        else None
    )
    return {
        "strict_b_ut": NASA_STRICT_B_UT,
        "tolerant_b_ut": NASA_TOLERANT_B_UT,
        "l_shell_max": NASA_L_SHELL_MAX,
        "saa_auto_flux_threshold": SAA_AUTO_FLUX_THRESHOLD,
        "samples_with_bl": samples_with_bl,
        "strict_box_samples": strict_box_samples,
        "tolerant_box_samples": tolerant_box_samples,
        "saa_auto_samples": saa_auto_samples,
        "nasa_flag_strict_agreement_pct": agreement_pct,
        "off_box_human_samples": off_box_human_samples,
    }


def segment_events_hysteresis(
    times: Sequence[float],
    scores: Sequence[float],
    enter_threshold: float = DEFAULT_HYSTERESIS_ENTER,
    exit_threshold: float = DEFAULT_HYSTERESIS_EXIT,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> List[Dict[str, float]]:
    """Two-threshold Schmitt-trigger segmentation within a single pass."""
    n = len(times)
    if n == 0:
        return []
    events: List[Dict[str, float]] = []
    active = False
    start_idx = 0

    for i in range(n):
        if active and i > 0 and (times[i] - times[i - 1]) > HARD_GAP_MIN:
            end_t = times[i - 1]
            start_t = times[start_idx]
            if (end_t - start_t) >= min_duration_min - 1e-9:
                events.append({"start": _round6(start_t), "end": _round6(end_t)})
            active = False

        s = float(scores[i])
        if not active:
            if s >= enter_threshold:
                active = True
                start_idx = i
        else:
            if s < exit_threshold:
                end_t = times[i - 1]
                start_t = times[start_idx]
                if (end_t - start_t) >= min_duration_min - 1e-9:
                    events.append({"start": _round6(start_t), "end": _round6(end_t)})
                active = False

    if active:
        end_t = times[n - 1]
        start_t = times[start_idx]
        if (end_t - start_t) >= min_duration_min - 1e-9:
            events.append({"start": _round6(start_t), "end": _round6(end_t)})

    return events


def segment_events_merge(
    times: Sequence[float],
    scores: Sequence[float],
    threshold: float = DEFAULT_MERGE_THRESHOLD,
    merge_gap_min: float = DEFAULT_MERGE_GAP_MIN,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> List[Dict[str, float]]:
    """Single-threshold segmentation with temporal gap merging within a single pass."""
    n = len(times)
    if n == 0:
        return []

    raw_intervals: List[List[float]] = []
    active = False
    start_idx = 0

    for i in range(n):
        if active and i > 0 and (times[i] - times[i - 1]) > HARD_GAP_MIN:
            raw_intervals.append([float(times[start_idx]), float(times[i - 1])])
            active = False

        on = float(scores[i]) >= threshold
        if not active and on:
            active = True
            start_idx = i
        elif active and not on:
            raw_intervals.append([float(times[start_idx]), float(times[i - 1])])
            active = False

    if active:
        raw_intervals.append([float(times[start_idx]), float(times[n - 1])])

    if not raw_intervals:
        return []

    merged: List[List[float]] = [raw_intervals[0]]
    for start_t, end_t in raw_intervals[1:]:
        if (start_t - merged[-1][1]) <= merge_gap_min + 1e-9:
            merged[-1][1] = end_t
        else:
            merged.append([start_t, end_t])

    events: List[Dict[str, float]] = []
    for start_t, end_t in merged:
        if (end_t - start_t) >= min_duration_min - 1e-9:
            events.append({"start": _round6(start_t), "end": _round6(end_t)})
    return events


def segment_signal(
    times: Sequence[float],
    scores: Sequence[float],
    rule: str,
    *,
    is_binary: bool = False,
    enter_threshold: float = DEFAULT_HYSTERESIS_ENTER,
    exit_threshold: float = DEFAULT_HYSTERESIS_EXIT,
    merge_threshold: float = DEFAULT_MERGE_THRESHOLD,
    merge_gap_min: float = DEFAULT_MERGE_GAP_MIN,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> List[Dict[str, float]]:
    if is_binary:
        if rule == "merge":
            return segment_events_merge(
                times,
                scores,
                threshold=0.5,
                merge_gap_min=merge_gap_min,
                min_duration_min=min_duration_min,
            )
        return segment_events_hysteresis(
            times,
            scores,
            enter_threshold=0.5,
            exit_threshold=0.5,
            min_duration_min=min_duration_min,
        )

    if rule == "merge":
        return segment_events_merge(
            times,
            scores,
            threshold=merge_threshold,
            merge_gap_min=merge_gap_min,
            min_duration_min=min_duration_min,
        )
    return segment_events_hysteresis(
        times,
        scores,
        enter_threshold=enter_threshold,
        exit_threshold=exit_threshold,
        min_duration_min=min_duration_min,
    )


def _events_to_mask(times: Sequence[float], events: Sequence[Dict[str, float]]) -> List[bool]:
    mask = [False] * len(times)
    for i, t in enumerate(times):
        for ev in events:
            if ev["start"] - 1e-5 <= t <= ev["end"] + 1e-5:
                mask[i] = True
                break
    return mask


def run_hybrid_arm_and_confirm(
    times: Sequence[float],
    nasa_flags: Sequence[Optional[float]],
    b_fields: Sequence[Optional[float]],
    l_shells: Sequence[Optional[float]],
    model_b_events: Sequence[Dict[str, float]],
) -> Dict[str, Any]:
    """
    Two-stage Hybrid Arm-and-Confirm state machine within a single pass:
      IDLE -> ARMED (on explicit NASA flag, or verified NASA box L < 3 & B < 23,000 nT when nasa_flag is absent)
      ARMED -> ACTIVE_SAA (confirmed when Model B fires)
      ARMED -> IDLE (silently disarmed if Model B never fires -> 0 false alarms!)
      ACTIVE_SAA -> POST_EXIT_COOLDOWN (clean exit immediately when Model B drops)
      POST_EXIT_COOLDOWN -> IDLE (once lingering NASA position tail drops)
    """
    n = len(times)
    mb_mask = _events_to_mask(times, model_b_events)

    state = "IDLE"
    armed_start: Optional[float] = None
    confirm_start: Optional[float] = None

    confirmed_events: List[Dict[str, Any]] = []
    disarmed_arms: List[Dict[str, float]] = []
    states_trace: List[str] = []

    for i in range(n):
        t = float(times[i])
        nf = nasa_flags[i]
        if nf is not None:
            pos_arm = bool(float(nf) >= 0.5)
        elif b_fields[i] is not None and l_shells[i] is not None:
            raw_b = float(b_fields[i])
            b_ut = raw_b / 1000.0 if raw_b > B_FIELD_NT_DETECT_THRESHOLD else raw_b
            pos_arm = bool(b_ut < NASA_STRICT_B_UT and float(l_shells[i]) < NASA_L_SHELL_MAX)
        else:
            pos_arm = False
        mb_on = mb_mask[i]

        if state == "IDLE":
            if mb_on:
                state = "ACTIVE_SAA"
                armed_start = t
                confirm_start = t
            elif pos_arm:
                state = "ARMED"
                armed_start = t
        elif state == "ARMED":
            if mb_on:
                state = "ACTIVE_SAA"
                confirm_start = t
            elif not pos_arm:
                if armed_start is not None:
                    disarmed_arms.append({"start": _round6(armed_start), "end": _round6(times[max(0, i - 1)])})
                state = "IDLE"
                armed_start = None
        elif state == "ACTIVE_SAA":
            if not mb_on:
                end_t = float(times[max(0, i - 1)])
                assert armed_start is not None and confirm_start is not None
                confirmed_events.append(
                    {
                        "start": _round6(armed_start),
                        "armed_start": _round6(armed_start),
                        "confirm_start": _round6(confirm_start),
                        "end": _round6(end_t),
                        "pre_alert_lead_min": _round4(confirm_start - armed_start),
                    }
                )
                armed_start = None
                confirm_start = None
                state = "COOLDOWN" if pos_arm else "IDLE"
        elif state == "COOLDOWN":
            if mb_on:
                state = "ACTIVE_SAA"
                armed_start = t
                confirm_start = t
            elif not pos_arm:
                state = "IDLE"

        states_trace.append(state)

    if state == "ACTIVE_SAA" and armed_start is not None and confirm_start is not None:
        end_t = float(times[n - 1])
        confirmed_events.append(
            {
                "start": _round6(armed_start),
                "armed_start": _round6(armed_start),
                "confirm_start": _round6(confirm_start),
                "end": _round6(end_t),
                "pre_alert_lead_min": _round4(confirm_start - armed_start),
            }
        )
    elif state == "ARMED" and armed_start is not None:
        disarmed_arms.append({"start": _round6(armed_start), "end": _round6(times[n - 1])})

    return {
        "events": confirmed_events,
        "disarmed_arms": disarmed_arms,
        "states": states_trace,
    }


def _interval_overlap(a: Dict[str, float], b: Dict[str, float]) -> float:
    return max(0.0, min(a["end"], b["end"]) - max(a["start"], b["start"]))


def _match_pass_events(
    gt_events: Sequence[Dict[str, float]],
    pred_events: Sequence[Dict[str, float]],
) -> Dict[str, Any]:
    """1-to-1 greedy overlap matching between ground-truth and predicted events in one pass."""
    pairs: List[Tuple[float, int, int]] = []
    for gi, g in enumerate(gt_events):
        for pi, p in enumerate(pred_events):
            ov = _interval_overlap(g, p)
            if ov > 0.0:
                pairs.append((ov, gi, pi))
    pairs.sort(key=lambda x: x[0], reverse=True)

    matched_g = set()
    matched_p = set()
    entry_lags: List[float] = []
    exit_lags: List[float] = []
    ious: List[float] = []

    for ov, gi, pi in pairs:
        if gi in matched_g or pi in matched_p:
            continue
        matched_g.add(gi)
        matched_p.add(pi)
        g = gt_events[gi]
        p = pred_events[pi]
        union = max(g["end"], p["end"]) - min(g["start"], p["start"])
        ious.append(ov / union if union > 0 else 1.0)
        entry_lags.append(float(p["start"] - g["start"]))
        exit_lags.append(float(p["end"] - g["end"]))

    tp = len(matched_g)
    fp = len(pred_events) - len(matched_p)
    fn = len(gt_events) - len(matched_g)
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "entry_lags": entry_lags,
        "exit_lags": exit_lags,
        "ious": ious,
    }


def _compute_prf(tp: int, fp: int, fn: int) -> Tuple[float, float, float]:
    prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
    rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    f1 = (2.0 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    return prec, rec, f1


def _pass_bootstrap_indices(
    n_passes: int,
    n_boot: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
) -> Optional[np.ndarray]:
    if n_passes == 0 or n_boot <= 0:
        return None
    rng = np.random.default_rng(int(seed))
    return rng.integers(0, n_passes, size=(n_boot, n_passes))


def _bootstrap_f1_series(
    per_pass_counts: Sequence[Tuple[int, int, int]],
    boot_indices: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    counts_arr = np.asarray(per_pass_counts, dtype=np.int64)
    sampled = counts_arr[boot_indices]  # shape (n_boot, n_passes, 3)
    totals = sampled.sum(axis=1)  # shape (n_boot, 3)
    tp = totals[:, 0].astype(np.float64)
    fp = totals[:, 1].astype(np.float64)
    fn = totals[:, 2].astype(np.float64)
    prec = np.where((tp + fp) > 0, tp / np.maximum(tp + fp, 1.0), 0.0)
    rec = np.where((tp + fn) > 0, tp / np.maximum(tp + fn, 1.0), 0.0)
    f1 = np.where((prec + rec) > 0, 2.0 * prec * rec / np.maximum(prec + rec, 1e-12), 0.0)
    return prec, rec, f1


def _pass_bootstrap_ci(
    per_pass_counts: Sequence[Tuple[int, int, int]],
    n_boot: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
    boot_indices: Optional[np.ndarray] = None,
) -> Tuple[Dict[str, List[float]], Optional[np.ndarray]]:
    """Seeded pass-level bootstrap 95% CIs (resamples whole orbital passes, not samples)."""
    n_passes = len(per_pass_counts)
    idx = boot_indices if boot_indices is not None else _pass_bootstrap_indices(n_passes, n_boot, seed)
    if idx is None:
        return {"precision": [0.0, 0.0], "recall": [0.0, 0.0], "f1": [0.0, 0.0]}, None

    prec, rec, f1 = _bootstrap_f1_series(per_pass_counts, idx)
    ci = {
        "precision": [_round4(float(np.percentile(prec, 2.5))) or 0.0, _round4(float(np.percentile(prec, 97.5))) or 0.0],
        "recall": [_round4(float(np.percentile(rec, 2.5))) or 0.0, _round4(float(np.percentile(rec, 97.5))) or 0.0],
        "f1": [_round4(float(np.percentile(f1, 2.5))) or 0.0, _round4(float(np.percentile(f1, 97.5))) or 0.0],
    }
    return ci, f1


def _compute_pass_sample_dts(times: Sequence[float]) -> List[float]:
    n = len(times)
    if n == 0:
        return []
    if n == 1:
        return [0.5]
    dts: List[float] = []
    for i in range(n):
        if i == 0:
            dt = times[1] - times[0]
        elif i == n - 1:
            dt = times[n - 1] - times[n - 2]
        else:
            dt = 0.5 * (times[i + 1] - times[i - 1])
        dts.append(max(0.0, min(dt, HARD_GAP_MIN)))
    return dts


def evaluate_rule(
    grouped_passes: Sequence[Tuple[str, List[Dict[str, Any]]]],
    rule: str,
    observed_days: float,
    *,
    scoring_config: Optional[Dict[str, Any]] = None,
    n_boot: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
) -> Dict[str, Any]:
    """Evaluate all 4 detectors + Human baseline + Discrepancy Auditor under one boundary rule."""
    cfg = scoring_config or {
        "score_mode": "probability",
        "enter_threshold": DEFAULT_HYSTERESIS_ENTER,
        "exit_threshold": DEFAULT_HYSTERESIS_EXIT,
        "merge_threshold": DEFAULT_MERGE_THRESHOLD,
        "merge_gap_min": DEFAULT_MERGE_GAP_MIN,
        "min_duration_min": DEFAULT_MIN_DURATION_MIN,
    }
    enter_thr = float(cfg["enter_threshold"])
    exit_thr = float(cfg["exit_threshold"])
    merge_thr = float(cfg["merge_threshold"])
    merge_gap = float(cfg["merge_gap_min"])
    min_dur = float(cfg["min_duration_min"])

    detector_keys = ("nasa_flag", "model_a", "model_b", "hybrid")
    detector_labels = {
        "nasa_flag": "NASA Flag",
        "model_a": "Model A (Sensor)",
        "model_b": "Model B (Sensor + B/L)",
        "hybrid": "Hybrid (Arm & Confirm)",
    }

    per_pass_counts: Dict[str, List[Tuple[int, int, int]]] = {k: [] for k in detector_keys}
    entry_lags_all: Dict[str, List[float]] = {k: [] for k in detector_keys}
    exit_lags_all: Dict[str, List[float]] = {k: [] for k in detector_keys}
    detector_dose: Dict[str, float] = {k: 0.0 for k in detector_keys}
    human_dose = 0.0
    total_dose = 0.0

    pass_summaries: List[Dict[str, Any]] = []
    discrepancies: List[Dict[str, Any]] = []

    for pass_id, rows in grouped_passes:
        times = [r["time_min"] for r in rows]
        fluxes = [r["flux"] for r in rows]
        b_fields = [r["b_field"] for r in rows]
        l_shells = [r["l_shell"] for r in rows]
        nasa_arr = [r["nasa_flag"] for r in rows]
        ma_arr = [r["model_a"] for r in rows]
        mb_arr = [r["model_b"] for r in rows]
        human_arr = [r["human_label"] for r in rows]

        human_events = segment_signal(
            times,
            human_arr,
            rule,
            is_binary=True,
            merge_gap_min=merge_gap,
            min_duration_min=min_dur,
        )
        nasa_events = segment_signal(
            times,
            nasa_arr,
            rule,
            is_binary=True,
            merge_gap_min=merge_gap,
            min_duration_min=min_dur,
        )
        ma_events = segment_signal(
            times,
            ma_arr,
            rule,
            is_binary=False,
            enter_threshold=enter_thr,
            exit_threshold=exit_thr,
            merge_threshold=merge_thr,
            merge_gap_min=merge_gap,
            min_duration_min=min_dur,
        )
        mb_events = segment_signal(
            times,
            mb_arr,
            rule,
            is_binary=False,
            enter_threshold=enter_thr,
            exit_threshold=exit_thr,
            merge_threshold=merge_thr,
            merge_gap_min=merge_gap,
            min_duration_min=min_dur,
        )
        hybrid_res = run_hybrid_arm_and_confirm(times, nasa_arr, b_fields, l_shells, mb_events)
        hybrid_events = hybrid_res["events"]

        events_by_det = {
            "human": human_events,
            "nasa_flag": nasa_events,
            "model_a": ma_events,
            "model_b": mb_events,
            "hybrid": hybrid_events,
        }

        # Dose integration within this pass
        dts = _compute_pass_sample_dts(times)
        pass_total_dose = sum(fluxes[i] * dts[i] for i in range(len(times)))
        total_dose += pass_total_dose

        h_mask = _events_to_mask(times, human_events)
        ma_mask = _events_to_mask(times, ma_events)
        mb_mask = _events_to_mask(times, mb_events)
        human_dose += sum(fluxes[i] * dts[i] for i in range(len(times)) if h_mask[i])

        # Per-pass NASA box diagnostics & off-box high-flux sample tracking
        strict_box_samples = 0
        tolerant_box_samples = 0
        saa_auto_samples = 0
        off_box_human_samples = 0
        off_box_high_flux_samples = 0
        has_bl_samples = False
        for i in range(len(times)):
            bv = b_fields[i]
            lv = l_shells[i]
            if bv is None or lv is None:
                continue
            has_bl_samples = True
            in_strict = bv < NASA_STRICT_B_UT and lv < NASA_L_SHELL_MAX
            in_tol = bv < NASA_TOLERANT_B_UT and lv < NASA_L_SHELL_MAX
            if in_strict:
                strict_box_samples += 1
            if in_tol:
                tolerant_box_samples += 1
                if fluxes[i] > SAA_AUTO_FLUX_THRESHOLD:
                    saa_auto_samples += 1
            else:
                if h_mask[i]:
                    off_box_human_samples += 1
                if fluxes[i] > SAA_AUTO_FLUX_THRESHOLD and (h_mask[i] or ma_mask[i] or mb_mask[i]):
                    off_box_high_flux_samples += 1

        per_det_match: Dict[str, Dict[str, Any]] = {}
        for det in detector_keys:
            m = _match_pass_events(human_events, events_by_det[det])
            per_det_match[det] = m
            per_pass_counts[det].append((m["tp"], m["fp"], m["fn"]))
            entry_lags_all[det].extend(m["entry_lags"])
            exit_lags_all[det].extend(m["exit_lags"])

            d_mask = _events_to_mask(times, events_by_det[det])
            detector_dose[det] += sum(fluxes[i] * dts[i] for i in range(len(times)) if d_mask[i])

        # Automated Label Discrepancy Auditor
        auto_count = int(len(nasa_events) > 0) + int(len(ma_events) > 0) + int(len(mb_events) > 0)
        peak_flux = max(fluxes) if fluxes else 0.0
        discrepancy_item: Optional[Dict[str, Any]] = None

        is_off_box_high_flux = (
            has_bl_samples
            and (
                (
                    len(nasa_events) == 0
                    and (len(human_events) > 0 or len(ma_events) > 0 or len(mb_events) > 0)
                    and off_box_high_flux_samples >= 3
                )
                or (
                    tolerant_box_samples == 0
                    and peak_flux > 1.0
                    and off_box_high_flux_samples >= 2
                )
            )
        )

        if auto_count == 3 and len(human_events) == 0:
            discrepancy_item = {
                "pass_id": pass_id,
                "code": "MISSING_HUMAN_LABEL",
                "severity": "high",
                "priority": 1,
                "detectors_active": 3,
                "peak_flux": _round3(peak_flux),
                "summary": "3/3 Automated Detectors Active · Missing Human Label",
                "detail": (
                    f"NASA Flag, Model A, and Model B all detected an SAA pass (peak flux {peak_flux:.1f}) "
                    f"while human_label is absent. Flagged for expert annotation review."
                ),
            }
        elif len(human_events) > 0 and len(mb_events) > 0:
            mb_m = per_det_match["model_b"]
            hy_m = per_det_match["hybrid"]
            max_exit_div = max([abs(x) for x in mb_m["exit_lags"]] + [0.0])
            max_entry_div = max([abs(x) for x in mb_m["entry_lags"]] + [0.0])
            min_iou = min(mb_m["ious"]) if mb_m["ious"] else 0.0
            if max_exit_div >= 2.5 or max_entry_div >= 2.5 or min_iou < 0.65:
                discrepancy_item = {
                    "pass_id": pass_id,
                    "code": "BOUNDARY_DIVERGENCE",
                    "severity": "medium",
                    "priority": 2,
                    "detectors_active": auto_count,
                    "peak_flux": _round3(peak_flux),
                    "summary": f"Human vs. Model B Boundary Divergence (IoU {min_iou:.2f}, exit delta {mb_m['exit_lags'][0]:+.1f} min)"
                    if mb_m["exit_lags"]
                    else f"Human vs. Model B Boundary Divergence (IoU {min_iou:.2f})",
                    "detail": (
                        f"Human boundary and Model B / Hybrid boundary diverge strongly "
                        f"(Model B exit delta {max_exit_div:.1f} min, Hybrid exit delta "
                        f"{(abs(hy_m['exit_lags'][0]) if hy_m['exit_lags'] else 0.0):.1f} min). "
                        f"Inspect flux shoulder before freezing training labels."
                    ),
                }

        if discrepancy_item is None and is_off_box_high_flux:
            discrepancy_item = {
                "pass_id": pass_id,
                "code": "OFF_BOX_HIGH_FLUX",
                "severity": "medium",
                "priority": 2,
                "detectors_active": auto_count,
                "peak_flux": _round3(peak_flux),
                "summary": f"Off-Box High-Flux Pass ({off_box_high_flux_samples} samples outside L<3, B<23,230 nT)",
                "detail": (
                    f"High radiation flux (peak {peak_flux:.2f} > {SAA_AUTO_FLUX_THRESHOLD}) occurred outside "
                    f"the 1% tolerant NASA SAA box (B < {NASA_TOLERANT_B_UT:.2f} uT / 23,230 nT, L < {NASA_L_SHELL_MAX:.1f}). "
                    f"Review for outer-belt, polar-horn, or solar particle activity."
                ),
            }
        elif discrepancy_item is None and len(nasa_events) > 0 and len(ma_events) == 0 and len(mb_events) == 0 and len(human_events) == 0:
            discrepancy_item = {
                "pass_id": pass_id,
                "code": "NASA_UNCONFIRMED_ARM",
                "severity": "low",
                "priority": 3,
                "detectors_active": 1,
                "peak_flux": _round3(peak_flux),
                "summary": "NASA Position False Alarm · Suppressed by Hybrid Arm-and-Confirm",
                "detail": (
                    f"NASA Flag activated on GCR-level background (peak flux {peak_flux:.1f}) without "
                    f"Model A/B or Human confirmation; Hybrid entered ARMED and disarmed with 0 false alarm."
                ),
            }

        if discrepancy_item is not None:
            discrepancy_item["window_start"] = _round4(times[0])
            discrepancy_item["window_end"] = _round4(times[-1])
            discrepancies.append(discrepancy_item)

        hy_entry = per_det_match["hybrid"]["entry_lags"][0] if per_det_match["hybrid"]["entry_lags"] else None
        hy_exit = per_det_match["hybrid"]["exit_lags"][0] if per_det_match["hybrid"]["exit_lags"] else None
        nasa_entry = per_det_match["nasa_flag"]["entry_lags"][0] if per_det_match["nasa_flag"]["entry_lags"] else None
        nasa_exit = per_det_match["nasa_flag"]["exit_lags"][0] if per_det_match["nasa_flag"]["exit_lags"] else None

        pass_summaries.append(
            {
                "pass_id": pass_id,
                "start_min": _round4(times[0]),
                "end_min": _round4(times[-1]),
                "peak_flux": _round3(peak_flux),
                "min_b_field": _round3(min(b for b in b_fields if b is not None))
                if any(b is not None for b in b_fields)
                else None,
                "min_l_shell": _round3(min(l for l in l_shells if l is not None))
                if any(l is not None for l in l_shells)
                else None,
                "has_human_saa": len(human_events) > 0,
                "strict_box_samples": strict_box_samples,
                "tolerant_box_samples": tolerant_box_samples,
                "saa_auto_samples": saa_auto_samples,
                "off_box_human_samples": off_box_human_samples,
                "off_box_high_flux_samples": off_box_high_flux_samples,
                "events": events_by_det,
                "hybrid_disarmed_arms": hybrid_res["disarmed_arms"],
                "metrics": {
                    "hybrid_entry_lag_min": _round3(hy_entry),
                    "hybrid_exit_lag_min": _round3(hy_exit),
                    "hybrid_entry_lead_s": _round2(-hy_entry * 60.0) if hy_entry is not None else None,
                    "hybrid_exit_lag_s": _round2(hy_exit * 60.0) if hy_exit is not None else None,
                    "nasa_entry_lag_min": _round3(nasa_entry),
                    "nasa_exit_lag_min": _round3(nasa_exit),
                    "nasa_entry_lead_s": _round2(-nasa_entry * 60.0) if nasa_entry is not None else None,
                    "nasa_exit_lag_s": _round2(nasa_exit * 60.0) if nasa_exit is not None else None,
                },
                "discrepancy_code": discrepancy_item["code"] if discrepancy_item else None,
                "discrepancy_severity": discrepancy_item["severity"] if discrepancy_item else None,
            }
        )

    discrepancies.sort(key=lambda d: (d["priority"], d["pass_id"]))

    scoreboard: Dict[str, Any] = {}
    shared_boot_indices = _pass_bootstrap_indices(len(grouped_passes), n_boot=n_boot, seed=seed)
    boot_f1_by_det: Dict[str, Optional[np.ndarray]] = {}
    f1_point_by_det: Dict[str, float] = {}

    for det in detector_keys:
        tp_sum = sum(c[0] for c in per_pass_counts[det])
        fp_sum = sum(c[1] for c in per_pass_counts[det])
        fn_sum = sum(c[2] for c in per_pass_counts[det])
        prec, rec, f1 = _compute_prf(tp_sum, fp_sum, fn_sum)
        ci, f1_draws = _pass_bootstrap_ci(
            per_pass_counts[det],
            n_boot=n_boot,
            seed=seed,
            boot_indices=shared_boot_indices,
        )
        boot_f1_by_det[det] = f1_draws
        f1_point_by_det[det] = f1

        e_lags = entry_lags_all[det]
        x_lags = exit_lags_all[det]
        entry_mean = float(np.mean(e_lags)) if e_lags else None
        exit_mean = float(np.mean(x_lags)) if x_lags else None
        # Dec 1 Post #248 lag parity:
        #   entry_lead_lag_min: mean(detector - human) in min (positive = late, negative = earlier)
        #   median_entry_lead_s: median(human - detector) in s (positive = earlier; matches #244/#247)
        #   median_exit_lag_s: median(detector - human) in s (positive = late exit)
        median_entry_lead_s = float(np.median([-v * 60.0 for v in e_lags])) if e_lags else None
        median_exit_lag_s = float(np.median([v * 60.0 for v in x_lags])) if x_lags else None
        fa_per_day = fp_sum / max(observed_days, 1.0 / 24.0)
        dose_pct = (100.0 * detector_dose[det] / total_dose) if total_dose > 0 else 0.0

        scoreboard[det] = {
            "id": det,
            "label": detector_labels[det],
            "tp": tp_sum,
            "fp": fp_sum,
            "fn": fn_sum,
            "false_alarms_raw": int(fp_sum),
            "precision": _round4(prec),
            "recall": _round4(rec),
            "f1": _round4(f1),
            "ci_95": ci,
            "delta_f1_vs_nasa": None,
            "entry_lead_lag_min": _round3(entry_mean),
            "exit_lag_min": _round3(exit_mean),
            "median_entry_lead_s": _round2(median_entry_lead_s),
            "median_exit_lag_s": _round2(median_exit_lag_s),
            "false_alarms_per_day": _round3(fa_per_day),
            "saa_dose_fraction_pct": _round3(dose_pct),
        }

    # Compute paired pass-level bootstrap Delta F1 vs. NASA Flag (CI excludes 0 => significant)
    nasa_f1_point = f1_point_by_det.get("nasa_flag", 0.0)
    nasa_f1_draws = boot_f1_by_det.get("nasa_flag")
    for det in ("model_a", "model_b", "hybrid"):
        delta_point = _round4(f1_point_by_det[det] - nasa_f1_point) or 0.0
        det_draws = boot_f1_by_det.get(det)
        if det_draws is not None and nasa_f1_draws is not None:
            diff_draws = det_draws - nasa_f1_draws
            lo = _round4(float(np.percentile(diff_draws, 2.5))) or 0.0
            hi = _round4(float(np.percentile(diff_draws, 97.5))) or 0.0
        else:
            lo, hi = delta_point, delta_point
        scoreboard[det]["delta_f1_vs_nasa"] = {
            "delta": delta_point,
            "ci_95": [lo, hi],
            "significant": bool(lo > 0.0 or hi < 0.0),
        }

    return {
        "rule": rule,
        "parameters": (
            {
                "score_mode": cfg["score_mode"],
                "enter_threshold": _round4(enter_thr),
                "exit_threshold": _round4(exit_thr),
                "min_duration_min": _round4(min_dur),
                "preset_id": "exploratory_hysteresis",
                "preset_label": "Exploratory (tuned on W1/W2)",
                "is_exploratory": True,
            }
            if rule == "hysteresis"
            else {
                "score_mode": cfg["score_mode"],
                "threshold": _round4(merge_thr),
                "merge_gap_min": _round4(merge_gap),
                "min_duration_min": _round4(min_dur),
                "preset_id": "baseline_000",
                "preset_label": (
                    "0.00 Baseline (untuned)"
                    if cfg["score_mode"] == "signed"
                    else "0.50 Baseline (untuned)"
                ),
                "is_exploratory": False,
            }
        ),
        "scoreboard": scoreboard,
        "human_saa_dose_fraction_pct": _round3((100.0 * human_dose / total_dose) if total_dose > 0 else 0.0),
        "passes": pass_summaries,
        "discrepancies": discrepancies,
    }


def _resolve_origin_utc(rows: Sequence[Dict[str, Any]]) -> Optional[str]:
    for r in rows:
        ep = r.get("epoch_s")
        if ep is not None and math.isfinite(float(ep)):
            origin_epoch = float(ep) - float(r.get("time_min", 0.0)) * 60.0
            return format_utc_iso_z(origin_epoch)
    return None


def evaluate_leo_rows(
    rows: Sequence[Dict[str, Any]],
    *,
    dataset_label: str = "LEO Dosimetry SAA/GCR Pass Cohort",
    note: str = "Evaluated via scripts/leo_saa_eval.py v1.2.0 (pass-level bootstrap, seed=42).",
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
    default_rule: str = DEFAULT_RULE,
    score_mode: str = "auto",
    hysteresis_enter: Optional[float] = None,
    hysteresis_exit: Optional[float] = None,
    merge_threshold: Optional[float] = None,
    merge_gap_min: float = DEFAULT_MERGE_GAP_MIN,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> Dict[str, Any]:
    """Run full frozen pass-level evaluation across both baseline (0.00/Merge) and exploratory Hysteresis rules."""
    resolved_default_rule = "hysteresis" if str(default_rule).strip().lower() == "hysteresis" else DEFAULT_RULE
    norm_rows, b_field_unit, b_normalized_from_nt = _normalize_b_field_rows(rows)
    scoring_config = resolve_scoring_config(
        norm_rows,
        score_mode=score_mode,
        hysteresis_enter=hysteresis_enter,
        hysteresis_exit=hysteresis_exit,
        merge_threshold=merge_threshold,
        merge_gap_min=merge_gap_min,
        min_duration_min=min_duration_min,
    )

    grouped_map: Dict[str, List[Dict[str, Any]]] = {}
    pass_order: List[str] = []
    for row in norm_rows:
        pid = str(row["pass_id"])
        if pid not in grouped_map:
            grouped_map[pid] = []
            pass_order.append(pid)
        grouped_map[pid].append(dict(row))

    grouped_passes = [(pid, grouped_map[pid]) for pid in pass_order]
    duration_min, observed_min, outage_gap_count = _compute_observed_duration_min(norm_rows)
    duration_days = max(duration_min / 1440.0, 1.0 / 24.0)
    observed_days = max(observed_min / 1440.0, 1.0 / 24.0)
    nasa_box_diag = _compute_nasa_box_diagnostics(norm_rows)
    origin_utc = _resolve_origin_utc(norm_rows)

    rules_out = {
        "hysteresis": evaluate_rule(
            grouped_passes,
            "hysteresis",
            observed_days,
            scoring_config=scoring_config,
            n_boot=bootstrap_resamples,
            seed=seed,
        ),
        "merge": evaluate_rule(
            grouped_passes,
            "merge",
            observed_days,
            scoring_config=scoring_config,
            n_boot=bootstrap_resamples,
            seed=seed,
        ),
    }

    # Compact per-pass telemetry traces for the interactive /leo-dosimetry scrubber
    pass_traces: Dict[str, List[Dict[str, Any]]] = {}
    for pid, prows in grouped_passes:
        pass_traces[pid] = [
            {
                "time_min": _round4(r["time_min"]),
                "flux": _round3(r["flux"]),
                "b_field": _round3(r["b_field"]),
                "l_shell": _round3(r["l_shell"]),
                "nasa_flag": _round3(r["nasa_flag"]),
                "model_a": _round3(r["model_a"]),
                "model_b": _round3(r["model_b"]),
                "human_label": _round3(r["human_label"]),
            }
            for r in prows
        ]

    return {
        "schema_version": SCHEMA_VERSION,
        "summary": {
            "total_samples": len(norm_rows),
            "total_passes": len(grouped_passes),
            "duration_min": _round3(duration_min),
            "duration_days": _round4(duration_days),
            "observed_min": _round3(observed_min),
            "observed_days": _round4(observed_days),
            "outage_gap_count": int(outage_gap_count),
            "default_rule": resolved_default_rule,
            "origin_utc": origin_utc,
            "score_mode": scoring_config["score_mode"],
            "detected_score_mode": scoring_config["detected_score_mode"],
            "score_range": [scoring_config["score_min"], scoring_config["score_max"]],
            "b_field_unit": b_field_unit,
            "b_field_normalized_to_ut": bool(b_normalized_from_nt),
            "nasa_box_diagnostics": nasa_box_diag,
            "lag_sign_conventions": dict(LAG_SIGN_CONVENTIONS),
            "ground_truth_scope": dict(GROUND_TRUTH_SCOPE),
            "bootstrap_resamples": int(bootstrap_resamples),
            "seed": int(seed),
        },
        "rules": rules_out,
        "pass_traces": pass_traces,
        "provenance": {
            "method": "Pass-level SAA/GCR Eval - 0.00 Baseline (Merge) & Exploratory Hysteresis - Hybrid Arm-and-Confirm - Bootstrap 95% CI (leo_saa_eval.py v1.2.0)",
            "dataset_label": str(dataset_label),
            "note": str(note),
        },
    }


def evaluate_leo_file(
    input_path: Path,
    *,
    dataset_label: Optional[str] = None,
    note: Optional[str] = None,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
    default_rule: str = DEFAULT_RULE,
    score_mode: str = "auto",
    hysteresis_enter: Optional[float] = None,
    hysteresis_exit: Optional[float] = None,
    merge_threshold: Optional[float] = None,
    merge_gap_min: float = DEFAULT_MERGE_GAP_MIN,
    min_duration_min: float = DEFAULT_MIN_DURATION_MIN,
) -> Dict[str, Any]:
    rows = load_leo_table(input_path)
    resolved_label = dataset_label or input_path.stem
    resolved_note = (
        note
        or f"Computed from {len(rows)} radiation telemetry rows across {len({r['pass_id'] for r in rows})} orbital passes (pass-level bootstrap={bootstrap_resamples}, seed={seed})."
    )
    return evaluate_leo_rows(
        rows,
        dataset_label=resolved_label,
        note=resolved_note,
        bootstrap_resamples=bootstrap_resamples,
        seed=seed,
        default_rule=default_rule,
        score_mode=score_mode,
        hysteresis_enter=hysteresis_enter,
        hysteresis_exit=hysteresis_exit,
        merge_threshold=merge_threshold,
        merge_gap_min=merge_gap_min,
        min_duration_min=min_duration_min,
    )


def export_spacedos_intervals_csv(
    payload: Dict[str, Any],
    *,
    model_id: str,
    detector: str = "hybrid",
    rule: Optional[str] = None,
    origin_utc: Optional[str] = None,
) -> str:
    """
    Export predicted SAA intervals as a UTF-8 CSV matching the Dec 10, 2026 SPACEDOS
    Collaborative Model Comparison Participant Brief (Post #264):
      - Header: model_id,start_utc,end_utc
      - ISO 8601 UTC timestamps ending in 'Z'
      - Strictly sorted by start_utc
      - Positive-duration (end_utc > start_utc), non-overlapping [start, end) intervals
    """
    clean_model_id = str(model_id or "").strip()
    if not clean_model_id:
        raise ValueError("model_id must be a non-empty string for SPACEDOS CSV export.")

    resolved_rule = rule or payload.get("summary", {}).get("default_rule") or DEFAULT_RULE
    if resolved_rule not in payload.get("rules", {}):
        raise ValueError(f"Unknown rule '{resolved_rule}'; expected 'merge' or 'hysteresis'.")

    resolved_origin_str = origin_utc or payload.get("summary", {}).get("origin_utc")
    if not resolved_origin_str:
        raise ValueError(
            "Dataset has relative time_min only (no UTC timestamps). Pass origin_utc (ISO 8601 UTC ending in 'Z') to export UTC intervals."
        )
    origin_dt = parse_spacedos_utc_iso_z(resolved_origin_str)
    origin_epoch = origin_dt.timestamp()

    raw_intervals: List[Tuple[float, float]] = []
    for pass_obj in payload["rules"][resolved_rule].get("passes", []):
        events = pass_obj.get("events", {}).get(detector, [])
        for ev in events:
            s_min = float(ev["start"])
            e_min = float(ev["end"])
            if e_min <= s_min:
                continue
            s_ep = origin_epoch + s_min * 60.0
            e_ep = origin_epoch + e_min * 60.0
            if e_ep > s_ep:
                raw_intervals.append((s_ep, e_ep))

    raw_intervals.sort(key=lambda pair: (pair[0], pair[1]))

    # Enforce non-overlapping [start, end) intervals across passes
    merged: List[List[float]] = []
    for s_ep, e_ep in raw_intervals:
        if not merged:
            merged.append([s_ep, e_ep])
            continue
        prev_s, prev_e = merged[-1]
        if s_ep < prev_e - 1e-6:
            merged[-1][1] = max(prev_e, e_ep)
        elif abs(s_ep - prev_s) < 1e-6:
            merged[-1][1] = max(prev_e, e_ep)
        else:
            merged.append([s_ep, e_ep])

    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(list(SPACEDOS_CSV_HEADER))
    for s_ep, e_ep in merged:
        s_str = format_utc_iso_z(s_ep)
        e_str = format_utc_iso_z(e_ep)
        if parse_spacedos_utc_iso_z(e_str) <= parse_spacedos_utc_iso_z(s_str):
            continue
        writer.writerow([clean_model_id, s_str, e_str])
    return buf.getvalue()


def validate_spacedos_csv_text(
    csv_text: str,
    *,
    expected_model_id: Optional[str] = None,
    allow_multiple_models: bool = False,
) -> Dict[str, Any]:
    """
    Validate a SPACEDOS Collaborative Model Comparison interval CSV against the Dec 10, 2026
    Participant Brief schema (Post #264):
      - Exact header: model_id,start_utc,end_utc
      - ISO 8601 UTC timestamps ending in 'Z'
      - Strictly sorted by start_utc
      - Positive duration (end_utc > start_utc)
      - Non-overlapping intervals under half-open [start, end) convention
      - Consistent model_id (and matching expected_model_id if provided)
    """
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    cleaned = str(csv_text or "").lstrip("\ufeff")
    raw_lines = [line for line in cleaned.splitlines() if line.strip() != ""]
    if not raw_lines:
        errors.append(
            {
                "row": None,
                "code": "EMPTY_FILE",
                "message": "SPACEDOS CSV is empty. Expected header: model_id,start_utc,end_utc.",
            }
        )
        return {
            "valid": False,
            "schema": "spacedos_saa_intervals_v1",
            "expected_header": list(SPACEDOS_CSV_HEADER),
            "row_count": 0,
            "model_ids": [],
            "total_duration_s": 0.0,
            "errors": errors,
            "warnings": warnings,
        }

    reader = csv.reader(raw_lines)
    rows_all = list(reader)
    header = rows_all[0]
    if tuple(header) != SPACEDOS_CSV_HEADER:
        errors.append(
            {
                "row": 1,
                "code": "INVALID_HEADER",
                "message": (
                    f"Header must be exactly 'model_id,start_utc,end_utc' "
                    f"(found: '{','.join(header)}')."
                ),
            }
        )
        return {
            "valid": False,
            "schema": "spacedos_saa_intervals_v1",
            "expected_header": list(SPACEDOS_CSV_HEADER),
            "row_count": max(0, len(rows_all) - 1),
            "model_ids": [],
            "total_duration_s": 0.0,
            "errors": errors,
            "warnings": warnings,
        }

    data_rows = rows_all[1:]
    if not data_rows:
        warnings.append(
            {
                "row": None,
                "code": "NO_INTERVAL_ROWS",
                "message": "Header is valid, but file contains 0 predicted interval rows.",
            }
        )

    expected_mid = expected_model_id.strip() if expected_model_id is not None else None
    seen_model_ids: List[str] = []
    seen_model_set = set()
    first_model_id: Optional[str] = None
    prev_start_dt: Optional[datetime] = None
    prev_row_num: Optional[int] = None
    max_end_dt: Optional[datetime] = None
    max_end_row_num: Optional[int] = None
    total_duration_s = 0.0

    for idx, cols in enumerate(data_rows, start=2):
        if len(cols) != 3:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_COLUMN_COUNT",
                    "message": f"Row {idx} has {len(cols)} columns; expected exactly 3 (model_id,start_utc,end_utc).",
                }
            )
            continue

        mid_raw, start_raw, end_raw = cols[0].strip(), cols[1].strip(), cols[2].strip()
        if not mid_raw:
            errors.append(
                {
                    "row": idx,
                    "code": "EMPTY_MODEL_ID",
                    "message": f"Row {idx} has an empty model_id.",
                }
            )
        else:
            if mid_raw not in seen_model_set:
                seen_model_set.add(mid_raw)
                seen_model_ids.append(mid_raw)
            if expected_mid is not None and mid_raw != expected_mid:
                errors.append(
                    {
                        "row": idx,
                        "code": "MODEL_ID_MISMATCH",
                        "message": f"Row {idx} model_id '{mid_raw}' does not match expected '{expected_mid}'.",
                    }
                )
            if first_model_id is None:
                first_model_id = mid_raw
            elif not allow_multiple_models and mid_raw != first_model_id:
                errors.append(
                    {
                        "row": idx,
                        "code": "INCONSISTENT_MODEL_ID",
                        "message": (
                            f"Row {idx} model_id '{mid_raw}' differs from first row model_id '{first_model_id}'."
                        ),
                    }
                )

        start_dt: Optional[datetime] = None
        end_dt: Optional[datetime] = None
        try:
            start_dt = parse_spacedos_utc_iso_z(start_raw)
        except ValueError as exc:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_TIMESTAMP",
                    "message": f"Row {idx} start_utc invalid: {exc}",
                }
            )
        try:
            end_dt = parse_spacedos_utc_iso_z(end_raw)
        except ValueError as exc:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_TIMESTAMP",
                    "message": f"Row {idx} end_utc invalid: {exc}",
                }
            )

        if start_dt is None or end_dt is None:
            continue

        dur_s = (end_dt - start_dt).total_seconds()
        if dur_s <= 0.0:
            errors.append(
                {
                    "row": idx,
                    "code": "NON_POSITIVE_DURATION",
                    "message": (
                        f"Row {idx} has non-positive duration ({dur_s:.3f}s): "
                        f"end_utc '{end_raw}' must be strictly after start_utc '{start_raw}'."
                    ),
                }
            )
        else:
            total_duration_s += dur_s

        if prev_start_dt is not None:
            if start_dt < prev_start_dt:
                errors.append(
                    {
                        "row": idx,
                        "code": "UNSORTED_INTERVALS",
                        "message": (
                            f"Row {idx} start_utc '{start_raw}' is earlier than row {prev_row_num} "
                            f"start_utc '{format_utc_iso_z(prev_start_dt.timestamp())}'."
                        ),
                    }
                )
            elif start_dt == prev_start_dt:
                errors.append(
                    {
                        "row": idx,
                        "code": "DUPLICATE_START_UTC",
                        "message": (
                            f"Row {idx} start_utc '{start_raw}' duplicates row {prev_row_num} "
                            f"(intervals must be strictly sorted by start_utc)."
                        ),
                    }
                )
            elif max_end_dt is not None and start_dt < max_end_dt:
                overlap_s = (max_end_dt - start_dt).total_seconds()
                errors.append(
                    {
                        "row": idx,
                        "code": "OVERLAPPING_INTERVALS",
                        "message": (
                            f"Row {idx} overlaps row {max_end_row_num} by {overlap_s:.3f}s under [start, end): "
                            f"start_utc '{start_raw}' < previous end_utc '{format_utc_iso_z(max_end_dt.timestamp())}'."
                        ),
                    }
                )

        prev_start_dt = start_dt
        prev_row_num = idx
        if max_end_dt is None or end_dt > max_end_dt:
            max_end_dt = end_dt
            max_end_row_num = idx

    return {
        "valid": len(errors) == 0,
        "schema": "spacedos_saa_intervals_v1",
        "expected_header": list(SPACEDOS_CSV_HEADER),
        "row_count": len(data_rows),
        "model_ids": seen_model_ids,
        "total_duration_s": round(total_duration_s, 3),
        "errors": errors,
        "warnings": warnings,
    }


def validate_spacedos_csv_file(
    path: Path,
    *,
    expected_model_id: Optional[str] = None,
    allow_multiple_models: bool = False,
) -> Dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    return validate_spacedos_csv_text(
        text,
        expected_model_id=expected_model_id,
        allow_multiple_models=allow_multiple_models,
    )


def parse_interval_csv_text(
    csv_text: str,
    *,
    expected_kind: str = "auto",
    expected_model_id: Optional[str] = None,
    allow_multiple_models: bool = False,
) -> Dict[str, Any]:
    """
    Parse and validate an interval CSV in either:
      - Reference pass list schema: `pass_id,start_utc,end_utc` (e.g. martin_reference_marks_*.csv)
      - SPACEDOS prediction schema: `model_id,start_utc,end_utc` (Post #264 / Dec 10 Brief)

    Enforces UTF-8 ISO 8601 UTC timestamps ending in 'Z', positive duration, strict sorting by
    `start_utc`, and non-overlapping half-open `[start, end)` intervals.
    """
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    cleaned = str(csv_text or "").lstrip("\ufeff")
    raw_lines = [line for line in cleaned.splitlines() if line.strip() != ""]
    if not raw_lines:
        errors.append(
            {
                "row": None,
                "code": "EMPTY_FILE",
                "message": "Interval CSV is empty. Expected header: pass_id,start_utc,end_utc or model_id,start_utc,end_utc.",
            }
        )
        return {
            "valid": False,
            "kind": "unknown",
            "header": [],
            "intervals": [],
            "model_ids": [],
            "row_count": 0,
            "total_duration_s": 0.0,
            "errors": errors,
            "warnings": warnings,
        }

    rows_all = list(csv.reader(raw_lines))
    header = [c.strip() for c in rows_all[0]]
    header_tuple = tuple(header)

    if header_tuple == REFERENCE_MARKS_CSV_HEADER:
        kind = "reference_marks"
    elif header_tuple == SPACEDOS_CSV_HEADER:
        kind = "spacedos_prediction"
    else:
        expected_desc = (
            "'pass_id,start_utc,end_utc'"
            if expected_kind == "reference_marks"
            else "'model_id,start_utc,end_utc'"
            if expected_kind == "spacedos_prediction"
            else "'pass_id,start_utc,end_utc' or 'model_id,start_utc,end_utc'"
        )
        errors.append(
            {
                "row": 1,
                "code": "INVALID_HEADER",
                "message": f"Header must be {expected_desc} (found: '{','.join(header)}').",
            }
        )
        return {
            "valid": False,
            "kind": "unknown",
            "header": header,
            "intervals": [],
            "model_ids": [],
            "row_count": max(0, len(rows_all) - 1),
            "total_duration_s": 0.0,
            "errors": errors,
            "warnings": warnings,
        }

    if expected_kind in ("reference_marks", "spacedos_prediction") and kind != expected_kind:
        expected_hdr = (
            ",".join(REFERENCE_MARKS_CSV_HEADER)
            if expected_kind == "reference_marks"
            else ",".join(SPACEDOS_CSV_HEADER)
        )
        errors.append(
            {
                "row": 1,
                "code": "INVALID_HEADER",
                "message": f"Header must be exactly '{expected_hdr}' (found: '{','.join(header)}').",
            }
        )
        return {
            "valid": False,
            "kind": kind,
            "header": header,
            "intervals": [],
            "model_ids": [],
            "row_count": max(0, len(rows_all) - 1),
            "total_duration_s": 0.0,
            "errors": errors,
            "warnings": warnings,
        }

    id_col_name = header[0]
    data_rows = rows_all[1:]
    if not data_rows:
        warnings.append(
            {
                "row": None,
                "code": "NO_INTERVAL_ROWS",
                "message": "Header is valid, but file contains 0 interval rows.",
            }
        )

    expected_mid = expected_model_id.strip() if expected_model_id is not None else None
    seen_ids: List[str] = []
    seen_id_set = set()
    first_model_id: Optional[str] = None
    prev_start_dt: Optional[datetime] = None
    prev_row_num: Optional[int] = None
    max_end_dt: Optional[datetime] = None
    max_end_row_num: Optional[int] = None
    total_duration_s = 0.0
    intervals: List[Dict[str, Any]] = []

    for idx, cols in enumerate(data_rows, start=2):
        if len(cols) != 3:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_COLUMN_COUNT",
                    "message": f"Row {idx} has {len(cols)} columns; expected exactly 3 ({','.join(header)}).",
                }
            )
            continue

        id_raw, start_raw, end_raw = cols[0].strip(), cols[1].strip(), cols[2].strip()
        if not id_raw:
            errors.append(
                {
                    "row": idx,
                    "code": "EMPTY_ID",
                    "message": f"Row {idx} has an empty {id_col_name}.",
                }
            )
        else:
            if kind == "reference_marks":
                if id_raw in seen_id_set:
                    errors.append(
                        {
                            "row": idx,
                            "code": "DUPLICATE_PASS_ID",
                            "message": f"Row {idx} duplicates pass_id '{id_raw}'.",
                        }
                    )
                else:
                    seen_id_set.add(id_raw)
                    seen_ids.append(id_raw)
            else:
                if id_raw not in seen_id_set:
                    seen_id_set.add(id_raw)
                    seen_ids.append(id_raw)
                if expected_mid is not None and id_raw != expected_mid:
                    errors.append(
                        {
                            "row": idx,
                            "code": "MODEL_ID_MISMATCH",
                            "message": f"Row {idx} model_id '{id_raw}' does not match expected '{expected_mid}'.",
                        }
                    )
                if first_model_id is None:
                    first_model_id = id_raw
                elif not allow_multiple_models and id_raw != first_model_id:
                    errors.append(
                        {
                            "row": idx,
                            "code": "INCONSISTENT_MODEL_ID",
                            "message": (
                                f"Row {idx} model_id '{id_raw}' differs from first row model_id '{first_model_id}'."
                            ),
                        }
                    )

        start_dt: Optional[datetime] = None
        end_dt: Optional[datetime] = None
        try:
            start_dt = parse_spacedos_utc_iso_z(start_raw)
        except ValueError as exc:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_TIMESTAMP",
                    "message": f"Row {idx} start_utc invalid: {exc}",
                }
            )
        try:
            end_dt = parse_spacedos_utc_iso_z(end_raw)
        except ValueError as exc:
            errors.append(
                {
                    "row": idx,
                    "code": "INVALID_TIMESTAMP",
                    "message": f"Row {idx} end_utc invalid: {exc}",
                }
            )

        if start_dt is None or end_dt is None:
            continue

        dur_s = (end_dt - start_dt).total_seconds()
        if dur_s <= 0.0:
            errors.append(
                {
                    "row": idx,
                    "code": "NON_POSITIVE_DURATION",
                    "message": (
                        f"Row {idx} has non-positive duration ({dur_s:.3f}s): "
                        f"end_utc '{end_raw}' must be strictly after start_utc '{start_raw}'."
                    ),
                }
            )
        else:
            total_duration_s += dur_s

        if prev_start_dt is not None:
            if start_dt < prev_start_dt:
                errors.append(
                    {
                        "row": idx,
                        "code": "UNSORTED_INTERVALS",
                        "message": (
                            f"Row {idx} start_utc '{start_raw}' is earlier than row {prev_row_num} "
                            f"start_utc '{format_utc_iso_z(prev_start_dt.timestamp())}'."
                        ),
                    }
                )
            elif start_dt == prev_start_dt:
                errors.append(
                    {
                        "row": idx,
                        "code": "DUPLICATE_START_UTC",
                        "message": (
                            f"Row {idx} start_utc '{start_raw}' duplicates row {prev_row_num} "
                            f"(intervals must be strictly sorted by start_utc)."
                        ),
                    }
                )
            elif max_end_dt is not None and start_dt < max_end_dt:
                overlap_s = (max_end_dt - start_dt).total_seconds()
                errors.append(
                    {
                        "row": idx,
                        "code": "OVERLAPPING_INTERVALS",
                        "message": (
                            f"Row {idx} overlaps row {max_end_row_num} by {overlap_s:.3f}s under [start, end): "
                            f"start_utc '{start_raw}' < previous end_utc '{format_utc_iso_z(max_end_dt.timestamp())}'."
                        ),
                    }
                )

        prev_start_dt = start_dt
        prev_row_num = idx
        if max_end_dt is None or end_dt > max_end_dt:
            max_end_dt = end_dt
            max_end_row_num = idx

        intervals.append(
            {
                "id": id_raw,
                "start_utc": start_raw,
                "end_utc": end_raw,
                "start_s": float(start_dt.timestamp()),
                "end_s": float(end_dt.timestamp()),
                "duration_s": round(dur_s, 3),
            }
        )

    return {
        "valid": len(errors) == 0,
        "kind": kind,
        "header": header,
        "intervals": intervals,
        "model_ids": seen_ids if kind == "spacedos_prediction" else [],
        "row_count": len(data_rows),
        "total_duration_s": round(total_duration_s, 3),
        "errors": errors,
        "warnings": warnings,
    }


def score_spacedos_intervals_text(
    reference_csv_text: str,
    prediction_csv_text: str,
    *,
    window_start_utc: Optional[str] = None,
    window_end_utc: Optional[str] = None,
    observed_days: Optional[float] = None,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
    expected_model_id: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Directly score a SPACEDOS interval submission CSV (`model_id,start_utc,end_utc`) against a
    reference pass list CSV (`pass_id,start_utc,end_utc`, e.g. Martin's 209-pass file).

    Uses 1-to-1 greedy maximum-overlap matching under half-open `[start, end)` UTC intervals and
    reports exact lag-parity metrics, raw FA counts + FA/day, IoU, split/merge diagnostics, and
    seeded event-level bootstrap 95% CIs.
    """
    ref_parsed = parse_interval_csv_text(reference_csv_text, expected_kind="auto")
    if not ref_parsed["valid"]:
        msgs = "; ".join(e["message"] for e in ref_parsed["errors"][:3])
        raise ValueError(f"Reference interval CSV failed validation: {msgs}")

    pred_parsed = parse_interval_csv_text(
        prediction_csv_text,
        expected_kind="auto",
        expected_model_id=expected_model_id,
    )
    if not pred_parsed["valid"]:
        msgs = "; ".join(e["message"] for e in pred_parsed["errors"][:3])
        raise ValueError(f"Prediction interval CSV failed validation: {msgs}")

    win_start_s = parse_spacedos_utc_iso_z(window_start_utc).timestamp() if window_start_utc else None
    win_end_s = parse_spacedos_utc_iso_z(window_end_utc).timestamp() if window_end_utc else None
    if win_start_s is not None and win_end_s is not None and win_end_s <= win_start_s:
        raise ValueError("window_end_utc must be strictly after window_start_utc.")

    def _in_window(iv: Dict[str, Any]) -> bool:
        if win_start_s is not None and iv["end_s"] <= win_start_s:
            return False
        if win_end_s is not None and iv["start_s"] >= win_end_s:
            return False
        return True

    ref_ivs = [iv for iv in ref_parsed["intervals"] if _in_window(iv)]
    pred_ivs = [iv for iv in pred_parsed["intervals"] if _in_window(iv)]

    pairs: List[Tuple[float, int, int]] = []
    ref_overlap_counts = [0] * len(ref_ivs)
    pred_overlap_counts = [0] * len(pred_ivs)

    for ri, r in enumerate(ref_ivs):
        for pi, p in enumerate(pred_ivs):
            ov = max(0.0, min(r["end_s"], p["end_s"]) - max(r["start_s"], p["start_s"]))
            if ov > 0.0:
                pairs.append((ov, ri, pi))
                ref_overlap_counts[ri] += 1
                pred_overlap_counts[pi] += 1

    pairs.sort(key=lambda x: (-x[0], x[1], x[2]))

    matched_r = set()
    matched_p = set()
    matched_pairs: List[Dict[str, Any]] = []
    entry_lags_s: List[float] = []   # pred_start - ref_start (positive = late)
    exit_lags_s: List[float] = []    # pred_end - ref_end (positive = late exit)
    ious: List[float] = []

    for ov, ri, pi in pairs:
        if ri in matched_r or pi in matched_p:
            continue
        matched_r.add(ri)
        matched_p.add(pi)
        r = ref_ivs[ri]
        p = pred_ivs[pi]
        union = max(r["end_s"], p["end_s"]) - min(r["start_s"], p["start_s"])
        iou = (ov / union) if union > 0.0 else 1.0
        entry_lag_s = float(p["start_s"] - r["start_s"])
        exit_lag_s = float(p["end_s"] - r["end_s"])
        entry_lags_s.append(entry_lag_s)
        exit_lags_s.append(exit_lag_s)
        ious.append(iou)
        matched_pairs.append(
            {
                "pass_id": r["id"],
                "model_id": p["id"],
                "ref_start_utc": r["start_utc"],
                "ref_end_utc": r["end_utc"],
                "pred_start_utc": p["start_utc"],
                "pred_end_utc": p["end_utc"],
                "overlap_s": _round2(ov),
                "iou": _round4(iou),
                "entry_lead_s": _round2(-entry_lag_s),
                "exit_lag_s": _round2(exit_lag_s),
            }
        )

    matched_pairs.sort(key=lambda item: item["ref_start_utc"])
    missed_passes = [
        {
            "pass_id": r["id"],
            "start_utc": r["start_utc"],
            "end_utc": r["end_utc"],
            "duration_s": r["duration_s"],
        }
        for ri, r in enumerate(ref_ivs)
        if ri not in matched_r
    ]
    false_alarms = [
        {
            "model_id": p["id"],
            "start_utc": p["start_utc"],
            "end_utc": p["end_utc"],
            "duration_s": p["duration_s"],
        }
        for pi, p in enumerate(pred_ivs)
        if pi not in matched_p
    ]

    tp = len(matched_r)
    fp = len(false_alarms)
    fn = len(missed_passes)
    prec, rec, f1 = _compute_prf(tp, fp, fn)

    # Event-level bootstrap over evaluation units (each reference pass + each unmatched FA)
    unit_counts: List[Tuple[int, int, int]] = []
    for ri in range(len(ref_ivs)):
        unit_counts.append((1, 0, 0) if ri in matched_r else (0, 0, 1))
    for _ in false_alarms:
        unit_counts.append((0, 1, 0))
    ci_95, _ = _pass_bootstrap_ci(unit_counts, n_boot=bootstrap_resamples, seed=seed)

    # Active calendar span for FA/day
    if observed_days is not None and float(observed_days) > 0.0:
        span_days = float(observed_days)
        span_source = "explicit_observed_days"
    elif win_start_s is not None and win_end_s is not None:
        span_days = max((win_end_s - win_start_s) / 86400.0, 1.0 / 1440.0)
        span_source = "evaluation_window"
    else:
        all_ivs = ref_ivs + pred_ivs
        if all_ivs:
            span_s = max(iv["end_s"] for iv in all_ivs) - min(iv["start_s"] for iv in all_ivs)
            span_days = max(span_s / 86400.0, 1.0 / 1440.0)
        else:
            span_days = 1.0
        span_source = "interval_calendar_span"

    mean_entry_lag_s = float(np.mean(entry_lags_s)) if entry_lags_s else None
    mean_exit_lag_s = float(np.mean(exit_lags_s)) if exit_lags_s else None
    median_entry_lead_s = float(np.median([-x for x in entry_lags_s])) if entry_lags_s else None
    median_exit_lag_s = float(np.median(exit_lags_s)) if exit_lags_s else None
    mean_iou = float(np.mean(ious)) if ious else None
    median_iou = float(np.median(ious)) if ious else None

    return {
        "schema_version": SCHEMA_VERSION,
        "mode": "direct_interval_scoring",
        "reference_schema": ",".join(ref_parsed["header"]),
        "prediction_schema": ",".join(pred_parsed["header"]),
        "model_ids": pred_parsed["model_ids"] or ([pred_ivs[0]["id"]] if pred_ivs else []),
        "window": {
            "start_utc": window_start_utc,
            "end_utc": window_end_utc,
            "observed_days": _round4(span_days),
            "span_source": span_source,
        },
        "counts": {
            "reference_passes": len(ref_ivs),
            "predicted_intervals": len(pred_ivs),
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "split_reference_passes": sum(1 for c in ref_overlap_counts if c >= 2),
            "merged_prediction_intervals": sum(1 for c in pred_overlap_counts if c >= 2),
        },
        "metrics": {
            "precision": _round4(prec),
            "recall": _round4(rec),
            "f1": _round4(f1),
            "ci_95": ci_95,
            "mean_iou": _round4(mean_iou),
            "median_iou": _round4(median_iou),
            "entry_lead_lag_min": _round2(mean_entry_lag_s / 60.0) if mean_entry_lag_s is not None else None,
            "exit_lag_min": _round2(mean_exit_lag_s / 60.0) if mean_exit_lag_s is not None else None,
            "mean_entry_lead_s": _round2(-mean_entry_lag_s) if mean_entry_lag_s is not None else None,
            "mean_exit_lag_s": _round2(mean_exit_lag_s) if mean_exit_lag_s is not None else None,
            "median_entry_lead_s": _round2(median_entry_lead_s),
            "median_exit_lag_s": _round2(median_exit_lag_s),
            "false_alarms_raw": fp,
            "false_alarms_per_day": _round3(fp / span_days),
        },
        "lag_sign_conventions": LAG_SIGN_CONVENTIONS,
        "ground_truth_scope": GROUND_TRUTH_SCOPE,
        "matched_pairs": matched_pairs,
        "missed_passes": missed_passes,
        "false_alarms": false_alarms,
    }


def score_spacedos_intervals_files(
    reference_path: Path,
    prediction_path: Path,
    *,
    window_start_utc: Optional[str] = None,
    window_end_utc: Optional[str] = None,
    observed_days: Optional[float] = None,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_SEED,
    expected_model_id: Optional[str] = None,
) -> Dict[str, Any]:
    return score_spacedos_intervals_text(
        reference_path.read_text(encoding="utf-8-sig"),
        prediction_path.read_text(encoding="utf-8-sig"),
        window_start_utc=window_start_utc,
        window_end_utc=window_end_utc,
        observed_days=observed_days,
        bootstrap_resamples=bootstrap_resamples,
        seed=seed,
        expected_model_id=expected_model_id,
    )


def format_interval_score_summary(report: Dict[str, Any]) -> str:
    """Format a compact CLI summary table for direct interval-vs-interval scoring."""
    c = report["counts"]
    m = report["metrics"]
    w = report["window"]
    model_str = ", ".join(report.get("model_ids") or ["prediction"])
    mel = f"{m['median_entry_lead_s']:+.1f}s" if m["median_entry_lead_s"] is not None else "N/A"
    mxl = f"{m['median_exit_lag_s']:+.1f}s" if m["median_exit_lag_s"] is not None else "N/A"
    me = f"{m['entry_lead_lag_min']:+.2f}m" if m["entry_lead_lag_min"] is not None else "N/A"
    mx = f"{m['exit_lag_min']:+.2f}m" if m["exit_lag_min"] is not None else "N/A"
    iou = f"{m['mean_iou']:.3f}" if m["mean_iou"] is not None else "N/A"
    ci = m["ci_95"]["f1"]
    lines = [
        f"SPACEDOS Direct Interval Scoring (v{report['schema_version']} | model={model_str})",
        f"Reference ({report['reference_schema']}): {c['reference_passes']} passes | Prediction ({report['prediction_schema']}): {c['predicted_intervals']} intervals | Span: {w['observed_days']:.2f}d",
        f"Event F1: {m['f1']:.4f} (95% CI [{ci[0]:.3f}, {ci[1]:.3f}]) | Precision: {m['precision']:.4f} | Recall: {m['recall']:.4f} | Mean IoU: {iou}",
        f"Counts  : TP={c['tp']} | FP(FA)={c['fp']} ({m['false_alarms_per_day']:.2f}/d) | FN(missed)={c['fn']} | Splits={c['split_reference_passes']} | Merges={c['merged_prediction_intervals']}",
        f"Timing  : Med Entry Lead={mel} (pos=earlier) | Med Exit Lag={mxl} (pos=late) | Mean Entry={me} | Mean Exit={mx}",
    ]
    return "\n".join(lines) + "\n"


def format_cli_summary(payload: Dict[str, Any], rule: Optional[str] = None) -> str:
    """Format a compact CLI summary showing lag-parity sign conventions and raw FA counts."""
    resolved_rule = rule or payload["summary"].get("default_rule", DEFAULT_RULE)
    rule_obj = payload["rules"][resolved_rule]
    params = rule_obj["parameters"]
    preset_label = params.get("preset_label", resolved_rule)
    lines = [
        f"LEO SAA/GCR Pass-Level Summary (v{payload['schema_version']} | rule={resolved_rule} | {preset_label})",
        f"Ground-Truth Scope ({GROUND_TRUTH_SCOPE['ruling_ref']}): {GROUND_TRUTH_SCOPE['official_reference_window']} "
        f"(train {GROUND_TRUTH_SCOPE['train_window']}, held-out test {GROUND_TRUTH_SCOPE['held_out_test_window']})",
        "Sign Conventions:",
        f"  - entry_lead_lag_min : {LAG_SIGN_CONVENTIONS['entry_lead_lag_min']}",
        f"  - exit_lag_min       : {LAG_SIGN_CONVENTIONS['exit_lag_min']}",
        f"  - median_entry_lead_s: {LAG_SIGN_CONVENTIONS['median_entry_lead_s']}",
        f"  - median_exit_lag_s  : {LAG_SIGN_CONVENTIONS['median_exit_lag_s']}",
        "Detector               |   F1  | Mean Entry (m) | Med Entry Lead (s) | Mean Exit (m) | Med Exit Lag (s) | FA (raw / day) | Dose %",
        "-----------------------+-------+----------------+--------------------+---------------+------------------+----------------+-------",
    ]
    for det_key in ("nasa_flag", "model_a", "model_b", "hybrid"):
        s = rule_obj["scoreboard"][det_key]
        me = f"{s['entry_lead_lag_min']:+.2f}" if s["entry_lead_lag_min"] is not None else "N/A"
        mel = f"{s['median_entry_lead_s']:+.1f}" if s["median_entry_lead_s"] is not None else "N/A"
        mx = f"{s['exit_lag_min']:+.2f}" if s["exit_lag_min"] is not None else "N/A"
        mxl = f"{s['median_exit_lag_s']:+.1f}" if s["median_exit_lag_s"] is not None else "N/A"
        fa_str = f"{s['false_alarms_raw']} ({s['false_alarms_per_day']:.2f}/d)"
        lines.append(
            f"{s['label']:<22} | {s['f1']:.3f} | {me:>14} | {mel:>18} | {mx:>13} | {mxl:>16} | {fa_str:>14} | {s['saa_dose_fraction_pct']:5.1f}%"
        )
    return "\n".join(lines) + "\n"


def generate_illustrative_demo_rows() -> List[Dict[str, Any]]:
    """
    Generate a deterministic, clearly synthetic 12-pass LEO radiation dataset (1.000 day,
    0.5-min resolution) modeling SAA proton spikes (~75-78% of total dose), GCR background,
    NASA early-arm (~-0.7 min) + late-exit (~+4.5 min) + 3.0/day false alarms, Model A/B
    entry lag (+1.0-1.8 min), Model A boundary dip (distinguishing Merge vs. Hysteresis),
    1 intentionally missed human-label pass (PASS_08), and 1 boundary-divergence pass (PASS_11).

    STRICTLY SYNTHETIC DEMO DATA - NEVER EMPIRICAL RADLAB / SPACEDOS / ISS TELEMETRY.
    """
    # Pass specifications over 24h (1440 min = 1.000 day):
    # Each pass spans 20.0 min at 0.5 min cadence (41 samples).
    # Pass start times spaced so PASS_01 starts at 0.0 and PASS_12 ends at 1440.0 min.
    pass_specs = [
        # (pass_id, t0, kind, saa_start, saa_end, peak_flux, nasa_lead, nasa_tail, ma_lag, mb_lag, special)
        ("PASS_01", 0.0, "saa", 5.0, 13.0, 32.0, 0.5, 4.5, 1.5, 1.0, None),
        ("PASS_02", 129.0, "saa", 4.5, 13.5, 38.0, 1.0, 4.5, 1.5, 1.0, None),
        ("PASS_03", 258.0, "nasa_fa", 6.0, 11.5, 3.1, 0.0, 0.0, 0.0, 0.0, None),
        ("PASS_04", 387.0, "saa", 5.0, 13.5, 35.0, 0.5, 4.5, 2.0, 1.5, None),
        ("PASS_05", 516.0, "nasa_fa", 7.0, 12.0, 3.2, 0.0, 0.0, 0.0, 0.0, None),
        ("PASS_06", 645.0, "saa", 4.5, 14.0, 40.0, 1.0, 4.5, 1.5, 1.0, "ma_dip"),
        ("PASS_07", 774.0, "saa", 5.5, 13.0, 29.0, 0.5, 4.0, 2.0, 1.5, None),
        ("PASS_08", 903.0, "missed_human", 5.0, 13.0, 34.0, 0.5, 4.5, 1.5, 1.0, None),
        ("PASS_09", 1032.0, "saa", 4.5, 13.5, 39.0, 1.0, 4.5, 1.5, 1.0, None),
        ("PASS_10", 1161.0, "nasa_fa", 6.5, 11.5, 3.0, 0.0, 0.0, 0.0, 0.0, None),
        ("PASS_11", 1290.0, "saa", 4.5, 13.5, 36.0, 0.5, 4.5, 1.5, 1.0, "human_early_cut"),
        ("PASS_12", 1420.0, "quiet_gcr", 0.0, 0.0, 3.3, 0.0, 0.0, 0.0, 0.0, None),
    ]

    rows: List[Dict[str, Any]] = []
    for p_idx, (pid, t0, kind, s_start, s_end, peak, n_lead, n_tail, ma_lag, mb_lag, special) in enumerate(
        pass_specs
    ):
        center = 0.5 * (s_start + s_end)
        half_w = max(0.5 * (s_end - s_start), 1.0)
        for step in range(41):
            rel = step * 0.5
            t_min = t0 + rel
            # Deterministic smooth GCR modulation (~2.6 - 3.3) so SAA represents ~75-78% of total dose
            gcr = 2.85 + 0.32 * math.sin(0.37 * rel + p_idx * 1.1) + 0.14 * math.cos(0.71 * rel + p_idx)

            if kind in ("saa", "missed_human"):
                z = (rel - center) / (half_w * 0.62)
                saa_bump = peak * math.exp(-0.5 * z * z)
                # Asymmetric exit shoulder
                if rel > center:
                    saa_bump += 0.14 * peak * math.exp(-0.5 * ((rel - (s_end - 0.8)) / 1.1) ** 2)
                flux = gcr + saa_bump
                b_field = 37.5 - 16.5 * math.exp(-0.5 * ((rel - center) / (half_w * 0.88)) ** 2)
                l_shell = 2.65 - 1.32 * math.exp(-0.5 * ((rel - center) / (half_w * 0.92)) ** 2)

                human_end = (s_end - 3.0) if special == "human_early_cut" else s_end
                human_flag = 1 if (kind == "saa" and s_start <= rel <= human_end) else 0
                nasa_flag = 1 if ((s_start - n_lead) <= rel <= (s_end + n_tail)) else 0

                # Smooth continuous ML scores (0..1)
                ma_on_start = s_start + ma_lag
                ma_on_end = s_end + 0.5
                mb_on_start = s_start + mb_lag
                mb_on_end = s_end + 0.5

                if ma_on_start <= rel <= ma_on_end:
                    ma_score = 0.88 - 0.14 * abs((rel - center) / max(half_w, 1.0))
                elif (ma_on_start - 0.5) <= rel < ma_on_start:
                    ma_score = 0.42
                else:
                    ma_score = 0.08 + 0.05 * math.sin(rel + p_idx)

                # PASS_06: brief mid-pass sensor dip (0.40) + post-exit skirt flutter (0.55 after drop to 0.22)
                # Hysteresis stays ON through 0.40, exits cleanly at ma_on_end, and ignores 0.55 (<0.65).
                # Merge drops/re-merges across the 1.0-min gap into the 0.55 flutter!
                if special == "ma_dip":
                    if 8.5 <= rel <= 9.5:
                        ma_score = 0.40
                    elif abs(rel - (ma_on_end + 0.5)) < 1e-6:
                        ma_score = 0.22
                    elif (ma_on_end + 1.0) <= rel <= (ma_on_end + 1.5):
                        ma_score = 0.55

                if mb_on_start <= rel <= mb_on_end:
                    mb_score = 0.94 - 0.12 * abs((rel - center) / max(half_w, 1.0))
                elif (mb_on_start - 0.5) <= rel < mb_on_start:
                    mb_score = 0.44
                else:
                    mb_score = 0.05 + 0.03 * math.cos(rel + p_idx)

                # PASS_04: clean drop (0.20) then 0.54 skirt flutter for Model B -> Merge extends, Hysteresis ignores
                if pid == "PASS_04":
                    if abs(rel - (mb_on_end + 0.5)) < 1e-6:
                        mb_score = 0.20
                    elif (mb_on_end + 1.0) <= rel <= (mb_on_end + 1.5):
                        mb_score = 0.54
            elif kind == "nasa_fa":
                flux = gcr + 0.18 * math.exp(-0.5 * ((rel - center) / 2.2) ** 2)
                b_field = 29.8 - 2.6 * math.exp(-0.5 * ((rel - center) / 3.0) ** 2)
                l_shell = 1.92 - 0.18 * math.exp(-0.5 * ((rel - center) / 3.0) ** 2)
                human_flag = 0
                nasa_flag = 1 if (s_start <= rel <= s_end) else 0
                ma_score = 0.11 + 0.04 * math.sin(rel + p_idx)
                mb_score = 0.09 + 0.03 * math.cos(rel + p_idx)
            else:
                flux = gcr + 0.25 * math.sin(0.25 * rel)
                b_field = 43.2 + 1.4 * math.cos(0.2 * rel)
                l_shell = 3.35 + 0.25 * math.sin(0.18 * rel)
                human_flag = 0
                nasa_flag = 0
                ma_score = 0.06 + 0.02 * math.sin(rel)
                mb_score = 0.04 + 0.02 * math.cos(rel)

            rows.append(
                {
                    "pass_id": pid,
                    "time_min": _round4(t_min),
                    "flux": _round3(max(0.2, flux)),
                    "b_field": _round3(b_field),
                    "l_shell": _round3(l_shell),
                    "nasa_flag": int(nasa_flag),
                    "model_a": _round3(max(0.01, min(0.99, ma_score))),
                    "model_b": _round3(max(0.01, min(0.99, mb_score))),
                    "human_label": int(human_flag),
                }
            )
    return rows


def write_demo_csv(out_path: Path) -> None:
    rows = generate_illustrative_demo_rows()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "pass_id",
        "time_min",
        "flux",
        "b_field",
        "l_shell",
        "nasa_flag",
        "model_a",
        "model_b",
        "human_label",
    ]
    with out_path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Frozen pass-level evaluator (v1.3.0) for LEO Dosimetry SAA/GCR separation "
            "(NASA OSDR AWG Thread #3665), SPACEDOS Collaborative Model Comparison CSV exporter/validator, "
            "and direct interval scorer against pass_id,start_utc,end_utc reference marks."
        )
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=None,
        help="Path to LEO radiation pass CSV/TSV (`time_min` or `timestamp_utc`, `flux`, optional `b_field`, `l_shell`, `nasa_flag`, `model_a`, `model_b`, `human_label` or `martin_saa`, `pass_id`).",
    )
    parser.add_argument("--out", type=Path, default=None, help="Output JSON path (stdout if omitted).")
    parser.add_argument("--dataset-label", default=None, help="Human-readable dataset label.")
    parser.add_argument("--note", default=None, help="Provenance note.")
    parser.add_argument(
        "--rule",
        choices=("merge", "hysteresis"),
        default=DEFAULT_RULE,
        help="Primary evaluation rule: 'merge' (DEFAULT untuned 0.00 signed / 0.50 prob baseline) or 'hysteresis' (Exploratory, tuned on W1/W2).",
    )
    parser.add_argument(
        "--bootstrap",
        type=int,
        default=DEFAULT_BOOTSTRAP_RESAMPLES,
        help="Number of pass-level bootstrap resamples (default: 1000).",
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="Deterministic RNG seed (default: 42).")
    parser.add_argument(
        "--score-mode",
        choices=("auto", "probability", "signed"),
        default="auto",
        help="Detector score scale: 'auto' detects raw signed SVM scores outside [0, 1], else [0, 1] probabilities.",
    )
    parser.add_argument(
        "--hyst-enter",
        type=float,
        default=None,
        help="Override Hysteresis enter threshold (Exploratory preset default: 0.65 probability / +0.20 signed).",
    )
    parser.add_argument(
        "--hyst-exit",
        type=float,
        default=None,
        help="Override Hysteresis exit threshold (Exploratory preset default: 0.35 probability / -0.10 signed).",
    )
    parser.add_argument(
        "--merge-threshold",
        type=float,
        default=None,
        help="Override untuned baseline Merge threshold (default: 0.50 probability / 0.00 signed).",
    )
    parser.add_argument(
        "--merge-gap-min",
        type=float,
        default=DEFAULT_MERGE_GAP_MIN,
        help="Max gap (min) to bridge in Merge rule (default: 2.0).",
    )
    parser.add_argument(
        "--min-duration-min",
        type=float,
        default=DEFAULT_MIN_DURATION_MIN,
        help="Minimum event duration in minutes (default: 1.0).",
    )
    parser.add_argument(
        "--export-spacedos-csv",
        type=Path,
        default=None,
        help="Export predicted SAA intervals to a SPACEDOS Participant Brief CSV (model_id,start_utc,end_utc).",
    )
    parser.add_argument(
        "--spacedos-detector",
        choices=("hybrid", "model_b", "model_a", "nasa_flag"),
        default="hybrid",
        help="Detector whose intervals are exported with --export-spacedos-csv (default: hybrid).",
    )
    parser.add_argument(
        "--model-id",
        default=None,
        help="Model identifier written to model_id column when exporting SPACEDOS CSV (default: gasman_<detector>_<rule>).",
    )
    parser.add_argument(
        "--origin-utc",
        default=None,
        help="Optional ISO 8601 UTC anchor ending in 'Z' when exporting intervals from relative time_min inputs.",
    )
    parser.add_argument(
        "--validate-spacedos-csv",
        type=Path,
        default=None,
        help="Validate an existing SPACEDOS interval CSV against the Dec 10, 2026 Participant Brief schema and print JSON report.",
    )
    parser.add_argument(
        "--expected-model-id",
        default=None,
        help="Optional expected model_id enforced by --validate-spacedos-csv or --score-intervals.",
    )
    parser.add_argument(
        "--reference-intervals",
        type=Path,
        default=None,
        help="Reference pass list CSV (`pass_id,start_utc,end_utc`, e.g. Martin's 209-pass file) for direct interval scoring.",
    )
    parser.add_argument(
        "--score-intervals",
        type=Path,
        default=None,
        help="Prediction interval CSV (`model_id,start_utc,end_utc`) to score directly against --reference-intervals.",
    )
    parser.add_argument(
        "--window-start-utc",
        default=None,
        help="Optional ISO 8601 UTC window start ending in 'Z' for --score-intervals (e.g. 2020-11-04T00:00:00Z).",
    )
    parser.add_argument(
        "--window-end-utc",
        default=None,
        help="Optional ISO 8601 UTC window end ending in 'Z' for --score-intervals (e.g. 2020-11-08T00:00:00Z).",
    )
    parser.add_argument(
        "--observed-days",
        type=float,
        default=None,
        help="Optional explicit active observed days denominator for FA/day in --score-intervals.",
    )
    parser.add_argument(
        "--print-summary",
        action="store_true",
        help="Print human-readable lag-parity and raw FA count table with sign conventions to stderr.",
    )
    parser.add_argument(
        "--generate-demo-csv",
        type=Path,
        default=None,
        help="Optional helper: write the illustrative synthetic 12-pass demo CSV to this path.",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.score_intervals is not None:
        if args.reference_intervals is None:
            parser.error("--score-intervals requires --reference-intervals (pass_id,start_utc,end_utc).")
        report = score_spacedos_intervals_files(
            args.reference_intervals,
            args.score_intervals,
            window_start_utc=args.window_start_utc,
            window_end_utc=args.window_end_utc,
            observed_days=args.observed_days,
            bootstrap_resamples=args.bootstrap,
            seed=args.seed,
            expected_model_id=args.expected_model_id,
        )
        if args.print_summary:
            sys.stderr.write(format_interval_score_summary(report))
        serialized = json.dumps(report, indent=2) + "\n"
        if args.out is not None:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(serialized, encoding="utf-8")
        else:
            sys.stdout.write(serialized)
        return 0

    if args.validate_spacedos_csv is not None:
        report = validate_spacedos_csv_file(
            args.validate_spacedos_csv,
            expected_model_id=args.expected_model_id,
        )
        sys.stdout.write(json.dumps(report, indent=2) + "\n")
        return 0 if report["valid"] else 1

    if args.generate_demo_csv is not None:
        write_demo_csv(args.generate_demo_csv)
        if args.input is None:
            return 0

    if args.input is None:
        parser.error(
            "--input is required unless --generate-demo-csv, --validate-spacedos-csv, or --score-intervals is specified."
        )

    payload = evaluate_leo_file(
        args.input,
        dataset_label=args.dataset_label,
        note=args.note,
        bootstrap_resamples=args.bootstrap,
        seed=args.seed,
        default_rule=args.rule,
        score_mode=args.score_mode,
        hysteresis_enter=args.hyst_enter,
        hysteresis_exit=args.hyst_exit,
        merge_threshold=args.merge_threshold,
        merge_gap_min=args.merge_gap_min,
        min_duration_min=args.min_duration_min,
    )

    if args.export_spacedos_csv is not None or args.reference_intervals is not None:
        model_id = args.model_id or f"gasman_{args.spacedos_detector}_{args.rule}"
        csv_text = export_spacedos_intervals_csv(
            payload,
            model_id=model_id,
            detector=args.spacedos_detector,
            rule=args.rule,
            origin_utc=args.origin_utc,
        )
        validation = validate_spacedos_csv_text(csv_text, expected_model_id=model_id)
        if not validation["valid"]:
            sys.stderr.write(f"Exported SPACEDOS CSV failed self-validation: {json.dumps(validation)}\n")
            return 1
        if args.export_spacedos_csv is not None:
            args.export_spacedos_csv.parent.mkdir(parents=True, exist_ok=True)
            args.export_spacedos_csv.write_text(csv_text, encoding="utf-8", newline="")
        if args.reference_intervals is not None:
            interval_score = score_spacedos_intervals_text(
                args.reference_intervals.read_text(encoding="utf-8-sig"),
                csv_text,
                window_start_utc=args.window_start_utc,
                window_end_utc=args.window_end_utc,
                observed_days=args.observed_days,
                bootstrap_resamples=args.bootstrap,
                seed=args.seed,
                expected_model_id=model_id,
            )
            payload["interval_scoring"] = interval_score
            if args.print_summary:
                sys.stderr.write(format_interval_score_summary(interval_score))

    if args.print_summary:
        sys.stderr.write(format_cli_summary(payload, rule=args.rule))

    serialized = json.dumps(payload, indent=2) + "\n"
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(serialized, encoding="utf-8")
    elif args.export_spacedos_csv is None:
        sys.stdout.write(serialized)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
