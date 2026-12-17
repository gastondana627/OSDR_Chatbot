import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Info,
  Layers,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Upload,
} from "lucide-react";
import {
  DEFAULT_DEMO_ORIGIN_UTC,
  DEFAULT_LEO_RULE,
  DETECTOR_COLORS,
  GROUND_TRUTH_SCOPE,
  LAG_SIGN_CONVENTIONS,
  buildLeoDemoDataset,
  evaluateLeoRows,
  exportSpacedosIntervalsCsv,
  extractRowsFromEvalPayload,
  generateIllustrativeLeoDemoRows,
  generateLeoSvgSnapshot,
  getLeoProvenanceBadgeText,
  parseLeoCsvText,
  scoreSpacedosIntervalsText,
  serializeDemoRowsToCsv,
  serializeDiscrepanciesToCsv,
  validateLeoEvalJson,
  validateSpacedosCsvText,
} from "../../utils/leoDosimetry.js";

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function fmtSignedMin(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "N/A";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}m`;
}

function fmtSignedSec(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "N/A";
  const sign = val > 0 ? "+" : "";
  return `${sign}${Math.round(val)}s`;
}

function fmtSignedScore(val, isSigned) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "N/A";
  if (isSigned) {
    const sign = val > 0 ? "+" : "";
    return `${sign}${val.toFixed(2)}`;
  }
  return val.toFixed(2);
}

const DEFAULT_THRESHOLD_OVERRIDES = {
  scoreMode: "auto",
  hysteresisEnter: "",
  hysteresisExit: "",
  mergeThreshold: "",
};

const LAYER_CONFIG = [
  { key: "human", label: "Human Labels", short: "Human", color: DETECTOR_COLORS.human },
  { key: "hybrid", label: "Hybrid Arm & Confirm", short: "Hybrid", color: DETECTOR_COLORS.hybrid },
  { key: "model_b", label: "Model B (Sensor+B/L)", short: "Model B", color: DETECTOR_COLORS.model_b },
  { key: "model_a", label: "Model A (Sensor)", short: "Model A", color: DETECTOR_COLORS.model_a },
  { key: "nasa_flag", label: "NASA Flag", short: "NASA Flag", color: DETECTOR_COLORS.nasa_flag },
];

export default function LeoDosimetryExplorer({ onBackToChat }) {
  const fileInputId = useId();
  const spacedosValInputId = useId();
  const spacedosRefInputId = useId();
  const spacedosPredInputId = useId();
  const spacedosModelId = useId();
  const spacedosDetId = useId();
  const spacedosOriginId = useId();
  const spacedosExpectedId = useId();
  const passSelectId = useId();
  const scrubberId = useId();
  const scoreModeId = useId();
  const enterThrId = useId();
  const exitThrId = useId();
  const mergeThrId = useId();
  const demoRows = useMemo(() => generateIllustrativeLeoDemoRows(), []);
  const demoDataset = useMemo(() => buildLeoDemoDataset(), []);

  const [baseDataset, setBaseDataset] = useState(demoDataset);
  const [dataset, setDataset] = useState(demoDataset);
  const [sourceRows, setSourceRows] = useState(demoRows);
  const [sourceMeta, setSourceMeta] = useState(() => ({
    datasetLabel: demoDataset.provenance?.dataset_label,
    note: demoDataset.provenance?.note,
    method: demoDataset.provenance?.method,
    isIllustrativeDemo: true,
    bootstrapResamples: 1000,
    seed: 42,
  }));
  const [thresholdOverrides, setThresholdOverrides] = useState(DEFAULT_THRESHOLD_OVERRIDES);
  const [rule, setRule] = useState(DEFAULT_LEO_RULE);
  const [selectedPassId, setSelectedPassId] = useState(
    () => demoDataset.rules[DEFAULT_LEO_RULE]?.passes[0]?.pass_id || "PASS_01"
  );
  const [visibleLayers, setVisibleLayers] = useState(
    () => new Set(["human", "hybrid", "model_b", "model_a", "nasa_flag"])
  );
  const [scrubIdx, setScrubIdx] = useState(18);
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const [spacedosModelName, setSpacedosModelName] = useState("gasman_hybrid_000_baseline");
  const [spacedosDetector, setSpacedosDetector] = useState("hybrid");
  const [spacedosOriginUtc, setSpacedosOriginUtc] = useState(DEFAULT_DEMO_ORIGIN_UTC);
  const [spacedosExpectedModel, setSpacedosExpectedModel] = useState("");
  const [spacedosValidation, setSpacedosValidation] = useState(null);
  const [spacedosExportError, setSpacedosExportError] = useState("");
  const [intervalRefCsv, setIntervalRefCsv] = useState(null);
  const [intervalPredCsv, setIntervalPredCsv] = useState(null);
  const [intervalWindowPreset, setIntervalWindowPreset] = useState("full");
  const [intervalScoreReport, setIntervalScoreReport] = useState(null);
  const [intervalScoreError, setIntervalScoreError] = useState("");
  const scrubberRef = useRef(null);

  const isCustomThresholds =
    thresholdOverrides.scoreMode !== "auto" ||
    thresholdOverrides.hysteresisEnter !== "" ||
    thresholdOverrides.hysteresisExit !== "" ||
    thresholdOverrides.mergeThreshold !== "";

  const ruleData = dataset.rules[rule] || dataset.rules.merge || dataset.rules.hysteresis;
  const isExploratoryRule = rule === "hysteresis";
  const activeScoreMode =
    ruleData.parameters?.score_mode || dataset.summary?.score_mode || "probability";
  const detectedScoreMode = dataset.summary?.detected_score_mode || activeScoreMode;
  const isSignedMode = activeScoreMode === "signed";
  const nasaBoxDiag = dataset.summary?.nasa_box_diagnostics || null;
  const effectiveOriginUtc = dataset.summary?.origin_utc || spacedosOriginUtc;

  const activePass = useMemo(
    () =>
      ruleData.passes.find((p) => p.pass_id === selectedPassId) ||
      ruleData.passes[0],
    [ruleData, selectedPassId]
  );

  const trace = useMemo(
    () => (activePass ? dataset.pass_traces[activePass.pass_id] || [] : []),
    [dataset, activePass]
  );

  const clampedScrubIdx = Math.min(Math.max(0, scrubIdx), Math.max(0, trace.length - 1));
  const activeSample = trace[clampedScrubIdx] || null;

  const parseOptionalNumber = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s || s === "-" || s === "." || s === "-." || s === "+") return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  };

  const reevaluateWithThresholds = (nextOverrides) => {
    setThresholdOverrides(nextOverrides);
    const hasCustom =
      nextOverrides.scoreMode !== "auto" ||
      nextOverrides.hysteresisEnter !== "" ||
      nextOverrides.hysteresisExit !== "" ||
      nextOverrides.mergeThreshold !== "";

    if (!hasCustom) {
      setDataset(baseDataset);
      setStatusAnnouncement("Restored auto-detected score mode and default thresholds.");
      return;
    }

    if (!sourceRows || sourceRows.length === 0) return;

    const enterVal = parseOptionalNumber(nextOverrides.hysteresisEnter);
    const exitVal = parseOptionalNumber(nextOverrides.hysteresisExit);
    const mergeVal = parseOptionalNumber(nextOverrides.mergeThreshold);

    // Wait to re-evaluate if the user is mid-typing a sign or decimal point
    if (
      (nextOverrides.hysteresisEnter !== "" && enterVal === undefined) ||
      (nextOverrides.hysteresisExit !== "" && exitVal === undefined) ||
      (nextOverrides.mergeThreshold !== "" && mergeVal === undefined)
    ) {
      return;
    }

      const updated = evaluateLeoRows(sourceRows, {
      datasetLabel: sourceMeta.datasetLabel,
      note: sourceMeta.note,
      method: sourceMeta.isIllustrativeDemo
        ? sourceMeta.method
        : "Pass-level SAA/GCR Eval - 0.00 Baseline (Merge) & Exploratory Hysteresis - Hybrid Arm-and-Confirm - Bootstrap 95% CI (local browser JS v1.3.0)",
      bootstrapResamples: sourceMeta.bootstrapResamples ?? 1000,
      seed: sourceMeta.seed ?? 42,
      isIllustrativeDemo: Boolean(sourceMeta.isIllustrativeDemo),
      originUtc: baseDataset.summary?.origin_utc || null,
      scoreMode: nextOverrides.scoreMode,
      hysteresisEnter: enterVal,
      hysteresisExit: exitVal,
      mergeThreshold: mergeVal,
    });
    setDataset(updated);
    const params = updated.rules[rule]?.parameters || {};
    setStatusAnnouncement(
      rule === "hysteresis"
        ? `Updated ${updated.summary.score_mode} thresholds: enter ${params.enter_threshold}, exit ${params.exit_threshold}.`
        : `Updated ${updated.summary.score_mode} merge threshold: ${params.threshold}.`
    );
  };

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "LEO Dosimetry · SAA/GCR Separation & Pass-Audit | OSDR ChatBot";
    return () => {
      document.title = prevTitle;
    };
  }, []);

  // Keep scrubber progress CSS variable updated for fallback browsers without accent-color
  useEffect(() => {
    if (!scrubberRef.current || trace.length <= 1) return;
    const pct = (clampedScrubIdx / (trace.length - 1)) * 100;
    scrubberRef.current.style.setProperty("--progress", `${pct.toFixed(1)}%`);
  }, [clampedScrubIdx, trace.length]);

  const toggleLayer = (layerKey) => {
    setVisibleLayers((prev) => {
      const next = new Set(prev);
      if (next.has(layerKey)) next.delete(layerKey);
      else next.add(layerKey);
      return next;
    });
  };

  const handleSelectPass = (pid, announceLabel) => {
    setSelectedPassId(pid);
    const nextTrace = dataset.pass_traces[pid] || [];
    // Default scrubber to the peak flux sample in the selected pass
    if (nextTrace.length > 0) {
      let bestIdx = 0;
      let bestFlux = -Infinity;
      for (let i = 0; i < nextTrace.length; i += 1) {
        if (nextTrace[i].flux > bestFlux) {
          bestFlux = nextTrace[i].flux;
          bestIdx = i;
        }
      }
      setScrubIdx(bestIdx);
    } else {
      setScrubIdx(0);
    }
    if (announceLabel) {
      setStatusAnnouncement(announceLabel);
    }
  };

  const handleJumpFlagged = () => {
    const flagged = ruleData.discrepancies;
    if (!flagged.length) return;
    const curIdx = flagged.findIndex((d) => d.pass_id === activePass?.pass_id);
    const nextItem = flagged[(curIdx + 1) % flagged.length];
    handleSelectPass(
      nextItem.pass_id,
      `Jumped to flagged discrepancy pass ${nextItem.pass_id}: ${nextItem.summary}.`
    );
  };

  const processUploadedFile = async (file) => {
    if (!file) return;
    setUploadError("");
    try {
      const text = await file.text();
      const lower = file.name.toLowerCase();
      let parsed;
      let nextRows;
      if (lower.endsWith(".json") || text.trim().startsWith("{")) {
        parsed = validateLeoEvalJson(JSON.parse(text), file.name);
        nextRows = extractRowsFromEvalPayload(parsed);
      } else {
        nextRows = parseLeoCsvText(text, file.name);
        parsed = evaluateLeoRows(nextRows, {
          datasetLabel: file.name.replace(/\.(csv|tsv|txt)$/i, ""),
          bootstrapResamples: 1000,
          seed: 42,
        });
      }
      setBaseDataset(parsed);
      setDataset(parsed);
      setSourceRows(nextRows);
      setSourceMeta({
        datasetLabel: parsed.provenance?.dataset_label || file.name,
        note: parsed.provenance?.note,
        method: parsed.provenance?.method,
        isIllustrativeDemo: Boolean(parsed.isIllustrativeDemo),
        bootstrapResamples: parsed.summary?.bootstrap_resamples ?? 1000,
        seed: parsed.summary?.seed ?? 42,
      });
      setThresholdOverrides(DEFAULT_THRESHOLD_OVERRIDES);
      if (parsed.summary?.origin_utc) {
        setSpacedosOriginUtc(parsed.summary.origin_utc);
      }
      setSpacedosValidation(null);
      setSpacedosExportError("");

      const firstPid =
        parsed.rules[rule]?.passes?.[0]?.pass_id || parsed.rules.merge?.passes?.[0]?.pass_id;
      if (firstPid) {
        setSelectedPassId(firstPid);
        const firstTrace = parsed.pass_traces[firstPid] || [];
        let bestIdx = 0;
        let bestFlux = -Infinity;
        for (let i = 0; i < firstTrace.length; i += 1) {
          if (firstTrace[i].flux > bestFlux) {
            bestFlux = firstTrace[i].flux;
            bestIdx = i;
          }
        }
        setScrubIdx(bestIdx);
      }
      const modeLabel =
        parsed.summary?.score_mode === "signed" ? "raw signed SVM mode" : "[0, 1] probability mode";
      setStatusAnnouncement(
        `Loaded ${parsed.summary.total_passes} orbital passes (${parsed.summary.total_samples} rows, ${modeLabel}) from ${file.name}.`
      );
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : "Could not parse uploaded file. Provide a leo_saa_eval.py JSON or LEO pass CSV/TSV."
      );
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) processUploadedFile(file);
  };

  const handleExportSvg = () => {
    const svgText = generateLeoSvgSnapshot(dataset, {
      rule,
      passId: activePass?.pass_id,
      visibleLayers: Array.from(visibleLayers),
    });
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    downloadBlob(blob, `leo-dosimetry-${activePass?.pass_id || "pass"}-${rule}.svg`);
    setStatusAnnouncement("Exported publication vector SVG snapshot.");
  };

  const handleExportPng = () => {
    const svgText = generateLeoSvgSnapshot(dataset, {
      rule,
      passId: activePass?.pass_id,
      visibleLayers: Array.from(visibleLayers),
    });
    const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 1680;
      canvas.height = 1050;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#080d17";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((pngBlob) => {
          if (pngBlob) {
            downloadBlob(pngBlob, `leo-dosimetry-${activePass?.pass_id || "pass"}-${rule}.png`);
            setStatusAnnouncement("Exported publication high-DPI PNG snapshot.");
          }
          URL.revokeObjectURL(url);
        }, "image/png");
      } else {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  const handleDownloadSampleCsv = () => {
    const csv = serializeDemoRowsToCsv();
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, "leo_saa_gcr_demo_passes.csv");
    setStatusAnnouncement("Downloaded illustrative 12-pass synthetic LEO CSV template.");
  };

  const handleExportDiscrepanciesCsv = () => {
    const csv = serializeDiscrepanciesToCsv(ruleData.discrepancies, ruleData.passes);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, `leo-dosimetry-discrepancies-${rule}.csv`);
    setStatusAnnouncement(
      `Exported ${ruleData.discrepancies.length} flagged orbital pass discrepancies as CSV.`
    );
  };

  const handleExportSpacedosCsv = () => {
    setSpacedosExportError("");
    try {
      const cleanModel = spacedosModelName.trim();
      if (!cleanModel) {
        throw new Error("Enter a model_id before exporting the SPACEDOS interval CSV.");
      }
      const csvText = exportSpacedosIntervalsCsv(dataset, {
        modelId: cleanModel,
        detector: spacedosDetector,
        rule,
        originUtc: effectiveOriginUtc,
      });
      const report = validateSpacedosCsvText(csvText, { expectedModelId: cleanModel });
      setSpacedosValidation({
        ...report,
        sourceName: `${cleanModel}.csv (exported ${rule}/${spacedosDetector})`,
      });
      if (!report.valid) {
        setSpacedosExportError("Exported CSV failed SPACEDOS schema validation. Review errors below.");
        return;
      }
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
      downloadBlob(blob, `${cleanModel}.csv`);
      setStatusAnnouncement(
        `Exported and validated ${report.row_count} SPACEDOS intervals for ${cleanModel}.`
      );
    } catch (err) {
      setSpacedosExportError(
        err instanceof Error ? err.message : "Failed to export SPACEDOS interval CSV."
      );
    }
  };

  const handleValidateSpacedosFile = async (file) => {
    if (!file) return;
    setSpacedosExportError("");
    try {
      const text = await file.text();
      const report = validateSpacedosCsvText(text, {
        expectedModelId: spacedosExpectedModel.trim() || null,
      });
      setSpacedosValidation({ ...report, sourceName: file.name });
      setStatusAnnouncement(
        report.valid
          ? `SPACEDOS CSV ${file.name} passed validation (${report.row_count} intervals).`
          : `SPACEDOS CSV ${file.name} failed validation with ${report.errors.length} error(s).`
      );
    } catch (err) {
      setSpacedosExportError(
        err instanceof Error ? err.message : "Could not read SPACEDOS CSV file for validation."
      );
    }
  };

  const runDirectIntervalScoring = (refObj, predObj, presetKey = intervalWindowPreset) => {
    if (!refObj?.text || !predObj?.text) return;
    setIntervalScoreError("");
    try {
      const windowOpts =
        presetKey === "test_nov4_7"
          ? {
              windowStartUtc: "2020-11-04T00:00:00Z",
              windowEndUtc: "2020-11-08T00:00:00Z",
            }
          : {};
      const report = scoreSpacedosIntervalsText(refObj.text, predObj.text, {
        ...windowOpts,
        bootstrapResamples: 1000,
        seed: 42,
      });
      setIntervalScoreReport({
        ...report,
        referenceName: refObj.name,
        predictionName: predObj.name,
      });
      setStatusAnnouncement(
        `Scored ${predObj.name} against ${refObj.name}: Event F1 ${report.metrics.f1.toFixed(4)} (${report.counts.tp}/${report.counts.reference_passes} passes matched).`
      );
    } catch (err) {
      setIntervalScoreReport(null);
      setIntervalScoreError(
        err instanceof Error ? err.message : "Failed to score interval CSV files."
      );
    }
  };

  const handleLoadReferenceMarksFile = async (file) => {
    if (!file) return;
    setIntervalScoreError("");
    try {
      const text = await file.text();
      const refObj = { name: file.name, text };
      setIntervalRefCsv(refObj);
      if (intervalPredCsv?.text) {
        runDirectIntervalScoring(refObj, intervalPredCsv, intervalWindowPreset);
      } else {
        setStatusAnnouncement(`Loaded reference marks CSV ${file.name}.`);
      }
    } catch (err) {
      setIntervalScoreError(
        err instanceof Error ? err.message : "Could not read reference marks CSV file."
      );
    }
  };

  const handleLoadPredictionIntervalsFile = async (file) => {
    if (!file) return;
    setIntervalScoreError("");
    try {
      const text = await file.text();
      const predObj = { name: file.name, text };
      setIntervalPredCsv(predObj);
      if (intervalRefCsv?.text) {
        runDirectIntervalScoring(intervalRefCsv, predObj, intervalWindowPreset);
      } else {
        setStatusAnnouncement(`Loaded prediction intervals CSV ${file.name}.`);
      }
    } catch (err) {
      setIntervalScoreError(
        err instanceof Error ? err.message : "Could not read prediction intervals CSV file."
      );
    }
  };

  const handleScoreActiveDetectorAgainstRef = () => {
    setIntervalScoreError("");
    if (!intervalRefCsv?.text) {
      setIntervalScoreError(
        "Load a reference marks CSV (pass_id,start_utc,end_utc) first before scoring the active detector."
      );
      return;
    }
    try {
      const cleanModel = spacedosModelName.trim() || `gasman_${spacedosDetector}_${rule}`;
      const csvText = exportSpacedosIntervalsCsv(dataset, {
        modelId: cleanModel,
        detector: spacedosDetector,
        rule,
        originUtc: effectiveOriginUtc,
      });
      const predObj = { name: `${cleanModel} (${rule}/${spacedosDetector})`, text: csvText };
      setIntervalPredCsv(predObj);
      runDirectIntervalScoring(intervalRefCsv, predObj, intervalWindowPreset);
    } catch (err) {
      setIntervalScoreError(
        err instanceof Error ? err.message : "Could not export active detector intervals for scoring."
      );
    }
  };

  const handleDownloadIntervalScoreJson = () => {
    if (!intervalScoreReport) return;
    const blob = new Blob([JSON.stringify(intervalScoreReport, null, 2) + "\n"], {
      type: "application/json;charset=utf-8",
    });
    downloadBlob(blob, "spacedos_interval_score.json");
  };

  const handleApplyBaselinePreset = () => {
    setRule("merge");
    reevaluateWithThresholds(DEFAULT_THRESHOLD_OVERRIDES);
    setStatusAnnouncement(
      "Applied untuned 0.00 boundary baseline preset (default per Martin Dec 8 ruling)."
    );
  };

  const handleApplyExploratoryHysteresisPreset = () => {
    setRule("hysteresis");
    reevaluateWithThresholds(DEFAULT_THRESHOLD_OVERRIDES);
    setStatusAnnouncement(
      "Applied Exploratory Hysteresis preset (+0.20 / -0.10 signed, tuned on W1/W2)."
    );
  };

  // Interactive SVG geometry
  const svgW = 760;
  const svgH = 342;
  const padL = 74;
  const padR = 18;
  const padT = 18;
  const fluxH = 178;
  const plotW = svgW - padL - padR;

  const tStart = trace.length ? trace[0].time_min : 0;
  const tEnd = trace.length ? trace[trace.length - 1].time_min : 20;
  const tSpan = Math.max(tEnd - tStart, 1);
  const maxFlux = Math.max(1.0, ...trace.map((pt) => pt.flux)) * 1.12;

  const mapX = (t) => padL + ((t - tStart) / tSpan) * plotW;
  const mapY = (f) => padT + fluxH - (f / maxFlux) * fluxH;

  const fluxLine = trace
    .map((pt) => `${mapX(pt.time_min).toFixed(1)},${mapY(pt.flux).toFixed(1)}`)
    .join(" ");
  const fluxArea =
    trace.length > 1
      ? `${mapX(trace[0].time_min).toFixed(1)},${(padT + fluxH).toFixed(1)} ${fluxLine} ${mapX(trace[trace.length - 1].time_min).toFixed(1)},${(padT + fluxH).toFixed(1)}`
      : "";

  const handleSvgPointer = (e) => {
    if (!trace.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * svgW;
    const frac = Math.min(1, Math.max(0, (svgX - padL) / plotW));
    const idx = Math.round(frac * (trace.length - 1));
    setScrubIdx(idx);
  };

  const badgeText = getLeoProvenanceBadgeText(dataset);
  const highDiscrepancyCount = ruleData.discrepancies.filter((d) => d.severity === "high").length;

  return (
    <div className="leo-page" data-testid="leo-dosimetry-workspace">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </div>

      {/* Compact Workspace Header */}
      <header className="leo-header">
        <div className="leo-header-main">
          <div className="leo-top-row">
            <button
              type="button"
              className="brain-back-link"
              onClick={onBackToChat}
              data-testid="leo-back-to-chat"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>OSDR ChatBot Q&amp;A</span>
            </button>
            <span className="leo-scope-pill">
              <Activity size={12} aria-hidden="true" />
              <span>AWG Thread #3665 · Pass-Level ML Eval</span>
            </span>
          </div>
          <h1 className="leo-title">LEO Dosimetry · SAA/GCR Separation &amp; Pass-Audit Explorer</h1>
          <p className="leo-subtitle">
            Frozen orbital pass-level evaluation (bootstrap 95% CIs, Merge vs. Hysteresis, Hybrid Arm-and-Confirm trigger, and automated human-label discrepancy auditing).
          </p>
        </div>

        <div className="leo-header-actions">
          <button
            type="button"
            className="brain-action-btn is-primary"
            onClick={handleExportPng}
            data-testid="leo-export-png"
          >
            <Download size={14} aria-hidden="true" />
            <span>Export PNG</span>
          </button>
          <button
            type="button"
            className="brain-action-btn"
            onClick={handleExportSvg}
            data-testid="leo-export-svg"
          >
            <Download size={14} aria-hidden="true" />
            <span>Export SVG</span>
          </button>
          {!dataset.isIllustrativeDemo && (
            <button
              type="button"
              className="brain-action-btn"
              onClick={() => {
                setBaseDataset(demoDataset);
                setDataset(demoDataset);
                setSourceRows(demoRows);
                setSourceMeta({
                  datasetLabel: demoDataset.provenance?.dataset_label,
                  note: demoDataset.provenance?.note,
                  method: demoDataset.provenance?.method,
                  isIllustrativeDemo: true,
                  bootstrapResamples: 1000,
                  seed: 42,
                });
                setThresholdOverrides(DEFAULT_THRESHOLD_OVERRIDES);
                setSelectedPassId(demoDataset.rules[rule].passes[0]?.pass_id || "PASS_01");
                setUploadError("");
                setStatusAnnouncement("Restored illustrative 12-pass synthetic LEO demo.");
              }}
              data-testid="leo-reset-demo"
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>Restore Demo</span>
            </button>
          )}
        </div>
      </header>

      {/* Provenance Banner */}
      <div
        className={`brain-provenance-banner ${dataset.isIllustrativeDemo ? "is-demo" : "is-user"}`}
        data-testid="leo-provenance-banner"
      >
        <Info size={15} aria-hidden="true" className="brain-provenance-icon" />
        <div className="brain-provenance-copy">
          <div className="brain-provenance-headline">
            <span className="brain-provenance-pill" data-testid="leo-provenance-pill">
              {badgeText}
            </span>
            {!dataset.isIllustrativeDemo && (
              <strong className="brain-provenance-dataset">
                {dataset.provenance?.dataset_label}
              </strong>
            )}
          </div>
          <span>{dataset.provenance?.note}</span>
        </div>
      </div>

      {/* Martin Dec 8 Ground-Truth Scope Banner (#255-#259) */}
      <div className="leo-scope-banner" data-testid="leo-gt-scope-banner" role="note">
        <ShieldAlert size={15} aria-hidden="true" className="leo-scope-banner-icon" />
        <div className="leo-scope-banner-copy">
          <strong>Ground-Truth Scope ({GROUND_TRUTH_SCOPE.ruling_ref}):</strong>{" "}
          Official reference annotations cover <code>{GROUND_TRUTH_SCOPE.official_reference_window}</code> only
          (train <code>{GROUND_TRUTH_SCOPE.train_window}</code>, held-out test{" "}
          <code>{GROUND_TRUTH_SCOPE.held_out_test_window}</code>). Late Nov / early Dec Window 2 marks and{" "}
          <code>PASS_26</code> are retired as non-ground-truth working notes. Default mode uses the untuned{" "}
          <code>0.00</code> boundary baseline; Hysteresis (<code>+0.20 / -0.10</code>) is badged{" "}
          <strong>Exploratory (tuned on W1/W2)</strong>.
        </div>
      </div>

      {/* Primary Above-the-Fold Grid: Interactive Pass Timeline + Scoreboard & Discrepancy Audit Rail */}
      <div className="leo-grid">
        {/* Left: Interactive Pass Timeline Scrubber */}
        <section className="leo-stage-card" aria-labelledby="leo-timeline-heading">
          <div className="leo-stage-toolbar">
            <div className="leo-stage-title-group">
              <h2 id="leo-timeline-heading" className="brain-card-heading">
                Pass Timeline: <code>{activePass?.pass_id}</code>
              </h2>
              {activePass?.discrepancy_code && (
                <span className={`leo-flag-chip is-${activePass.discrepancy_severity}`}>
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{activePass.discrepancy_code.replace(/_/g, " ")}</span>
                </span>
              )}
            </div>

            <div className="leo-controls-row">
              <div className="leo-rule-switch" role="group" aria-label="Boundary segmentation rule">
                <button
                  type="button"
                  className={`leo-rule-btn ${rule === "merge" ? "is-active" : ""}`}
                  aria-pressed={rule === "merge"}
                  onClick={() => {
                    setRule("merge");
                    const mp = dataset.rules.merge?.parameters || {};
                    setStatusAnnouncement(
                      `Switched to untuned baseline rule (${mp.score_mode || activeScoreMode}: threshold ${mp.threshold ?? 0.0}, ${mp.merge_gap_min ?? 2.0}m gap).`
                    );
                  }}
                  title="Default untuned boundary baseline (0.00 in signed SVM mode / 0.50 in probability mode) per Martin Dec 8 ruling"
                  data-testid="leo-rule-merge"
                >
                  0.00 Baseline
                </button>
                <button
                  type="button"
                  className={`leo-rule-btn ${rule === "hysteresis" ? "is-active is-exploratory" : ""}`}
                  aria-pressed={rule === "hysteresis"}
                  onClick={() => {
                    setRule("hysteresis");
                    const hp = dataset.rules.hysteresis?.parameters || {};
                    setStatusAnnouncement(
                      `Switched to Exploratory Hysteresis preset (tuned on W1/W2; enter ${hp.enter_threshold ?? 0.2} / exit ${hp.exit_threshold ?? -0.1}).`
                    );
                  }}
                  title="Exploratory (tuned on W1/W2): Schmitt-trigger hysteresis (+0.20 / -0.10 signed, 0.65 / 0.35 probability)"
                  data-testid="leo-rule-hysteresis"
                >
                  <span>Hysteresis</span>
                  <span className="leo-exploratory-mini">Exploratory</span>
                </button>
              </div>

              <label htmlFor={passSelectId} className="leo-select-wrap">
                <span className="visually-hidden">Select orbital pass</span>
                <select
                  id={passSelectId}
                  className="leo-pass-select"
                  value={activePass?.pass_id || ""}
                  onChange={(e) => handleSelectPass(e.target.value, `Inspecting orbital pass ${e.target.value}.`)}
                  data-testid="leo-pass-select"
                >
                  {ruleData.passes.map((p) => (
                    <option key={p.pass_id} value={p.pass_id}>
                      {p.pass_id}{" "}
                      {p.discrepancy_code === "MISSING_HUMAN_LABEL"
                        ? "⚠ MISSED LABEL"
                        : p.discrepancy_code === "OFF_BOX_HIGH_FLUX"
                          ? "△ OFF-BOX FLUX"
                          : p.discrepancy_severity === "medium"
                            ? "△ BOUNDARY"
                            : p.discrepancy_severity === "low"
                              ? "· NASA FA"
                              : p.has_human_saa
                                ? "· SAA"
                                : "· GCR"}
                    </option>
                  ))}
                </select>
              </label>

              {ruleData.discrepancies.length > 0 && (
                <button
                  type="button"
                  className="leo-jump-btn"
                  onClick={handleJumpFlagged}
                  data-testid="leo-jump-discrepancy"
                >
                  <ShieldAlert size={13} aria-hidden="true" />
                  <span>Flagged ({ruleData.discrepancies.length})</span>
                </button>
              )}
            </div>
          </div>

          {/* Layer Visibility Toggles */}
          <div className="leo-layer-bar" role="group" aria-label="Toggle detector overlay spans">
            <span className="leo-layer-label">
              <Layers size={12} aria-hidden="true" />
              <span>Spans:</span>
            </span>
            {LAYER_CONFIG.map((layer) => {
              const on = visibleLayers.has(layer.key);
              return (
                <button
                  key={layer.key}
                  type="button"
                  className={`leo-layer-pill ${on ? "is-on" : ""}`}
                  aria-pressed={on}
                  onClick={() => toggleLayer(layer.key)}
                  data-testid={`leo-layer-${layer.key}`}
                >
                  <span className="brain-swatch" style={{ background: layer.color }} aria-hidden="true" />
                  <span>{layer.short}</span>
                </button>
              );
            })}
          </div>

          {/* Live Threshold Calibration & Verified NASA Box Diagnostics */}
          <div className="leo-calibration-bar" data-testid="leo-calibration-bar">
            <div className="leo-cal-controls">
              <span className="leo-layer-label">
                <SlidersHorizontal size={12} aria-hidden="true" />
                <span>Thresholds:</span>
              </span>

              <label htmlFor={scoreModeId} className="leo-cal-field">
                <span className="visually-hidden">Detector score mode</span>
                <select
                  id={scoreModeId}
                  className="leo-cal-select"
                  value={thresholdOverrides.scoreMode}
                  onChange={(e) =>
                    reevaluateWithThresholds({
                      scoreMode: e.target.value,
                      hysteresisEnter: "",
                      hysteresisExit: "",
                      mergeThreshold: "",
                    })
                  }
                  data-testid="leo-score-mode-select"
                >
                  <option value="auto">
                    Auto ({detectedScoreMode === "signed" ? "Signed SVM" : "[0, 1] Prob"})
                  </option>
                  <option value="signed">Signed SVM (-df)</option>
                  <option value="probability">[0, 1] Probability</option>
                </select>
              </label>

              {rule === "hysteresis" ? (
                <>
                  <label htmlFor={enterThrId} className="leo-cal-num-label">
                    <span>Enter</span>
                    <input
                      id={enterThrId}
                      type="number"
                      step="0.05"
                      className="leo-cal-input"
                      value={
                        thresholdOverrides.hysteresisEnter !== ""
                          ? thresholdOverrides.hysteresisEnter
                          : String(ruleData.parameters?.enter_threshold ?? (isSignedMode ? 0.2 : 0.65))
                      }
                      onChange={(e) =>
                        reevaluateWithThresholds({
                          ...thresholdOverrides,
                          hysteresisEnter: e.target.value,
                        })
                      }
                      data-testid="leo-hyst-enter-input"
                    />
                  </label>
                  <label htmlFor={exitThrId} className="leo-cal-num-label">
                    <span>Exit</span>
                    <input
                      id={exitThrId}
                      type="number"
                      step="0.05"
                      className="leo-cal-input"
                      value={
                        thresholdOverrides.hysteresisExit !== ""
                          ? thresholdOverrides.hysteresisExit
                          : String(ruleData.parameters?.exit_threshold ?? (isSignedMode ? -0.1 : 0.35))
                      }
                      onChange={(e) =>
                        reevaluateWithThresholds({
                          ...thresholdOverrides,
                          hysteresisExit: e.target.value,
                        })
                      }
                      data-testid="leo-hyst-exit-input"
                    />
                  </label>
                </>
              ) : (
                <label htmlFor={mergeThrId} className="leo-cal-num-label">
                  <span>Thr</span>
                  <input
                    id={mergeThrId}
                    type="number"
                    step="0.05"
                    className="leo-cal-input"
                    value={
                      thresholdOverrides.mergeThreshold !== ""
                        ? thresholdOverrides.mergeThreshold
                        : String(ruleData.parameters?.threshold ?? (isSignedMode ? 0.0 : 0.5))
                    }
                    onChange={(e) =>
                      reevaluateWithThresholds({
                        ...thresholdOverrides,
                        mergeThreshold: e.target.value,
                      })
                    }
                    data-testid="leo-merge-thr-input"
                  />
                </label>
              )}

              {isCustomThresholds && (
                <button
                  type="button"
                  className="leo-cal-reset-btn"
                  onClick={() => reevaluateWithThresholds(DEFAULT_THRESHOLD_OVERRIDES)}
                  data-testid="leo-reset-thresholds"
                  title="Restore auto-detected score mode and default thresholds"
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>Reset</span>
                </button>
              )}

              <div className="leo-preset-group" role="group" aria-label="Threshold presets">
                <button
                  type="button"
                  className={`leo-preset-btn ${rule === "merge" && !isCustomThresholds ? "is-active" : ""}`}
                  onClick={handleApplyBaselinePreset}
                  data-testid="leo-preset-baseline"
                >
                  0.00 Baseline
                </button>
                <button
                  type="button"
                  className={`leo-preset-btn is-exploratory ${rule === "hysteresis" ? "is-active" : ""}`}
                  onClick={handleApplyExploratoryHysteresisPreset}
                  data-testid="leo-preset-hysteresis"
                >
                  Hysteresis (+0.20 / -0.10): Exploratory (tuned on W1/W2)
                </button>
              </div>
            </div>

            <div className="leo-diag-pills" data-testid="leo-diagnostics-pills">
              <span
                className={`leo-diag-pill ${isExploratoryRule ? "is-warn" : "is-baseline"}`}
                data-testid="leo-active-preset-badge"
              >
                {isExploratoryRule
                  ? "Exploratory (tuned on W1/W2)"
                  : isSignedMode
                    ? "0.00 Baseline (Untuned)"
                    : "0.50 Baseline (Untuned)"}
              </span>
              <span className={`leo-diag-pill ${isSignedMode ? "is-signed" : ""}`}>
                {isSignedMode ? "Signed SVM" : "[0,1] Prob"}
              </span>
              {dataset.summary?.b_field_unit && (
                <span className="leo-diag-pill">
                  B: {dataset.summary.b_field_normalized_to_ut ? "nT→µT" : "µT"}
                </span>
              )}
              {nasaBoxDiag && nasaBoxDiag.samples_with_bl > 0 && (
                <span
                  className="leo-diag-pill"
                  title="Verified NASA SAA box: strict L < 3.0 & B < 23,000 nT (23.0 uT); 1% tolerant B < 23,230 nT (23.23 uT); SAA_auto flux > 0.268"
                >
                  NASA Box (L&lt;3, B&lt;23k nT):{" "}
                  <strong>
                    {nasaBoxDiag.nasa_flag_strict_agreement_pct !== null
                      ? `${nasaBoxDiag.nasa_flag_strict_agreement_pct.toFixed(1)}%`
                      : "ref"}
                  </strong>
                </span>
              )}
              {dataset.summary?.outage_gap_count > 0 && (
                <span
                  className="leo-diag-pill is-warn"
                  title="Multi-hour telemetry outages (>6h) excluded from False Alarms/Day denominator"
                >
                  {Number(dataset.summary.observed_days || 0).toFixed(2)}d obs /{" "}
                  {Number(dataset.summary.duration_days || 0).toFixed(2)}d span
                </span>
              )}
            </div>
          </div>

          {/* Live Entry/Exit Lag Comparison Strip */}
          <div className="leo-lag-strip" data-testid="leo-lag-strip">
            <span title={LAG_SIGN_CONVENTIONS.entry_lead_lag_min}>
              <strong>Hybrid Entry (det-hum):</strong>{" "}
              <em className="is-good">{fmtSignedMin(activePass?.metrics?.hybrid_entry_lag_min)}</em>
            </span>
            <span title={LAG_SIGN_CONVENTIONS.median_entry_lead_s}>
              <strong>Hybrid Lead (#244/#247):</strong>{" "}
              <em className="is-good">{fmtSignedSec(activePass?.metrics?.hybrid_entry_lead_s)}</em>
            </span>
            <span title={LAG_SIGN_CONVENTIONS.exit_lag_min}>
              <strong>Hybrid Exit:</strong>{" "}
              <em className="is-good">
                {fmtSignedMin(activePass?.metrics?.hybrid_exit_lag_min)} ({fmtSignedSec(activePass?.metrics?.hybrid_exit_lag_s)})
              </em>
            </span>
            <span title={LAG_SIGN_CONVENTIONS.exit_lag_min}>
              <strong>NASA Exit Tail:</strong>{" "}
              <em className="is-warn">
                {fmtSignedMin(activePass?.metrics?.nasa_exit_lag_min)} ({fmtSignedSec(activePass?.metrics?.nasa_exit_lag_s)})
              </em>
            </span>
            <span>
              <strong>Peak Flux:</strong>{" "}
              <em>{Number(activePass?.peak_flux || 0).toFixed(1)}</em>
            </span>
          </div>

          {/* Interactive Vector SVG Pass Timeline */}
          <figure className="leo-chart-figure">
            <div className="leo-svg-wrap">
              <svg
                viewBox={`0 0 ${svgW} ${svgH}`}
                className="leo-timeline-svg"
                role="img"
                aria-label={`Orbital pass ${activePass?.pass_id} radiation flux curve and detector spans under ${rule} rule`}
                onPointerMove={(e) => {
                  if (e.buttons === 1) handleSvgPointer(e);
                }}
                onClick={handleSvgPointer}
                data-testid="leo-timeline-svg"
              >
                <rect x={padL} y={padT} width={plotW} height={fluxH} rx="6" fill="#060a12" stroke="#1e293b" />

                {/* Horizontal Flux Gridlines */}
                {[0.25, 0.5, 0.75, 1.0].map((frac) => {
                  const y = padT + fluxH * (1 - frac);
                  const val = maxFlux * frac;
                  return (
                    <g key={frac}>
                      <line
                        x1={padL}
                        y1={y}
                        x2={padL + plotW}
                        y2={y}
                        stroke="#1e293b"
                        strokeDasharray="3 4"
                      />
                      <text x={padL - 8} y={y + 4} fill="#64748b" fontSize="10" textAnchor="end">
                        {val >= 10 ? val.toFixed(0) : val.toFixed(1)}
                      </text>
                    </g>
                  );
                })}

                {/* Shaded Spans on Flux Plot */}
                {visibleLayers.has("nasa_flag") &&
                  (activePass?.events?.nasa_flag || []).map((ev, i) => (
                    <rect
                      key={`s-nasa-${i}`}
                      x={mapX(ev.start)}
                      y={padT}
                      width={Math.max(2, mapX(ev.end) - mapX(ev.start))}
                      height={fluxH}
                      fill={DETECTOR_COLORS.nasa_flag}
                      fillOpacity="0.08"
                    />
                  ))}
                {visibleLayers.has("human") &&
                  (activePass?.events?.human || []).map((ev, i) => (
                    <rect
                      key={`s-human-${i}`}
                      x={mapX(ev.start)}
                      y={padT}
                      width={Math.max(2, mapX(ev.end) - mapX(ev.start))}
                      height={fluxH}
                      fill={DETECTOR_COLORS.human}
                      fillOpacity="0.12"
                    />
                  ))}
                {visibleLayers.has("hybrid") &&
                  (activePass?.events?.hybrid || []).map((ev, i) => (
                    <g key={`s-hyb-${i}`}>
                      {/* Early ARMED pre-alert window before Model B confirms */}
                      {ev.confirm_start > ev.armed_start && (
                        <rect
                          x={mapX(ev.armed_start)}
                          y={padT}
                          width={Math.max(2, mapX(ev.confirm_start) - mapX(ev.armed_start))}
                          height={fluxH}
                          fill="#fbbf24"
                          fillOpacity="0.22"
                        />
                      )}
                      <rect
                        x={mapX(ev.confirm_start ?? ev.start)}
                        y={padT}
                        width={Math.max(2, mapX(ev.end) - mapX(ev.confirm_start ?? ev.start))}
                        height={fluxH}
                        fill={DETECTOR_COLORS.hybrid}
                        fillOpacity="0.16"
                      />
                      {/* Entry & Exit vertical lines */}
                      <line
                        x1={mapX(ev.start)}
                        y1={padT}
                        x2={mapX(ev.start)}
                        y2={padT + fluxH}
                        stroke={DETECTOR_COLORS.hybrid}
                        strokeWidth="1.5"
                        strokeDasharray="4 2"
                      />
                      <line
                        x1={mapX(ev.end)}
                        y1={padT}
                        x2={mapX(ev.end)}
                        y2={padT + fluxH}
                        stroke={DETECTOR_COLORS.hybrid}
                        strokeWidth="1.5"
                      />
                    </g>
                  ))}

                {/* Raw Flux Area & Curve */}
                {fluxArea && <polygon points={fluxArea} fill="#38bdf8" fillOpacity="0.15" />}
                {fluxLine && (
                  <polyline
                    points={fluxLine}
                    fill="none"
                    stroke={DETECTOR_COLORS.flux}
                    strokeWidth="2.1"
                    strokeLinejoin="round"
                  />
                )}

                {/* X-Axis Minute Ticks */}
                {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                  const t = tStart + tSpan * frac;
                  const x = mapX(t);
                  return (
                    <text
                      key={frac}
                      x={x}
                      y={padT + fluxH + 14}
                      fill="#94a3b8"
                      fontSize="10"
                      textAnchor={frac === 0 ? "start" : frac === 1 ? "end" : "middle"}
                    >
                      {t.toFixed(1)}m
                    </text>
                  );
                })}

                {/* Aligned Detector Span Tracks */}
                {LAYER_CONFIG.map((layer, laneIdx) => {
                  const y = padT + fluxH + 24 + laneIdx * 23;
                  const isOn = visibleLayers.has(layer.key);
                  const evs = activePass?.events?.[layer.key] || [];
                  const disarmed =
                    layer.key === "hybrid" ? activePass?.hybrid_disarmed_arms || [] : [];

                  return (
                    <g key={layer.key} opacity={isOn ? 1 : 0.24}>
                      <text
                        x={padL - 8}
                        y={y + 11}
                        fill={layer.color}
                        fontSize="10.5"
                        fontWeight="700"
                        textAnchor="end"
                      >
                        {layer.short}
                      </text>
                      <rect x={padL} y={y} width={plotW} height="14" rx="3" fill="#0f172a" />

                      {/* Suppressed ARMED bars for Hybrid on NASA false-alarm passes */}
                      {isOn &&
                        disarmed.map((arm, idx) => (
                          <rect
                            key={`arm-${idx}`}
                            x={mapX(arm.start)}
                            y={y + 2}
                            width={Math.max(4, mapX(arm.end) - mapX(arm.start))}
                            height="10"
                            rx="2"
                            fill="none"
                            stroke="#fbbf24"
                            strokeWidth="1.2"
                            strokeDasharray="3 2"
                          />
                        ))}

                      {isOn &&
                        evs.map((ev, idx) => (
                          <g key={`bar-${idx}`}>
                            {layer.key === "hybrid" && ev.confirm_start > ev.armed_start && (
                              <rect
                                x={mapX(ev.armed_start)}
                                y={y}
                                width={Math.max(3, mapX(ev.confirm_start) - mapX(ev.armed_start))}
                                height="14"
                                rx="3"
                                fill="#fbbf24"
                                fillOpacity="0.85"
                              />
                            )}
                            <rect
                              x={mapX(layer.key === "hybrid" ? ev.confirm_start ?? ev.start : ev.start)}
                              y={y}
                              width={Math.max(
                                4,
                                mapX(ev.end) -
                                  mapX(layer.key === "hybrid" ? ev.confirm_start ?? ev.start : ev.start)
                              )}
                              height="14"
                              rx="3"
                              fill={layer.color}
                              fillOpacity="0.92"
                            />
                          </g>
                        ))}
                    </g>
                  );
                })}

                {/* Active Scrubber Crosshair */}
                {activeSample && (
                  <g pointerEvents="none">
                    <line
                      x1={mapX(activeSample.time_min)}
                      y1={padT}
                      x2={mapX(activeSample.time_min)}
                      y2={svgH - 6}
                      stroke="#38bdf8"
                      strokeWidth="1.5"
                      strokeDasharray="3 3"
                    />
                    <circle
                      cx={mapX(activeSample.time_min)}
                      cy={mapY(activeSample.flux)}
                      r="5"
                      fill="#38bdf8"
                      stroke="#080d17"
                      strokeWidth="2"
                    />
                  </g>
                )}
              </svg>
            </div>

            {/* Scrubber Slider + Live Telemetry Readout */}
            <div className="leo-scrubber-bar">
              <label htmlFor={scrubberId} className="leo-scrubber-label">
                <span>Scrub t:</span>
                <input
                  ref={scrubberRef}
                  id={scrubberId}
                  type="range"
                  className="leo-range-input"
                  min={0}
                  max={Math.max(0, trace.length - 1)}
                  value={clampedScrubIdx}
                  onChange={(e) => setScrubIdx(Number(e.target.value))}
                  data-testid="leo-time-scrubber"
                />
              </label>
              {activeSample && (
                <div className="leo-telemetry-readout" data-testid="leo-telemetry-readout">
                  <span>t=<strong>{activeSample.time_min.toFixed(1)}m</strong></span>
                  <span>Flux=<strong>{activeSample.flux.toFixed(1)}</strong></span>
                  {activeSample.b_field !== null && (
                    <span>B=<strong>{activeSample.b_field.toFixed(1)}µT</strong></span>
                  )}
                  {activeSample.l_shell !== null && (
                    <span>L=<strong>{activeSample.l_shell.toFixed(2)}</strong></span>
                  )}
                  <span>ModA=<strong>{fmtSignedScore(activeSample.model_a, isSignedMode)}</strong></span>
                  <span>ModB=<strong>{fmtSignedScore(activeSample.model_b, isSignedMode)}</strong></span>
                  <span>NASA=<strong>{activeSample.nasa_flag >= 0.5 ? "ON" : "OFF"}</strong></span>
                </div>
              )}
            </div>
          </figure>
        </section>

        {/* Right Side Rail: Pass-Level Scoreboard + Discrepancy Queue + Upload */}
        <aside className="leo-rail" aria-label="Pass-level scoreboard, discrepancy queue, and upload">
          {/* Card 1: Pass-Level Scoreboard */}
          <div className="brain-card leo-scoreboard-card" data-testid="leo-scoreboard">
            <div className="leo-card-head">
              <h2 className="brain-card-heading">
                Pass-Level Scoreboard ({isExploratoryRule ? "Hysteresis" : "0.00 Baseline"})
              </h2>
              <span
                className={`leo-boot-pill ${isExploratoryRule ? "is-exploratory" : ""}`}
                data-testid="leo-scoreboard-preset-pill"
              >
                {isExploratoryRule
                  ? "Exploratory (tuned on W1/W2)"
                  : `${dataset.summary.bootstrap_resamples}x Pass Bootstrap`}
              </span>
            </div>

            <div className="leo-sign-key" data-testid="leo-sign-convention-key">
              <span>
                <strong>Mean E/X:</strong> det - hum (+ late, - early)
              </span>
              <span>
                <strong>Med Lead (#244/#247):</strong> hum - det (+ earlier)
              </span>
              <span>
                <strong>Med Exit:</strong> det - hum (+ late)
              </span>
            </div>

            <div className="leo-sb-list">
              {["nasa_flag", "model_a", "model_b", "hybrid"].map((key) => {
                const s = ruleData.scoreboard[key];
                const isHybrid = key === "hybrid";
                const df = s.delta_f1_vs_nasa;
                const rawFa = s.false_alarms_raw ?? s.fp ?? 0;
                const fmtDelta = (v) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(3)}`;
                const fmtBound = (v) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(2)}`;
                return (
                  <div
                    key={key}
                    className={`leo-sb-row ${isHybrid ? "is-hybrid" : ""}`}
                    data-testid={`leo-sb-${key}`}
                  >
                    <div className="leo-sb-top">
                      <span className="leo-sb-name">
                        <span
                          className="brain-swatch"
                          style={{ background: DETECTOR_COLORS[key] }}
                          aria-hidden="true"
                        />
                        <strong>{s.label}</strong>
                      </span>
                      <span className="leo-sb-f1">
                        F1 <strong>{s.f1.toFixed(3)}</strong>{" "}
                        <small>[{s.ci_95.f1[0].toFixed(2)}-{s.ci_95.f1[1].toFixed(2)}]</small>
                      </span>
                    </div>
                    {df && (
                      <div className="leo-sb-delta" data-testid={`leo-delta-${key}`}>
                        <span>
                          ΔF1 vs NASA: <strong>{fmtDelta(df.delta)}</strong>{" "}
                          <small>
                            95% CI [{fmtBound(df.ci_95[0])}, {fmtBound(df.ci_95[1])}]
                          </small>
                        </span>
                        <span
                          className={`leo-sig-pill ${df.significant ? "is-sig" : "is-ns"}`}
                        >
                          {df.significant ? "Sig (CI ≠ 0)" : "n.s."}
                        </span>
                      </div>
                    )}
                    <div className="leo-sb-metrics">
                      <span title={LAG_SIGN_CONVENTIONS.entry_lead_lag_min}>
                        Mean Entry <strong>{fmtSignedMin(s.entry_lead_lag_min)}</strong>
                      </span>
                      <span title={LAG_SIGN_CONVENTIONS.median_entry_lead_s}>
                        Med Lead <strong>{fmtSignedSec(s.median_entry_lead_s)}</strong>
                      </span>
                      <span title={LAG_SIGN_CONVENTIONS.exit_lag_min}>
                        Mean Exit <strong>{fmtSignedMin(s.exit_lag_min)}</strong>
                      </span>
                      <span title={LAG_SIGN_CONVENTIONS.median_exit_lag_s}>
                        Med Exit <strong>{fmtSignedSec(s.median_exit_lag_s)}</strong>
                      </span>
                      <span
                        title="Raw False Alarm (FA) pass count alongside FA per observed day (#249)"
                        data-testid={`leo-fa-${key}`}
                      >
                        FA <strong>{rawFa}</strong> ({s.false_alarms_per_day.toFixed(2)}/d)
                      </span>
                      <span>
                        Dose <strong>{s.saa_dose_fraction_pct.toFixed(1)}%</strong>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Card 2: Automated Label Discrepancy Audit Queue */}
          <div className="brain-card leo-audit-card" data-testid="leo-discrepancy-queue">
            <div className="leo-card-head">
              <h2 className="brain-card-heading">Discrepancy Audit Queue</h2>
              <div className="leo-audit-head-actions">
                <span className="leo-audit-count">
                  {highDiscrepancyCount > 0
                    ? `${highDiscrepancyCount} High · ${ruleData.discrepancies.length} Total`
                    : `${ruleData.discrepancies.length} Flagged`}
                </span>
                <button
                  type="button"
                  className="leo-mini-export-btn"
                  onClick={handleExportDiscrepanciesCsv}
                  disabled={ruleData.discrepancies.length === 0}
                  aria-label="Export Discrepancies (CSV)"
                  data-testid="leo-export-discrepancies-csv"
                >
                  <Download size={12} aria-hidden="true" />
                  <span>Export CSV</span>
                </button>
              </div>
            </div>

            {ruleData.discrepancies.length > 0 ? (
              <ul className="leo-audit-list" role="list">
                {ruleData.discrepancies.map((item) => {
                  const isSelected = item.pass_id === activePass?.pass_id;
                  return (
                    <li key={`${item.pass_id}-${item.code}`}>
                      <button
                        type="button"
                        className={`leo-audit-item is-${item.severity} ${isSelected ? "is-selected" : ""}`}
                        onClick={() =>
                          handleSelectPass(
                            item.pass_id,
                            `Inspecting flagged pass ${item.pass_id}: ${item.summary}.`
                          )
                        }
                        data-testid={`leo-discrepancy-${item.pass_id}`}
                      >
                        <div className="leo-audit-item-top">
                          <code>{item.pass_id}</code>
                          <span className={`leo-sev-tag is-${item.severity}`}>
                            {item.severity.toUpperCase()}
                          </span>
                        </div>
                        <div className="leo-audit-summary">{item.summary}</div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="leo-audit-clean">
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>Zero label discrepancies detected under current rule.</span>
              </p>
            )}
          </div>
        </aside>
      </div>

      {/* Lower Row: Upload Dropzone + Accessible Responsive Pass Summary Table */}
      <div className="leo-lower-grid">
        <section className="brain-card leo-upload-card" aria-labelledby="leo-upload-heading">
          <h2 id="leo-upload-heading" className="brain-card-heading">
            Load Your LEO Pass Table (CSV/TSV or JSON)
          </h2>
          <div
            className={`brain-dropzone ${isDragOver ? "is-drag-over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={handleDrop}
            data-testid="leo-dropzone"
          >
            <Upload size={18} aria-hidden="true" className="brain-drop-icon" />
            <p className="brain-drop-title">
              Drop <code>leo_saa_eval.py</code> JSON or any pass CSV/TSV
            </p>
            <p className="brain-drop-hint" id={`${fileInputId}-hint`}>
              Columns: <code>time_min</code>/<code>timestamp_utc</code>/<code>UTC</code>, <code>flux</code>, optional <code>b_field</code> (nT or µT), <code>l_shell</code>, <code>nasa_flag</code>, <code>model_a</code>, <code>model_b</code> (raw signed SVM or [0, 1]), <code>human_label</code>/<code>SAA</code>, <code>pass_id</code>. Runs 100% locally.
            </p>
            <div className="brain-drop-actions">
              <label htmlFor={fileInputId} className="brain-upload-label">
                Choose File
              </label>
              <input
                id={fileInputId}
                type="file"
                accept=".json,.csv,.tsv,.txt"
                className="visually-hidden"
                aria-describedby={`${fileInputId}-hint`}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) processUploadedFile(file);
                  e.target.value = "";
                }}
                data-testid="leo-file-input"
              />
              <button
                type="button"
                className="brain-ghost-btn"
                onClick={handleDownloadSampleCsv}
                data-testid="leo-download-sample-csv"
              >
                <FileSpreadsheet size={13} aria-hidden="true" />
                <span>Sample CSV</span>
              </button>
            </div>
          </div>
          {uploadError && (
            <p className="brain-error-banner" role="alert" data-testid="leo-upload-error">
              {uploadError}
            </p>
          )}
        </section>

        <section className="brain-table-card leo-table-card" aria-labelledby="leo-pass-table-heading">
          <h2 id="leo-pass-table-heading" className="brain-card-heading">
            Accessible Orbital Pass Summary Table ({ruleData.passes.length} passes |{" "}
            {isExploratoryRule ? "Exploratory Hysteresis" : "0.00 Baseline"})
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="leo-pass-table-heading"
            className="leo-table-wrapper"
          >
            <table className="leo-pass-table">
              <caption className="visually-hidden">
                Orbital pass summary with peak flux, Hybrid vs. NASA entry lead and exit lag, and discrepancy flags
              </caption>
              <thead>
                <tr>
                  <th scope="col">Pass ID</th>
                  <th scope="col">Peak Flux</th>
                  <th scope="col" title={LAG_SIGN_CONVENTIONS.entry_lead_lag_min}>
                    Hybrid Entry (det-hum)
                  </th>
                  <th scope="col" title={LAG_SIGN_CONVENTIONS.median_entry_lead_s}>
                    Hybrid Lead (s)
                  </th>
                  <th scope="col" title={LAG_SIGN_CONVENTIONS.median_exit_lag_s}>
                    Hybrid Exit (s)
                  </th>
                  <th scope="col">Audit Status</th>
                </tr>
              </thead>
              <tbody>
                {ruleData.passes.map((p) => {
                  const selected = p.pass_id === activePass?.pass_id;
                  return (
                    <tr key={p.pass_id} className={selected ? "is-selected" : ""}>
                      <th scope="row">
                        <button
                          type="button"
                          className="brain-row-select-btn"
                          aria-pressed={selected}
                          onClick={() => handleSelectPass(p.pass_id, `Selected orbital pass ${p.pass_id}.`)}
                        >
                          {p.pass_id}
                        </button>
                      </th>
                      <td className="is-mono">{Number(p.peak_flux || 0).toFixed(1)}</td>
                      <td className="is-mono" title={LAG_SIGN_CONVENTIONS.entry_lead_lag_min}>
                        {fmtSignedMin(p.metrics?.hybrid_entry_lag_min)}
                      </td>
                      <td className="is-mono" title={LAG_SIGN_CONVENTIONS.median_entry_lead_s}>
                        {fmtSignedSec(p.metrics?.hybrid_entry_lead_s)}
                      </td>
                      <td className="is-mono" title={LAG_SIGN_CONVENTIONS.median_exit_lag_s}>
                        {fmtSignedSec(p.metrics?.hybrid_exit_lag_s)}
                      </td>
                      <td>
                        {p.discrepancy_code ? (
                          <span className={`leo-sev-tag is-${p.discrepancy_severity}`}>
                            {p.discrepancy_code.replace(/_/g, " ")}
                          </span>
                        ) : p.has_human_saa ? (
                          <span className="leo-clean-tag">Verified SAA</span>
                        ) : (
                          <span className="leo-gcr-tag">Quiet GCR</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* SPACEDOS Collaborative Model Comparison CSV Exporter & Validator (Post #264 / Dec 10 Brief) */}
      <section
        className="brain-card leo-spacedos-card"
        aria-labelledby="leo-spacedos-heading"
        data-testid="leo-spacedos-panel"
      >
        <div className="leo-card-head">
          <div>
            <h2 id="leo-spacedos-heading" className="brain-card-heading">
              SPACEDOS Collaborative Model Comparison CSV Exporter &amp; Validator (Dec 31 Freeze / Jan 31 Submission)
            </h2>
            <p className="leo-spacedos-sub">
              Participant Brief schema (Post #264): UTF-8 CSV with exact header{" "}
              <code>model_id,start_utc,end_utc</code>, ISO 8601 UTC timestamps ending in <code>Z</code>, strictly
              sorted by <code>start_utc</code>, positive duration, non-overlapping <code>[start, end)</code> intervals.
            </p>
          </div>
          <span className="leo-boot-pill">Schema v1: [start, end)</span>
        </div>

        {dataset.isIllustrativeDemo && (
          <p className="leo-spacedos-demo-note">
            Synthetic demo active: exported intervals use the synthetic 12-pass demo anchored to{" "}
            <code>{effectiveOriginUtc}</code> for schema/validator testing only. Drop real SPACEDOS telemetry CSV to
            export submission intervals.
          </p>
        )}

        <div className="leo-spacedos-grid">
          <div className="leo-spacedos-controls">
            <label htmlFor={spacedosModelId} className="leo-spacedos-field">
              <span>model_id</span>
              <input
                id={spacedosModelId}
                type="text"
                className="leo-spacedos-input"
                value={spacedosModelName}
                onChange={(e) => setSpacedosModelName(e.target.value)}
                placeholder="gasman_hybrid_000_baseline"
                data-testid="leo-spacedos-model-id"
              />
            </label>

            <label htmlFor={spacedosDetId} className="leo-spacedos-field">
              <span>Detector ({rule})</span>
              <select
                id={spacedosDetId}
                className="leo-cal-select"
                value={spacedosDetector}
                onChange={(e) => setSpacedosDetector(e.target.value)}
                data-testid="leo-spacedos-detector"
              >
                <option value="hybrid">Hybrid (Arm &amp; Confirm)</option>
                <option value="model_b">Model B (Sensor + B/L)</option>
                <option value="model_a">Model A (Sensor)</option>
                <option value="nasa_flag">NASA Flag</option>
              </select>
            </label>

            <label htmlFor={spacedosOriginId} className="leo-spacedos-field">
              <span>UTC Origin (if relative time_min)</span>
              <input
                id={spacedosOriginId}
                type="text"
                className="leo-spacedos-input"
                value={effectiveOriginUtc}
                disabled={Boolean(dataset.summary?.origin_utc)}
                onChange={(e) => setSpacedosOriginUtc(e.target.value)}
                placeholder="2020-11-04T00:00:00Z"
                data-testid="leo-spacedos-origin-utc"
              />
            </label>

            <div className="leo-spacedos-actions">
              <button
                type="button"
                className="brain-action-btn is-primary"
                onClick={handleExportSpacedosCsv}
                data-testid="leo-spacedos-export-btn"
              >
                <Download size={13} aria-hidden="true" />
                <span>Export &amp; Validate SPACEDOS CSV</span>
              </button>
            </div>
          </div>

          <div className="leo-spacedos-validator-box">
            <label htmlFor={spacedosExpectedId} className="leo-spacedos-field">
              <span>Validate Any Submission CSV (optional expected model_id)</span>
              <input
                id={spacedosExpectedId}
                type="text"
                className="leo-spacedos-input"
                value={spacedosExpectedModel}
                onChange={(e) => setSpacedosExpectedModel(e.target.value)}
                placeholder="Optional: enforce exact model_id"
                data-testid="leo-spacedos-expected-model"
              />
            </label>
            <div className="leo-spacedos-actions">
              <label htmlFor={spacedosValInputId} className="brain-upload-label">
                Validate Existing CSV
              </label>
              <input
                id={spacedosValInputId}
                type="file"
                accept=".csv,.txt"
                className="visually-hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleValidateSpacedosFile(file);
                  e.target.value = "";
                }}
                data-testid="leo-spacedos-validate-input"
              />
            </div>
          </div>
        </div>

        {spacedosExportError && (
          <p className="brain-error-banner" role="alert" data-testid="leo-spacedos-error">
            {spacedosExportError}
          </p>
        )}

        {spacedosValidation && (
          <div
            className={`leo-spacedos-report ${spacedosValidation.valid ? "is-valid" : "is-invalid"}`}
            data-testid="leo-spacedos-validation-result"
            role="status"
          >
            <div className="leo-spacedos-report-head">
              <strong>
                {spacedosValidation.valid ? "PASS: Valid SPACEDOS Interval CSV" : "FAIL: Schema Violations Detected"}
              </strong>
              <span>
                {spacedosValidation.sourceName} | {spacedosValidation.row_count} interval(s) | total{" "}
                {Number(spacedosValidation.total_duration_s || 0).toFixed(0)}s | models:{" "}
                {spacedosValidation.model_ids?.join(", ") || "none"}
              </span>
            </div>
            {spacedosValidation.errors?.length > 0 && (
              <ul className="leo-spacedos-error-list">
                {spacedosValidation.errors.map((err, i) => (
                  <li key={`${err.code}-${err.row ?? "hdr"}-${i}`}>
                    <code>{err.code}</code>
                    {err.row ? ` (row ${err.row})` : ""}: {err.message}
                  </li>
                ))}
              </ul>
            )}
            {spacedosValidation.warnings?.length > 0 && (
              <ul className="leo-spacedos-warn-list">
                {spacedosValidation.warnings.map((w, i) => (
                  <li key={`${w.code}-${i}`}>
                    <code>{w.code}</code>: {w.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Direct Interval Scorer against Reference Marks (pass_id,start_utc,end_utc) - v1.3.0 */}
        <div className="leo-interval-scorer" data-testid="leo-interval-scorer">
          <div className="leo-interval-scorer-head">
            <div>
              <h3 className="leo-interval-scorer-title">
                Direct Interval Scorer (<code>pass_id,start_utc,end_utc</code> vs{" "}
                <code>model_id,start_utc,end_utc</code>)
              </h3>
              <p className="leo-spacedos-sub">
                Score any SPACEDOS submission CSV (or the active detector) directly against Martin&apos;s reference
                marks file (<code>pass_id,start_utc,end_utc</code>) locally in your browser - zero data leaves your
                machine.
              </p>
            </div>
            <div className="leo-interval-window-toggle" role="group" aria-label="Scoring UTC window">
              <button
                type="button"
                className={`leo-rule-btn ${intervalWindowPreset === "full" ? "is-active" : ""}`}
                onClick={() => {
                  setIntervalWindowPreset("full");
                  if (intervalRefCsv && intervalPredCsv) {
                    runDirectIntervalScoring(intervalRefCsv, intervalPredCsv, "full");
                  }
                }}
              >
                Full File Span
              </button>
              <button
                type="button"
                className={`leo-rule-btn ${intervalWindowPreset === "test_nov4_7" ? "is-active" : ""}`}
                onClick={() => {
                  setIntervalWindowPreset("test_nov4_7");
                  if (intervalRefCsv && intervalPredCsv) {
                    runDirectIntervalScoring(intervalRefCsv, intervalPredCsv, "test_nov4_7");
                  }
                }}
              >
                Test Split (4 - 7 Nov)
              </button>
            </div>
          </div>

          <div className="leo-interval-scorer-controls">
            <label htmlFor={spacedosRefInputId} className="brain-upload-label">
              {intervalRefCsv ? `Ref: ${intervalRefCsv.name}` : "1. Load Reference Marks CSV"}
            </label>
            <input
              id={spacedosRefInputId}
              type="file"
              accept=".csv,.txt"
              className="visually-hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleLoadReferenceMarksFile(file);
                e.target.value = "";
              }}
              data-testid="leo-interval-ref-input"
            />

            <label htmlFor={spacedosPredInputId} className="brain-upload-label">
              {intervalPredCsv ? `Pred: ${intervalPredCsv.name}` : "2. Load Submission CSV"}
            </label>
            <input
              id={spacedosPredInputId}
              type="file"
              accept=".csv,.txt"
              className="visually-hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleLoadPredictionIntervalsFile(file);
                e.target.value = "";
              }}
              data-testid="leo-interval-pred-input"
            />

            <button
              type="button"
              className="brain-action-btn"
              onClick={handleScoreActiveDetectorAgainstRef}
              disabled={!intervalRefCsv}
              data-testid="leo-interval-score-active-btn"
            >
              Score Active Detector ({spacedosDetector})
            </button>

            {intervalScoreReport && (
              <button
                type="button"
                className="brain-action-btn"
                onClick={handleDownloadIntervalScoreJson}
                data-testid="leo-interval-download-json"
              >
                <Download size={13} aria-hidden="true" />
                <span>Download Score JSON</span>
              </button>
            )}
          </div>

          {intervalScoreError && (
            <p className="brain-error-banner" role="alert" data-testid="leo-interval-error">
              {intervalScoreError}
            </p>
          )}

          {intervalScoreReport && (
            <div className="leo-interval-scorecard" data-testid="leo-interval-scorecard" role="status">
              <div className="leo-spacedos-report-head">
                <strong>
                  Event F1: {intervalScoreReport.metrics.f1.toFixed(4)} (95% CI [
                  {intervalScoreReport.metrics.ci_95.f1[0].toFixed(3)},{" "}
                  {intervalScoreReport.metrics.ci_95.f1[1].toFixed(3)}])
                </strong>
                <span>
                  {intervalScoreReport.predictionName} vs {intervalScoreReport.referenceName} | Span{" "}
                  {Number(intervalScoreReport.window.observed_days || 0).toFixed(2)}d
                </span>
              </div>
              <div className="leo-interval-kpis">
                <span>
                  Precision: <strong>{intervalScoreReport.metrics.precision.toFixed(4)}</strong>
                </span>
                <span>
                  Recall: <strong>{intervalScoreReport.metrics.recall.toFixed(4)}</strong>
                </span>
                <span>
                  Matched (TP):{" "}
                  <strong>
                    {intervalScoreReport.counts.tp}/{intervalScoreReport.counts.reference_passes}
                  </strong>
                </span>
                <span>
                  FA (FP):{" "}
                  <strong>
                    {intervalScoreReport.counts.fp} ({intervalScoreReport.metrics.false_alarms_per_day.toFixed(2)}/d)
                  </strong>
                </span>
                <span>
                  Missed (FN): <strong>{intervalScoreReport.counts.fn}</strong>
                </span>
                <span>
                  Mean IoU:{" "}
                  <strong>
                    {intervalScoreReport.metrics.mean_iou !== null
                      ? intervalScoreReport.metrics.mean_iou.toFixed(3)
                      : "N/A"}
                  </strong>
                </span>
                <span>
                  Med Entry Lead:{" "}
                  <strong>{fmtSignedSec(intervalScoreReport.metrics.median_entry_lead_s)}</strong>
                </span>
                <span>
                  Med Exit Lag:{" "}
                  <strong>{fmtSignedSec(intervalScoreReport.metrics.median_exit_lag_s)}</strong>
                </span>
                <span>
                  Splits / Merges:{" "}
                  <strong>
                    {intervalScoreReport.counts.split_reference_passes} /{" "}
                    {intervalScoreReport.counts.merged_prediction_intervals}
                  </strong>
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Static Footer with Attribution & Epistemic Guardrails */}
      <footer className="leo-footer">
        <p>
          <strong>Method:</strong> {dataset.provenance?.method} |{" "}
          <strong>CLI Harness:</strong>{" "}
          <code>
            python scripts/leo_saa_eval.py --input martin_timeseries.csv --rule merge --export-spacedos-csv
            out_intervals.csv --out leo_eval.json
          </code>{" "}
          |{" "}
          <strong>Direct Interval Score:</strong>{" "}
          <code>
            python scripts/leo_saa_eval.py --reference-intervals martin_marks.csv --score-intervals out_intervals.csv
            --print-summary
          </code>
        </p>
        <p>
          <strong>Epistemic Integrity (NASA OSDR AWG Thread #3665):</strong> Built-in 12-pass dataset is strictly an
          illustrative synthetic simulation - never empirical RadLab, SPACEDOS, or ISS mission telemetry. | Built by
          Gaston Dana (@GasMan), Volunteer Open-Science Contributor to NASA OSDR AWG (not an official NASA product) |{" "}
          <span className="brain-license-inline">MIT License | v1.3.0</span>
        </p>
      </footer>
    </div>
  );
}
