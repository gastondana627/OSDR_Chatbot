"""Unit tests for LEO Dosimetry SAA/GCR frozen pass-level evaluator (`scripts/leo_saa_eval.py`)."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import leo_saa_eval as evaluator  # noqa: E402

DEMO_CSV = REPO_ROOT / "scripts" / "sample_data" / "leo_saa_gcr_demo_passes.csv"


def _assert_valid_eval_schema(payload: dict) -> None:
    assert set(payload.keys()) == {"schema_version", "summary", "rules", "pass_traces", "provenance"}
    assert payload["summary"]["total_passes"] >= 1
    assert set(payload["rules"].keys()) == {"hysteresis", "merge"}

    for rule_name in ("hysteresis", "merge"):
        rule_obj = payload["rules"][rule_name]
        assert set(rule_obj["scoreboard"].keys()) == {"nasa_flag", "model_a", "model_b", "hybrid"}
        for det_key, stats in rule_obj["scoreboard"].items():
            assert 0.0 <= stats["precision"] <= 1.0
            assert 0.0 <= stats["recall"] <= 1.0
            assert 0.0 <= stats["f1"] <= 1.0
            ci_f1 = stats["ci_95"]["f1"]
            assert len(ci_f1) == 2 and 0.0 <= ci_f1[0] <= ci_f1[1] <= 1.0
            assert stats["false_alarms_per_day"] >= 0.0
            assert 0.0 <= stats["saa_dose_fraction_pct"] <= 100.0


def test_demo_csv_exists_and_evaluates_deterministically() -> None:
    assert DEMO_CSV.exists(), "Sample demo CSV must be present in scripts/sample_data/"
    run_a = evaluator.evaluate_leo_file(DEMO_CSV, bootstrap_resamples=400, seed=42)
    run_b = evaluator.evaluate_leo_file(DEMO_CSV, bootstrap_resamples=400, seed=42)
    _assert_valid_eval_schema(run_a)
    assert json.dumps(run_a, sort_keys=True) == json.dumps(run_b, sort_keys=True)
    assert run_a["summary"]["total_passes"] == 12


def test_hybrid_arm_and_confirm_beats_nasa_exit_tail_and_false_alarms() -> None:
    res = evaluator.evaluate_leo_file(DEMO_CSV, bootstrap_resamples=1000, seed=42)
    sb = res["rules"]["hysteresis"]["scoreboard"]

    nasa = sb["nasa_flag"]
    mb = sb["model_b"]
    hy = sb["hybrid"]

    # NASA provides early warning (< 0), long exit tail (~4.5 min), and multiple false alarms/day
    assert nasa["entry_lead_lag_min"] < -0.3
    assert nasa["exit_lag_min"] > 3.5
    assert nasa["false_alarms_per_day"] >= 3.0

    # Model B has positive entry lag (+1.0..+1.5 min) but clean exit and far fewer false alarms
    assert mb["entry_lead_lag_min"] > 0.5
    assert mb["exit_lag_min"] < nasa["exit_lag_min"] - 2.5

    # Hybrid inherits NASA's early warning (< 0) AND Model B's crisp exit + low false alarms!
    assert hy["entry_lead_lag_min"] < -0.3
    assert hy["exit_lag_min"] < nasa["exit_lag_min"] - 2.5
    assert hy["false_alarms_per_day"] < nasa["false_alarms_per_day"] - 2.0
    assert hy["f1"] > nasa["f1"]

    # Paired Delta F1 vs NASA Flag (95% pass-level bootstrap CI)
    assert nasa["delta_f1_vs_nasa"] is None
    for det_key in ("model_a", "model_b", "hybrid"):
        df = sb[det_key]["delta_f1_vs_nasa"]
        assert df is not None
        expected_delta = round(sb[det_key]["f1"] - nasa["f1"], 4)
        assert abs(df["delta"] - expected_delta) <= 2e-4
        lo, hi = df["ci_95"]
        assert lo <= df["delta"] <= hi
        assert df["significant"] is (lo > 0.0 or hi < 0.0)

    # Verify significance detection when NASA false alarm gap is strong across 24 passes (2x cohort)
    base_rows = evaluator.generate_illustrative_demo_rows()
    doubled_rows = list(base_rows)
    for r in base_rows:
        cloned = dict(r)
        cloned["pass_id"] = f"{r['pass_id']}_B"
        cloned["time_min"] = r["time_min"] + 1500.0
        doubled_rows.append(cloned)
    res_24 = evaluator.evaluate_leo_rows(doubled_rows, bootstrap_resamples=1000, seed=42)
    hy_df_24 = res_24["rules"]["hysteresis"]["scoreboard"]["hybrid"]["delta_f1_vs_nasa"]
    assert hy_df_24["ci_95"][0] > 0.0
    assert hy_df_24["significant"] is True

    # Realistic SAA dose fraction (~70% - 85% of total mission dose)
    assert 68.0 <= hy["saa_dose_fraction_pct"] <= 85.0


def test_merge_vs_hysteresis_boundary_differences() -> None:
    res = evaluator.evaluate_leo_file(DEMO_CSV, bootstrap_resamples=300, seed=42)
    hyst_pass6 = next(p for p in res["rules"]["hysteresis"]["passes"] if p["pass_id"] == "PASS_06")
    merge_pass6 = next(p for p in res["rules"]["merge"]["passes"] if p["pass_id"] == "PASS_06")

    # On PASS_06, Model A has a post-exit 0.54 flutter inside merge_gap_min=2.0
    # Hysteresis (enter=0.65) ignores it; Merge (threshold=0.50, gap=2.0) extends the interval!
    assert merge_pass6["events"]["model_a"][0]["end"] > hyst_pass6["events"]["model_a"][0]["end"]

    # On PASS_04, Model B has a 0.53 skirt flutter so Merge extends Hybrid/Model B exit slightly vs Hysteresis
    hyst_pass4 = next(p for p in res["rules"]["hysteresis"]["passes"] if p["pass_id"] == "PASS_04")
    merge_pass4 = next(p for p in res["rules"]["merge"]["passes"] if p["pass_id"] == "PASS_04")
    assert merge_pass4["events"]["model_b"][0]["end"] > hyst_pass4["events"]["model_b"][0]["end"]


def test_automated_discrepancy_auditor_flags_missed_human_pass() -> None:
    res = evaluator.evaluate_leo_file(DEMO_CSV, bootstrap_resamples=300, seed=42)
    discrepancies = res["rules"]["hysteresis"]["discrepancies"]
    assert len(discrepancies) >= 2

    # Priority 1 must flag PASS_08 where 3/3 detectors fired and human_label was missing
    top = discrepancies[0]
    assert top["pass_id"] == "PASS_08"
    assert top["code"] == "MISSING_HUMAN_LABEL"
    assert top["severity"] == "high"
    assert top["detectors_active"] == 3
    assert isinstance(top["window_start"], (int, float))
    assert isinstance(top["window_end"], (int, float))
    assert top["window_end"] > top["window_start"]

    codes = {d["code"] for d in discrepancies}
    assert "BOUNDARY_DIVERGENCE" in codes
    assert "NASA_UNCONFIRMED_ARM" in codes


def test_hybrid_state_machine_disarms_unconfirmed_nasa_arm_and_respects_cooldown() -> None:
    times = [i * 0.5 for i in range(25)]  # 0.0 .. 12.0 min
    # Case 1: NASA flag turns ON without Model B -> silently disarms, 0 events emitted
    nasa_only = [1.0 if 2.0 <= t <= 6.0 else 0.0 for t in times]
    res_disarm = evaluator.run_hybrid_arm_and_confirm(
        times, nasa_only, [None] * len(times), [None] * len(times), []
    )
    assert res_disarm["events"] == []
    assert len(res_disarm["disarmed_arms"]) == 1

    # Case 2: NASA arms at 2.0, Model B confirms 3.0..6.0, NASA lingers until 10.5 -> 1 clean exit at 6.0, no re-arm!
    nasa_long = [1.0 if 2.0 <= t <= 10.5 else 0.0 for t in times]
    mb_events = [{"start": 3.0, "end": 6.0}]
    res_confirm = evaluator.run_hybrid_arm_and_confirm(
        times, nasa_long, [None] * len(times), [None] * len(times), mb_events
    )
    assert len(res_confirm["events"]) == 1
    ev = res_confirm["events"][0]
    assert ev["armed_start"] == 2.0
    assert ev["confirm_start"] == 3.0
    assert ev["end"] == 6.0
    assert res_confirm["disarmed_arms"] == []


def test_tsv_timestamp_utc_and_cli_execution(tmp_path: Path) -> None:
    tsv_path = tmp_path / "utc_passes.tsv"
    lines = ["pass_id\ttimestamp_utc\tflux\tnasa_flag\tmodel_a\tmodel_b\thuman_label"]
    for i in range(20):
        mm = i
        flag = 1 if 4 <= i <= 12 else 0
        flux = 40.0 if 5 <= i <= 11 else 1.8
        lines.append(f"ORB_01\t2025-01-01T00:{mm:02d}:00Z\t{flux}\t{flag}\t{0.9 if 6 <= i <= 11 else 0.1}\t{0.95 if 5 <= i <= 11 else 0.05}\t{1 if 5 <= i <= 11 else 0}")
    tsv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    out_json = tmp_path / "leo_eval_out.json"
    proc = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--input",
            str(tsv_path),
            "--bootstrap",
            "100",
            "--seed",
            "42",
            "--out",
            str(out_json),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert proc.returncode == 0
    parsed = json.loads(out_json.read_text(encoding="utf-8"))
    _assert_valid_eval_schema(parsed)
    assert parsed["rules"]["hysteresis"]["scoreboard"]["hybrid"]["f1"] == 1.0


def test_signed_ocsvm_autodetect_thresholds_and_hysteresis_noise_suppression(tmp_path: Path) -> None:
    """v1.1: Raw signed One-Class SVM (-decision_function) auto-detects signed mode (+0.20/-0.10, merge 0.0)."""
    csv_path = tmp_path / "signed_svm_passes.csv"
    lines = ["pass_id,timestamp_utc,flux,b_field,l_shell,nasa_flag,model_a,model_b,human_label"]
    # PASS_01: true SAA pass with signed scores (-1.4 normal -> +2.1 SAA) + NASA early arm & exit tail
    for i in range(30):
        t = f"2020-11-04T00:{i:02d}:00Z"
        in_hum = 10 <= i <= 18
        in_nasa = 8 <= i <= 23
        in_ml = 11 <= i <= 18
        b_nt = 20500.0 if in_nasa else 36000.0
        l_val = 1.45 if in_nasa else 3.8
        flux = 12.5 if in_hum else 0.14
        ma = 1.95 if in_ml else -1.35
        mb = 2.15 if in_ml else -1.40
        lines.append(f"PASS_01,{t},{flux},{b_nt},{l_val},{int(in_nasa)},{ma},{mb},{int(in_hum)}")

    # PASS_02: quiet GCR pass with a brief +0.08 signed noise bump (>= 0.0 merge, < 0.20 hyst enter)
    for i in range(30):
        t = f"2020-11-04T02:{i:02d}:00Z"
        bump = 12 <= i <= 15
        ma = 0.08 if bump else -1.45
        mb = 0.09 if bump else -1.50
        lines.append(f"PASS_02,{t},0.16,38500.0,3.9,0,{ma},{mb},0")

    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    res = evaluator.evaluate_leo_file(csv_path, bootstrap_resamples=200, seed=42)
    _assert_valid_eval_schema(res)
    assert res["schema_version"] == "1.3.0"
    assert res["summary"]["default_rule"] == "merge"
    assert res["summary"]["score_mode"] == "signed"
    assert res["summary"]["detected_score_mode"] == "signed"
    assert res["summary"]["b_field_unit"] == "nT"
    assert res["summary"]["b_field_normalized_to_ut"] is True
    assert res["summary"]["nasa_box_diagnostics"]["nasa_flag_strict_agreement_pct"] == 100.0

    # Active thresholds match signed defaults
    assert res["rules"]["hysteresis"]["parameters"]["enter_threshold"] == 0.2
    assert res["rules"]["hysteresis"]["parameters"]["exit_threshold"] == -0.1
    assert res["rules"]["merge"]["parameters"]["threshold"] == 0.0

    # Hysteresis (+0.20/-0.10) suppresses the +0.09 GCR noise spike -> 0 FP, F1=1.0
    # Merge (0.00) catches the +0.09 bump as 1 FP!
    hyst_hy = res["rules"]["hysteresis"]["scoreboard"]["hybrid"]
    merge_hy = res["rules"]["merge"]["scoreboard"]["hybrid"]
    assert hyst_hy["tp"] == 1 and hyst_hy["fp"] == 0 and hyst_hy["f1"] == 1.0
    assert hyst_hy["entry_lead_lag_min"] == -2.0  # Exact NASA arm (2 min early), not premature B<=27.5 arm!
    assert hyst_hy["exit_lag_min"] == 0.0
    assert merge_hy["fp"] == 1 and merge_hy["f1"] < hyst_hy["f1"]

    # Custom CLI threshold override test
    out_json = tmp_path / "custom_signed.json"
    subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--input",
            str(csv_path),
            "--score-mode",
            "signed",
            "--hyst-enter",
            "0.05",
            "--hyst-exit",
            "-0.05",
            "--merge-threshold",
            "0.25",
            "--bootstrap",
            "100",
            "--out",
            str(out_json),
        ],
        check=True,
    )
    custom = json.loads(out_json.read_text(encoding="utf-8"))
    assert custom["rules"]["hysteresis"]["parameters"]["enter_threshold"] == 0.05
    assert custom["rules"]["hysteresis"]["scoreboard"]["hybrid"]["fp"] == 1
    assert custom["rules"]["merge"]["parameters"]["threshold"] == 0.25
    assert custom["rules"]["merge"]["scoreboard"]["hybrid"]["fp"] == 0


def test_nt_fallback_off_box_high_flux_and_spacedos_gap_handling(tmp_path: Path) -> None:
    """v1.1: nT NASA box fallback, OFF_BOX_HIGH_FLUX discrepancy, multi-day outage gap, and SPACEDOS UTC/SAA."""
    # 1. nT units without nasa_flag + an off-box high-flux pass + 3-day telemetry gap
    csv_path = tmp_path / "nt_offbox_gap.csv"
    lines = ["pass_id,timestamp_utc,flux,b_field,l_shell,model_a,model_b,human_label"]
    # PASS_01: normal SAA inside verified NASA box (21,500 nT < 23,000 nT, L=1.6 < 3.0)
    for i in range(20):
        t = f"2020-11-27T00:{i:02d}:00Z"
        saa = 6 <= i <= 12
        lines.append(
            f"PASS_01,{t},{8.5 if saa else 0.15},{21500.0 if saa else 39000.0},{1.6 if saa else 3.9},{1.8 if saa else -1.2},{2.0 if saa else -1.3},{int(saa)}"
        )
    # PASS_02 (after a 3-day telemetry outage): high-flux event OUTSIDE tolerant NASA box (34,000 nT, L=4.2)
    for i in range(20):
        t = f"2020-11-30T06:{i:02d}:00Z"
        spike = 6 <= i <= 12
        lines.append(
            f"PASS_02,{t},{11.2 if spike else 0.14},34000.0,4.2,{1.6 if spike else -1.1},{1.7 if spike else -1.2},{int(spike)}"
        )
    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    res = evaluator.evaluate_leo_file(csv_path, bootstrap_resamples=100, seed=42)
    assert res["summary"]["b_field_unit"] == "nT"
    assert res["summary"]["b_field_normalized_to_ut"] is True
    assert res["summary"]["outage_gap_count"] == 1
    assert res["summary"]["duration_days"] > 3.0
    assert res["summary"]["observed_days"] < 0.5
    assert res["summary"]["nasa_box_diagnostics"]["nasa_flag_strict_agreement_pct"] == 100.0
    codes = {d["pass_id"]: d["code"] for d in res["rules"]["hysteresis"]["discrepancies"]}
    assert codes.get("PASS_02") == "OFF_BOX_HIGH_FLUX"

    # 2. Raw SPACEDOS slice compatibility (space-separated UTC + SAA label, no b_field/l_shell/models)
    spacedos_path = tmp_path / "spacedos_slice.csv"
    sp_lines = ["UTC,ddsi,flux,SAA"]
    for i in range(20):
        saa = 1 if 6 <= i <= 12 else 0
        sp_lines.append(f"2020-11-04 00:{i:02d}:05.123456+00:00,0.01,{9.2 if saa else 0.12},{saa}")
    spacedos_path.write_text("\n".join(sp_lines) + "\n", encoding="utf-8")
    sp_res = evaluator.evaluate_leo_file(spacedos_path, bootstrap_resamples=50, seed=42)
    _assert_valid_eval_schema(sp_res)
    assert sp_res["summary"]["total_samples"] == 20
    assert sp_res["rules"]["hysteresis"]["passes"][0]["has_human_saa"] is True


def test_v12_lag_parity_sign_conventions_raw_fa_and_martin_dec8_defaults(tmp_path: Path) -> None:
    """v1.2: median_entry_lead_s/median_exit_lag_s sign parity (#248), raw FA (#249), and 0.00 default vs Exploratory Hysteresis."""
    csv_path = tmp_path / "skewed_lags_signed.csv"
    lines = ["pass_id,timestamp_utc,flux,b_field,l_shell,nasa_flag,model_a,model_b,human_label"]
    # 3 SAA passes with asymmetric lags so median != mean:
    #   PASS_01: human [10, 18], nasa [9, 20] (entry -1m => lead +60s, exit +2m => +120s), mb [11, 18] (entry +1m => lead -60s)
    #   PASS_02: human [10, 18], nasa [9, 20] (entry -1m => lead +60s, exit +2m => +120s), mb [11, 19] (entry +1m => lead -60s, exit +1m => +60s)
    #   PASS_03: human [10, 18], nasa [5, 26] (entry -5m => lead +300s, exit +8m => +480s), mb [14, 21] (entry +4m => lead -240s, exit +3m => +180s)
    #   PASS_04: NASA-only false alarm (raw FA = 1 for nasa_flag, 0 for hybrid)
    specs = [
        ("PASS_01", 0, (10, 18), (9, 20), (11, 18)),
        ("PASS_02", 2, (10, 18), (9, 20), (11, 19)),
        ("PASS_03", 4, (10, 18), (5, 26), (14, 21)),
        ("PASS_04", 6, None, (8, 13), None),
    ]
    for pid, hr, hum_rng, nasa_rng, ml_rng in specs:
        for i in range(30):
            ts = f"2020-11-04T{hr:02d}:{i:02d}:00Z"
            in_h = hum_rng is not None and hum_rng[0] <= i <= hum_rng[1]
            in_n = nasa_rng is not None and nasa_rng[0] <= i <= nasa_rng[1]
            in_m = ml_rng is not None and ml_rng[0] <= i <= ml_rng[1]
            b_nt = 21000.0 if in_n else 37000.0
            l_val = 1.5 if in_n else 3.8
            flux = 10.0 if in_h else 0.15
            sc = 1.5 if in_m else -1.2
            lines.append(f"{pid},{ts},{flux},{b_nt},{l_val},{int(in_n)},{sc},{sc},{int(in_h)}")
    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    res = evaluator.evaluate_leo_file(csv_path, bootstrap_resamples=100, seed=42)
    assert res["schema_version"] == "1.3.0"
    assert res["summary"]["default_rule"] == "merge"
    assert res["summary"]["origin_utc"] == "2020-11-04T00:00:00Z"
    assert "15 Oct - 7 Nov 2020" in res["summary"]["ground_truth_scope"]["official_reference_window"]
    assert "PASS_26" in res["summary"]["ground_truth_scope"]["retired_non_ground_truth"]
    assert "positive = earlier" in res["summary"]["lag_sign_conventions"]["median_entry_lead_s"]

    # Untuned 0.00 baseline vs Exploratory Hysteresis badges
    assert res["rules"]["merge"]["parameters"]["threshold"] == 0.0
    assert res["rules"]["merge"]["parameters"]["is_exploratory"] is False
    assert "0.00 Baseline" in res["rules"]["merge"]["parameters"]["preset_label"]
    assert res["rules"]["hysteresis"]["parameters"]["enter_threshold"] == 0.2
    assert res["rules"]["hysteresis"]["parameters"]["exit_threshold"] == -0.1
    assert res["rules"]["hysteresis"]["parameters"]["is_exploratory"] is True
    assert res["rules"]["hysteresis"]["parameters"]["preset_label"] == "Exploratory (tuned on W1/W2)"

    sb = res["rules"]["merge"]["scoreboard"]
    nasa = sb["nasa_flag"]
    mb = sb["model_b"]
    hy = sb["hybrid"]

    # NASA entry lags = [-1, -1, -5] min => mean = -2.333m, median lead = +60.0s (positive = earlier!)
    # NASA exit lags  = [+2, +2, +8] min => mean = +4.000m, median exit = +120.0s (positive = late!)
    assert abs(nasa["entry_lead_lag_min"] - (-7.0 / 3.0)) < 0.01
    assert nasa["median_entry_lead_s"] == 60.0
    assert nasa["exit_lag_min"] == 4.0
    assert nasa["median_exit_lag_s"] == 120.0
    assert nasa["false_alarms_raw"] == 1 and nasa["fp"] == 1

    # Model B entry lags = [+1, +1, +4] min => mean = +2.000m, median lead = -60.0s (late => negative lead!)
    # Model B exit lags  = [0, +1, +3] min => median exit = +60.0s
    assert mb["entry_lead_lag_min"] == 2.0
    assert mb["median_entry_lead_s"] == -60.0
    assert mb["median_exit_lag_s"] == 60.0
    assert mb["false_alarms_raw"] == 0

    # Hybrid inherits NASA early arm (+60s median lead), Model B clean exit (+60s median exit), 0 raw FA
    assert hy["median_entry_lead_s"] == 60.0
    assert hy["median_exit_lag_s"] == 60.0
    assert hy["false_alarms_raw"] == 0

    # CLI --print-summary outputs sign conventions and raw FA counts
    summary_text = evaluator.format_cli_summary(res)
    assert "median_entry_lead_s" in summary_text
    assert "positive = earlier" in summary_text
    assert "1 (" in summary_text


def test_v12_spacedos_csv_exporter_and_validator_edge_cases(tmp_path: Path) -> None:
    """v1.2: SPACEDOS Dec 10 Brief CSV exporter & validator covering all schema violation edge cases."""
    # 1. Round-trip export from timestamped telemetry via CLI + standalone CLI validator
    telemetry_csv = tmp_path / "spacedos_telemetry.csv"
    lines = ["pass_id,timestamp_utc,flux,b_field,l_shell,nasa_flag,model_a,model_b,human_label"]
    for p_idx, hr in enumerate([5, 7], start=1):
        for i in range(25):
            ts = f"2020-11-04T{hr:02d}:{i:02d}:00Z"
            saa = 6 <= i <= 14
            lines.append(
                f"P{p_idx},{ts},{11.0 if saa else 0.12},{20500.0 if saa else 36000.0},{1.5 if saa else 3.8},{int(saa)},{1.6 if saa else -1.2},{1.8 if saa else -1.3},{int(saa)}"
            )
    telemetry_csv.write_text("\n".join(lines) + "\n", encoding="utf-8")

    exported_csv = tmp_path / "gasman_hybrid.csv"
    out_json = tmp_path / "eval_out.json"
    proc_exp = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--input",
            str(telemetry_csv),
            "--rule",
            "merge",
            "--bootstrap",
            "50",
            "--export-spacedos-csv",
            str(exported_csv),
            "--spacedos-detector",
            "hybrid",
            "--model-id",
            "gasman_ocsvm_hybrid_000",
            "--out",
            str(out_json),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert proc_exp.returncode == 0
    exported_text = exported_csv.read_text(encoding="utf-8")
    exported_lines = exported_text.strip().splitlines()
    assert exported_lines[0] == "model_id,start_utc,end_utc"
    assert exported_lines[1] == "gasman_ocsvm_hybrid_000,2020-11-04T05:06:00Z,2020-11-04T05:14:00Z"
    assert exported_lines[2] == "gasman_ocsvm_hybrid_000,2020-11-04T07:06:00Z,2020-11-04T07:14:00Z"

    proc_val = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--validate-spacedos-csv",
            str(exported_csv),
            "--expected-model-id",
            "gasman_ocsvm_hybrid_000",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    val_report = json.loads(proc_val.stdout)
    assert val_report["valid"] is True
    assert val_report["row_count"] == 2
    assert val_report["model_ids"] == ["gasman_ocsvm_hybrid_000"]

    # 2. Half-open [start, end) touching boundary MUST PASS (next.start_utc == prev.end_utc)
    touching_csv = (
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T05:00:00Z,2020-11-04T05:10:00Z\n"
        "m1,2020-11-04T05:10:00Z,2020-11-04T05:20:00Z\n"
    )
    assert evaluator.validate_spacedos_csv_text(touching_csv, expected_model_id="m1")["valid"] is True

    # 3. Wrong header
    bad_hdr = evaluator.validate_spacedos_csv_text("model,start,end\nm1,2020-11-04T05:00:00Z,2020-11-04T05:10:00Z\n")
    assert bad_hdr["valid"] is False
    assert any(e["code"] == "INVALID_HEADER" for e in bad_hdr["errors"])

    # 4. Missing 'Z' / +00:00 / space separator / invalid calendar date
    bad_ts = evaluator.validate_spacedos_csv_text(
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T05:00:00,2020-11-04T05:10:00+00:00\n"
        "m1,2020-02-30T06:00:00Z,2020-11-04 06:10:00Z\n"
    )
    assert bad_ts["valid"] is False
    assert sum(1 for e in bad_ts["errors"] if e["code"] == "INVALID_TIMESTAMP") == 4

    # 5. Unsorted rows
    unsorted = evaluator.validate_spacedos_csv_text(
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T07:00:00Z,2020-11-04T07:10:00Z\n"
        "m1,2020-11-04T05:00:00Z,2020-11-04T05:10:00Z\n"
    )
    assert unsorted["valid"] is False
    assert any(e["code"] == "UNSORTED_INTERVALS" for e in unsorted["errors"])

    # 6. Zero and negative duration
    bad_dur = evaluator.validate_spacedos_csv_text(
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T05:00:00Z,2020-11-04T05:00:00Z\n"
        "m1,2020-11-04T06:10:00Z,2020-11-04T06:05:00Z\n"
    )
    assert bad_dur["valid"] is False
    assert sum(1 for e in bad_dur["errors"] if e["code"] == "NON_POSITIVE_DURATION") == 2

    # 7. Overlapping intervals (both direct 1s overlap and non-adjacent overlap with longer prior interval)
    overlapping = evaluator.validate_spacedos_csv_text(
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T05:00:00Z,2020-11-04T05:20:00Z\n"
        "m1,2020-11-04T05:10:00Z,2020-11-04T05:15:00Z\n"
        "m1,2020-11-04T05:18:00Z,2020-11-04T05:25:00Z\n"
    )
    assert overlapping["valid"] is False
    assert sum(1 for e in overlapping["errors"] if e["code"] == "OVERLAPPING_INTERVALS") == 2

    # 8. Mismatched / inconsistent model_id and CLI non-zero exit code
    bad_mid_path = tmp_path / "bad_mid.csv"
    bad_mid_path.write_text(
        "model_id,start_utc,end_utc\n"
        "m1,2020-11-04T05:00:00Z,2020-11-04T05:10:00Z\n"
        "m2,2020-11-04T06:00:00Z,2020-11-04T06:10:00Z\n",
        encoding="utf-8",
    )
    mid_rep = evaluator.validate_spacedos_csv_file(bad_mid_path, expected_model_id="m1")
    assert mid_rep["valid"] is False
    assert any(e["code"] == "INCONSISTENT_MODEL_ID" for e in mid_rep["errors"])
    assert any(e["code"] == "MODEL_ID_MISMATCH" for e in mid_rep["errors"])

    proc_fail = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--validate-spacedos-csv",
            str(bad_mid_path),
            "--expected-model-id",
            "m1",
        ],
        capture_output=True,
        text=True,
    )
    assert proc_fail.returncode == 1


def test_v13_martin_saa_autodetect_quiet_split_and_direct_interval_scoring(tmp_path: Path) -> None:
    """v1.3: Auto-detect martin_saa, preserve active passes across 92-min cuts, and score directly vs pass_id,start_utc,end_utc."""
    # 1. Continuous timeseries without pass_id where a martin_saa==1 pass straddles t=92.0 min!
    ts_path = tmp_path / "martin_ts.csv"
    lines = ["timestamp_utc,flux,b_field,l_shell,martin_saa"]
    base_epoch = evaluator.parse_spacedos_utc_iso_z("2020-11-04T00:00:00Z").timestamp()
    for m in range(120):
        ts = evaluator.format_utc_iso_z(base_epoch + m * 60.0)
        in_saa = 88 <= m <= 96  # straddles 92.0-minute boundary!
        b_ut = 20.5 if in_saa else 36.0
        l_val = 1.45 if in_saa else 3.8
        flux = 4.5 if in_saa else 0.08
        lines.append(f"{ts},{flux},{b_ut},{l_val},{int(in_saa)}")
    ts_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    payload = evaluator.evaluate_leo_file(ts_path, bootstrap_resamples=100, seed=42)
    assert payload["schema_version"] == "1.3.0"
    human_csv = evaluator.export_spacedos_intervals_csv(
        payload, model_id="martin_saa_check", detector="human", rule="merge"
    )
    human_rows = [l for l in human_csv.strip().splitlines()[1:] if l.strip()]
    assert len(human_rows) == 1, f"Active SAA pass straddling 92-min cut must stay intact (got {human_rows})"
    assert human_rows[0] == "martin_saa_check,2020-11-04T01:28:00Z,2020-11-04T01:36:00Z"

    # 2. Direct interval scoring against pass_id,start_utc,end_utc (TP, FP, FN, lag parity, splits, window filter)
    ref_csv = (
        "pass_id,start_utc,end_utc\n"
        "1,2020-11-03T10:00:00Z,2020-11-03T10:10:00Z\n"
        "2,2020-11-04T01:28:00Z,2020-11-04T01:36:00Z\n"
        "3,2020-11-04T05:00:00Z,2020-11-04T05:10:00Z\n"
        "4,2020-11-04T08:00:00Z,2020-11-04T08:10:00Z\n"
    )
    pred_csv = (
        "model_id,start_utc,end_utc\n"
        "svm_bl,2020-11-03T09:59:30Z,2020-11-03T10:11:00Z\n"
        "svm_bl,2020-11-04T01:27:00Z,2020-11-04T01:37:00Z\n"
        "svm_bl,2020-11-04T05:01:00Z,2020-11-04T05:04:00Z\n"
        "svm_bl,2020-11-04T05:05:00Z,2020-11-04T05:11:00Z\n"
        "svm_bl,2020-11-04T12:00:00Z,2020-11-04T12:08:00Z\n"
    )
    ref_path = tmp_path / "ref_marks.csv"
    pred_path = tmp_path / "pred_intervals.csv"
    ref_path.write_text(ref_csv, encoding="utf-8")
    pred_path.write_text(pred_csv, encoding="utf-8")

    # Full span: 4 ref passes, 5 pred intervals -> pass 1,2,3 matched (pass 3 split across 2 preds -> 1 FP), pass 4 missed (FN=1), 12:00 FA (FP=2)
    full_rep = evaluator.score_spacedos_intervals_files(ref_path, pred_path, bootstrap_resamples=200, seed=42)
    assert full_rep["counts"]["reference_passes"] == 4
    assert full_rep["counts"]["predicted_intervals"] == 5
    assert full_rep["counts"]["tp"] == 3
    assert full_rep["counts"]["fp"] == 2
    assert full_rep["counts"]["fn"] == 1
    assert full_rep["counts"]["split_reference_passes"] == 1
    assert full_rep["counts"]["merged_prediction_intervals"] == 0
    assert full_rep["metrics"]["false_alarms_raw"] == 2
    assert len(full_rep["missed_passes"]) == 1 and full_rep["missed_passes"][0]["pass_id"] == "4"

    # Held-out test window filter (4 - 7 Nov 2020) excludes pass 1 (3 Nov)
    out_score = tmp_path / "score_nov4.json"
    proc = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "scripts" / "leo_saa_eval.py"),
            "--reference-intervals",
            str(ref_path),
            "--score-intervals",
            str(pred_path),
            "--window-start-utc",
            "2020-11-04T00:00:00Z",
            "--window-end-utc",
            "2020-11-08T00:00:00Z",
            "--print-summary",
            "--out",
            str(out_score),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert proc.returncode == 0
    assert "SPACEDOS Direct Interval Scoring (v1.3.0" in proc.stderr
    nov4_rep = json.loads(out_score.read_text(encoding="utf-8"))
    assert nov4_rep["counts"]["reference_passes"] == 3
    assert nov4_rep["counts"]["tp"] == 2
    assert nov4_rep["window"]["observed_days"] == 4.0


def test_v12_zero_em_or_en_dashes_in_leo_code_and_ui() -> None:
    """Enforce zero em-dashes and zero en-dashes across LEO v1.2 evaluator, parity util, and Explorer UI."""
    targets = [
        REPO_ROOT / "scripts" / "leo_saa_eval.py",
        REPO_ROOT / "src" / "utils" / "leoDosimetry.js",
        REPO_ROOT / "src" / "components" / "leo" / "LeoDosimetryExplorer.jsx",
    ]
    for path in targets:
        text = path.read_text(encoding="utf-8")
        assert "\u2014" not in text, f"Found em-dash in {path}"
        assert "\u2013" not in text, f"Found en-dash in {path}"
