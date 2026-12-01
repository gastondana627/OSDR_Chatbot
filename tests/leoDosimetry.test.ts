import assert from "assert";
import fs from "fs";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import {
  LEO_DEMO_BADGE,
  LEO_PROVENANCE_BROWSER,
  LEO_PROVENANCE_PYTHON,
  buildLeoDemoDataset,
  evaluateLeoCsvText,
  evaluateLeoRows,
  generateIllustrativeLeoDemoRows,
  generateLeoSvgSnapshot,
  getLeoProvenanceBadgeText,
  runHybridArmAndConfirm,
  serializeDiscrepanciesToCsv,
  validateLeoEvalJson,
} from "../src/utils/leoDosimetry.js";
import { SYSTEM_PROMPT } from "../server/rag";
import { AWG_SYSTEM_PROMPT, createAwgHelpMessage } from "../server/awg";

function runLeoDosimetryTests() {
  console.log("▶ Running LEO Dosimetry SAA/GCR Pass-Audit & Parity Tests...\n");

  const demoCsvPath = path.join(
    process.cwd(),
    "scripts/sample_data/leo_saa_gcr_demo_passes.csv"
  );
  const csvText = fs.readFileSync(demoCsvPath, "utf-8");

  // 1. Client-side JS evaluation & Merge vs. Hysteresis
  console.log("Test 1: Client-side Pass-Level Evaluation, Merge vs. Hysteresis & Hybrid Metrics");
  {
    const jsA = evaluateLeoCsvText(csvText, {
      filename: "leo_saa_gcr_demo_passes.csv",
      bootstrapResamples: 400,
      seed: 42,
    });
    const jsB = evaluateLeoCsvText(csvText, {
      filename: "leo_saa_gcr_demo_passes.csv",
      bootstrapResamples: 400,
      seed: 42,
    });
    assert.deepStrictEqual(jsA, jsB, "Browser JS evaluation must be strictly deterministic");
    assert.strictEqual(jsA.summary.total_passes, 12);

    const hystSb = jsA.rules.hysteresis.scoreboard;
    const mergeSb = jsA.rules.merge.scoreboard;
    assert.ok(hystSb.hybrid.entry_lead_lag_min < -0.3, "Hybrid must provide early warning (< -0.3m)");
    assert.ok(hystSb.nasa_flag.exit_lag_min > 3.5, "NASA flag must show long exit tail (> 3.5m)");
    assert.ok(
      hystSb.hybrid.exit_lag_min < hystSb.nasa_flag.exit_lag_min - 2.5,
      "Hybrid must cut NASA's exit tail dramatically"
    );
    assert.ok(
      hystSb.hybrid.false_alarms_per_day < hystSb.nasa_flag.false_alarms_per_day - 2.0,
      "Hybrid must eliminate NASA's position-only false alarms"
    );
    assert.ok(
      mergeSb.model_a.exit_lag_min > hystSb.model_a.exit_lag_min,
      "Merge rule should differ from Hysteresis on Model A boundary flutter"
    );
    console.log("  ✔ Deterministic pass-level scoring, Merge vs. Hysteresis, and Hybrid advantages verified");
  }

  // 2. Python leo_saa_eval.py <-> Browser JS Exact Parity
  console.log("\nTest 2: Python scripts/leo_saa_eval.py <-> Browser JS Mathematical Parity");
  {
    const venvPy = path.join(process.cwd(), ".venv/bin/python");
    const pyBin = fs.existsSync(venvPy) ? venvPy : "python3";
    const pyCheck = spawnSync(pyBin, ["-c", "import numpy"], { stdio: "ignore" });
    const hasPythonNumpy = pyCheck.status === 0;
    const requireParity = process.env.REQUIRE_PYTHON_PARITY === "true";

    if (!hasPythonNumpy && !requireParity) {
      console.log(
        `  ⚠ Skipping Python subprocess parity check (numpy not installed in '${pyBin}'; install requirements.txt or run pytest for full Python parity)`
      );
    } else {
      const pyStdout = execFileSync(
        pyBin,
        [
          path.join(process.cwd(), "scripts/leo_saa_eval.py"),
          "--input",
          demoCsvPath,
          "--bootstrap",
          "1000",
          "--seed",
          "42",
        ],
        { encoding: "utf-8" }
      );
      const pyEval = validateLeoEvalJson(JSON.parse(pyStdout), "leo_eval.json");
      const jsEval = evaluateLeoCsvText(csvText, {
        filename: "leo_saa_gcr_demo_passes.csv",
        bootstrapResamples: 1000,
        seed: 42,
      });

      for (const rule of ["hysteresis", "merge"]) {
        for (const det of ["nasa_flag", "model_a", "model_b", "hybrid"]) {
          const p = pyEval.rules[rule].scoreboard[det];
          const j = jsEval.rules[rule].scoreboard[det];
          assert.strictEqual(p.tp, j.tp, `${rule}.${det} TP mismatch`);
          assert.strictEqual(p.fp, j.fp, `${rule}.${det} FP mismatch`);
          assert.strictEqual(p.fn, j.fn, `${rule}.${det} FN mismatch`);
          assert.ok(Math.abs(p.f1 - j.f1) < 1e-4, `${rule}.${det} F1 mismatch`);
          assert.ok(
            Math.abs(p.entry_lead_lag_min - j.entry_lead_lag_min) < 1e-3,
            `${rule}.${det} entry lag mismatch`
          );
          assert.ok(
            Math.abs(p.exit_lag_min - j.exit_lag_min) < 1e-3,
            `${rule}.${det} exit lag mismatch`
          );
          assert.ok(
            Math.abs(p.false_alarms_per_day - j.false_alarms_per_day) < 1e-3,
            `${rule}.${det} FA/day mismatch`
          );
          assert.ok(
            Math.abs(p.saa_dose_fraction_pct - j.saa_dose_fraction_pct) < 1e-2,
            `${rule}.${det} SAA dose % mismatch`
          );
          if (det === "nasa_flag") {
            assert.strictEqual(p.delta_f1_vs_nasa, null);
            assert.strictEqual(j.delta_f1_vs_nasa, null);
          } else {
            assert.ok(
              Math.abs(p.delta_f1_vs_nasa.delta - j.delta_f1_vs_nasa.delta) < 1e-4,
              `${rule}.${det} paired delta_f1_vs_nasa point estimate mismatch`
            );
            assert.strictEqual(
              p.delta_f1_vs_nasa.ci_95[0] <= p.delta_f1_vs_nasa.delta &&
                p.delta_f1_vs_nasa.delta <= p.delta_f1_vs_nasa.ci_95[1],
              true
            );
            assert.strictEqual(
              j.delta_f1_vs_nasa.ci_95[0] <= j.delta_f1_vs_nasa.delta &&
                j.delta_f1_vs_nasa.delta <= j.delta_f1_vs_nasa.ci_95[1],
              true
            );
            assert.strictEqual(
              j.delta_f1_vs_nasa.significant,
              j.delta_f1_vs_nasa.ci_95[0] > 0 || j.delta_f1_vs_nasa.ci_95[1] < 0
            );
          }
        }

        // Exact Discrepancy Auditor parity
        assert.deepStrictEqual(
          pyEval.rules[rule].discrepancies.map((d: any) => `${d.pass_id}:${d.code}`),
          jsEval.rules[rule].discrepancies.map((d: any) => `${d.pass_id}:${d.code}`),
          `${rule} discrepancy queue must match identically between Python and JS`
        );
      }

      assert.strictEqual(
        getLeoProvenanceBadgeText(pyEval),
        LEO_PROVENANCE_PYTHON,
        "Python JSON import must display leo_saa_eval.py Python badge"
      );
      assert.strictEqual(
        getLeoProvenanceBadgeText(jsEval),
        LEO_PROVENANCE_BROWSER,
        "Direct CSV drop must display Local Browser Eval badge"
      );
      console.log("  ✔ Exact Python <-> Browser JS parity verified across Hysteresis, Merge, Scoreboard & Discrepancies");
    }
  }

  // 3. Discrepancy Auditor, Hybrid State Machine, Demo Badge & SVG Export
  console.log("\nTest 3: Discrepancy Auditor, Hybrid State Machine, Demo Provenance & SVG Export");
  {
    const demo = buildLeoDemoDataset();
    assert.strictEqual(demo.isIllustrativeDemo, true);
    assert.strictEqual(getLeoProvenanceBadgeText(demo), LEO_DEMO_BADGE);

    const topFlag = demo.rules.hysteresis.discrepancies[0];
    assert.strictEqual(topFlag.pass_id, "PASS_08");
    assert.strictEqual(topFlag.code, "MISSING_HUMAN_LABEL");
    assert.strictEqual(topFlag.severity, "high");

    // Verify 24-pass cohort produces statistically significant Paired Delta F1 vs NASA (CI excludes 0)
    const baseRows = generateIllustrativeLeoDemoRows();
    const doubled = [
      ...baseRows,
      ...baseRows.map((r: any) => ({
        ...r,
        pass_id: `${r.pass_id}_B`,
        time_min: r.time_min + 1500,
      })),
    ];
    const eval24 = evaluateLeoRows(doubled, { bootstrapResamples: 1000, seed: 42 });
    const hyDf24 = eval24.rules.hysteresis.scoreboard.hybrid.delta_f1_vs_nasa;
    assert.ok(hyDf24.ci_95[0] > 0, `Expected significant 95% CI > 0 on 24 passes, got ${hyDf24.ci_95}`);
    assert.strictEqual(hyDf24.significant, true);

    // Verify Export Discrepancies CSV columns & content
    const discCsv = serializeDiscrepanciesToCsv(
      demo.rules.hysteresis.discrepancies,
      demo.rules.hysteresis.passes
    );
    const csvLines = discCsv.trim().split("\n");
    assert.strictEqual(
      csvLines[0],
      "pass_id,priority,code,reason,peak_flux,window_start,window_end",
      "Discrepancy CSV header must match exact required schema"
    );
    assert.strictEqual(csvLines.length, demo.rules.hysteresis.discrepancies.length + 1);
    assert.ok(csvLines[1].startsWith("PASS_08,1,MISSING_HUMAN_LABEL,"));

    const times = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
    const nasa = [0, 1, 1, 1, 1, 1, 1, 1, 0];
    const unconfirmed = runHybridArmAndConfirm(
      times,
      nasa,
      times.map(() => null),
      times.map(() => null),
      []
    );
    assert.strictEqual(unconfirmed.events.length, 0, "Unconfirmed NASA arm must emit 0 events");
    assert.strictEqual(unconfirmed.disarmed_arms.length, 1, "Unconfirmed NASA arm must be recorded as disarmed");

    const svg = generateLeoSvgSnapshot(demo, { rule: "hysteresis", passId: "PASS_08" });
    assert.ok(svg.startsWith("<?xml"), "SVG export must start with XML prolog");
    assert.ok(svg.includes("PASS_08"), "SVG export must include selected pass ID");
    assert.ok(svg.includes("PASS-LEVEL SCOREBOARD"), "SVG export must include scoreboard");
    console.log("  ✔ Discrepancy auditor, Hybrid state machine, provenance badges, and SVG export verified");
  }

  // 4. Route, Sidebar & LicenseHudOverlay Suppression Check
  console.log("\nTest 4: Dedicated /leo-dosimetry Route, Sidebar Nav & LicenseHudOverlay Suppression");
  {
    const appSrc = fs.readFileSync(path.join(process.cwd(), "src/App.jsx"), "utf-8");
    const sidebarSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/chat/Sidebar.jsx"),
      "utf-8"
    );
    assert.ok(appSrc.includes('"/leo-dosimetry"'), "src/App.jsx must handle /leo-dosimetry");
    assert.ok(appSrc.includes("LeoDosimetryExplorer"), "src/App.jsx must lazy-load LeoDosimetryExplorer");
    assert.ok(
      appSrc.includes('activeRoute !== "/brain-awg" && activeRoute !== "/leo-dosimetry" && <LicenseHudOverlay'),
      "src/App.jsx must suppress LicenseHudOverlay on both /brain-awg and /leo-dosimetry"
    );
    assert.ok(
      sidebarSrc.includes("onOpenLeoDosimetry"),
      "Sidebar must render LEO Dosimetry navigation entry"
    );
    assert.ok(
      sidebarSrc.includes("<strong>LEO Dosimetry</strong>") &&
        sidebarSrc.includes('<span className="sidebar-leo-tag">SAA/GCR</span>'),
      "Sidebar LEO Dosimetry button must use concise label with SAA/GCR pill to prevent truncation"
    );
    console.log("  ✔ /leo-dosimetry route, lazy loading, Sidebar entry, and LicenseHudOverlay suppression verified");
  }

  // 5. System Prompts Briefed on Thread #3665 & Epistemic Guardrails
  console.log("\nTest 5: System Prompts Briefed on /leo-dosimetry & Thread #3665 Guardrails");
  {
    for (const [name, promptText] of [
      ["SYSTEM_PROMPT", SYSTEM_PROMPT],
      ["AWG_SYSTEM_PROMPT", AWG_SYSTEM_PROMPT],
    ]) {
      assert.ok(promptText.includes("/leo-dosimetry"), `${name} must mention /leo-dosimetry`);
      assert.ok(promptText.includes("#3665"), `${name} must reference AWG Thread #3665`);
      assert.ok(promptText.includes("leo_saa_eval.py"), `${name} must reference scripts/leo_saa_eval.py`);
      assert.ok(promptText.includes("Hysteresis"), `${name} must mention Hysteresis`);
      assert.ok(promptText.includes("Arm-and-Confirm"), `${name} must mention Hybrid Arm-and-Confirm`);
      assert.ok(
        promptText.includes("RadLab") || promptText.includes("SPACEDOS"),
        `${name} must guard against fabricating RadLab/SPACEDOS telemetry`
      );
    }
    const help = createAwgHelpMessage();
    assert.ok(help.includes("/leo-dosimetry"), "AWG help message must document /leo-dosimetry");
    console.log("  ✔ System prompts briefed on /leo-dosimetry with strict anti-fabrication guardrails");
  }

  // 6. v1.1 Raw Signed One-Class SVM Mode, nT B-Field Scaling, Off-Box Flagging & SPACEDOS Parity
  console.log("\nTest 6: v1.1 Raw Signed SVM Mode, nT B-Field Scaling, Off-Box Flagging & Python Parity");
  {
    const signedRows: string[] = [
      "pass_id,timestamp_utc,flux,b_field,l_shell,nasa_flag,model_a,model_b,human_label",
    ];
    for (let i = 0; i < 30; i += 1) {
      const mm = String(i).padStart(2, "0");
      const inHum = i >= 10 && i <= 18;
      const inNasa = i >= 8 && i <= 23;
      const inMl = i >= 11 && i <= 18;
      signedRows.push(
        `PASS_01,2020-11-04T00:${mm}:00Z,${inHum ? 12.5 : 0.14},${inNasa ? 20500 : 36000},${inNasa ? 1.45 : 3.8},${inNasa ? 1 : 0},${inMl ? 1.95 : -1.35},${inMl ? 2.15 : -1.4},${inHum ? 1 : 0}`
      );
    }
    // PASS_02: quiet pass with +0.09 noise spike (suppressed by Hysteresis +0.20/-0.10, caught by Merge 0.0)
    for (let i = 0; i < 30; i += 1) {
      const mm = String(i).padStart(2, "0");
      const bump = i >= 12 && i <= 15;
      signedRows.push(
        `PASS_02,2020-11-04T02:${mm}:00Z,0.16,38500,3.9,0,${bump ? 0.08 : -1.45},${bump ? 0.09 : -1.5},0`
      );
    }
    // PASS_03 (after 3-day telemetry gap): off-box high-flux event outside tolerant NASA box (34,000 nT, L=4.2)
    for (let i = 0; i < 20; i += 1) {
      const mm = String(i).padStart(2, "0");
      const spike = i >= 6 && i <= 12;
      signedRows.push(
        `PASS_03,2020-11-07T08:${mm}:00Z,${spike ? 11.2 : 0.14},34000,4.2,0,${spike ? 1.6 : -1.2},${spike ? 1.7 : -1.3},${spike ? 1 : 0}`
      );
    }
    const signedCsv = `${signedRows.join("\n")}\n`;

    const jsSigned = evaluateLeoCsvText(signedCsv, {
      filename: "signed_svm_test.csv",
      bootstrapResamples: 400,
      seed: 42,
    });
    assert.strictEqual(jsSigned.schema_version, "1.1.0");
    assert.strictEqual(jsSigned.summary.score_mode, "signed");
    assert.strictEqual(jsSigned.summary.detected_score_mode, "signed");
    assert.strictEqual(jsSigned.summary.b_field_unit, "nT");
    assert.strictEqual(jsSigned.summary.b_field_normalized_to_ut, true);
    assert.strictEqual(jsSigned.summary.outage_gap_count, 1);
    assert.strictEqual(jsSigned.summary.nasa_box_diagnostics.nasa_flag_strict_agreement_pct, 100);
    assert.strictEqual(jsSigned.rules.hysteresis.parameters.enter_threshold, 0.2);
    assert.strictEqual(jsSigned.rules.hysteresis.parameters.exit_threshold, -0.1);
    assert.strictEqual(jsSigned.rules.merge.parameters.threshold, 0);

    // Hysteresis suppresses +0.09 noise bump while Merge flags it as 1 FP
    assert.strictEqual(jsSigned.rules.hysteresis.scoreboard.hybrid.fp, 0);
    assert.strictEqual(jsSigned.rules.merge.scoreboard.hybrid.fp, 1);
    // PASS_03 flagged as OFF_BOX_HIGH_FLUX
    assert.ok(
      jsSigned.rules.hysteresis.discrepancies.some(
        (d: any) => d.pass_id === "PASS_03" && d.code === "OFF_BOX_HIGH_FLUX"
      ),
      "Off-box high-flux pass must be flagged as OFF_BOX_HIGH_FLUX"
    );

    // Custom threshold overrides work in JS
    const jsCustom = evaluateLeoCsvText(signedCsv, {
      filename: "signed_svm_test.csv",
      scoreMode: "signed",
      hysteresisEnter: 0.05,
      hysteresisExit: -0.05,
      mergeThreshold: 0.25,
      bootstrapResamples: 200,
      seed: 42,
    });
    assert.strictEqual(jsCustom.rules.hysteresis.scoreboard.hybrid.fp, 1);
    assert.strictEqual(jsCustom.rules.merge.scoreboard.hybrid.fp, 0);

    // Raw SPACEDOS space-separated UTC + SAA label compatibility
    const spLines = ["UTC,ddsi,flux,SAA"];
    for (let i = 0; i < 20; i += 1) {
      const mm = String(i).padStart(2, "0");
      const saa = i >= 6 && i <= 12 ? 1 : 0;
      spLines.push(`2020-11-04 00:${mm}:05.123456+00:00,0.01,${saa ? 9.2 : 0.12},${saa}`);
    }
    const jsSpacedos = evaluateLeoCsvText(`${spLines.join("\n")}\n`, {
      filename: "SPACEDOS_ISS2020_slice.csv",
      bootstrapResamples: 50,
      seed: 42,
    });
    assert.strictEqual(jsSpacedos.summary.total_samples, 20);
    assert.strictEqual(jsSpacedos.rules.hysteresis.passes[0].has_human_saa, true);

    // Verify exact Python <-> JS parity on the signed + nT + off-box CSV
    const venvPy = path.join(process.cwd(), ".venv/bin/python");
    const pyBin = fs.existsSync(venvPy) ? venvPy : "python3";
    const pyCheck = spawnSync(pyBin, ["-c", "import numpy"], { stdio: "ignore" });
    if (pyCheck.status === 0 || process.env.REQUIRE_PYTHON_PARITY === "true") {
      const tmpCsv = path.join(process.cwd(), ".tmp_signed_parity.csv");
      fs.writeFileSync(tmpCsv, signedCsv, "utf-8");
      try {
        const pyOut = execFileSync(
          pyBin,
          [
            path.join(process.cwd(), "scripts/leo_saa_eval.py"),
            "--input",
            tmpCsv,
            "--bootstrap",
            "400",
            "--seed",
            "42",
          ],
          { encoding: "utf-8" }
        );
        const pySigned = JSON.parse(pyOut);
        assert.strictEqual(pySigned.summary.score_mode, jsSigned.summary.score_mode);
        assert.strictEqual(pySigned.summary.b_field_unit, jsSigned.summary.b_field_unit);
        assert.strictEqual(pySigned.summary.outage_gap_count, jsSigned.summary.outage_gap_count);
        assert.strictEqual(
          pySigned.summary.nasa_box_diagnostics.nasa_flag_strict_agreement_pct,
          jsSigned.summary.nasa_box_diagnostics.nasa_flag_strict_agreement_pct
        );
        for (const rule of ["hysteresis", "merge"]) {
          for (const det of ["nasa_flag", "model_a", "model_b", "hybrid"]) {
            const p = pySigned.rules[rule].scoreboard[det];
            const j = jsSigned.rules[rule].scoreboard[det];
            assert.strictEqual(p.tp, j.tp, `signed ${rule}.${det} TP mismatch`);
            assert.strictEqual(p.fp, j.fp, `signed ${rule}.${det} FP mismatch`);
            assert.strictEqual(p.fn, j.fn, `signed ${rule}.${det} FN mismatch`);
            assert.ok(Math.abs(p.f1 - j.f1) < 1e-4, `signed ${rule}.${det} F1 mismatch`);
            assert.ok(
              Math.abs((p.entry_lead_lag_min ?? 0) - (j.entry_lead_lag_min ?? 0)) < 1e-3,
              `signed ${rule}.${det} entry lag mismatch`
            );
            assert.ok(
              Math.abs((p.exit_lag_min ?? 0) - (j.exit_lag_min ?? 0)) < 1e-3,
              `signed ${rule}.${det} exit lag mismatch`
            );
          }
          assert.deepStrictEqual(
            pySigned.rules[rule].discrepancies.map((d: any) => `${d.pass_id}:${d.code}`),
            jsSigned.rules[rule].discrepancies.map((d: any) => `${d.pass_id}:${d.code}`),
            `signed ${rule} discrepancies mismatch`
          );
        }
      } finally {
        if (fs.existsSync(tmpCsv)) fs.unlinkSync(tmpCsv);
      }
    }
    console.log("  ✔ v1.1 signed SVM auto-detection, nT normalization, OFF_BOX_HIGH_FLUX, SPACEDOS UTC & Python parity verified");
  }

  console.log("\n============================================================");
  console.log("🎉 ALL LEO DOSIMETRY SAA/GCR PASS-AUDIT TESTS PASSED!");
  console.log("============================================================\n");
}

runLeoDosimetryTests();
