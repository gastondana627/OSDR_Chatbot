import React, { useState } from "react";
import { fetchOsdrMcpStudy, fetchOsdrMcpDegs } from "../../api.js";

export default function EvidenceAuditCard({ evidenceMap, onClose }) {
  const [activeTab, setActiveTab] = useState("metadata"); // "metadata" | "results" | "interpretations" | "scoring"
  const [copiedContract, setCopiedContract] = useState(false);
  const [mcpStudies, setMcpStudies] = useState({});
  const [mcpLoading, setMcpLoading] = useState({});
  const [mcpDegs, setMcpDegs] = useState({});
  const [degLoading, setDegLoading] = useState({});

  if (!evidenceMap) return null;

  const handleInspectLiveKg = async (studyId) => {
    const key = String(studyId || "").toUpperCase();
    if (!key) return;
    setMcpLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await fetchOsdrMcpStudy(key);
      if (res?.study) {
        setMcpStudies((prev) => ({ ...prev, [key]: res.study }));
      }
    } catch (err) {
      setMcpStudies((prev) => ({
        ...prev,
        [key]: { accession: key, found: false, error: err?.message || "MCP lookup failed" },
      }));
    } finally {
      setMcpLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleLoadEmpiricalDegs = async (assayId) => {
    if (!assayId) return;
    setDegLoading((prev) => ({ ...prev, [assayId]: true }));
    try {
      const res = await fetchOsdrMcpDegs(assayId, 10);
      if (res?.degs) {
        setMcpDegs((prev) => ({ ...prev, [assayId]: res.degs }));
      }
    } catch (err) {
      setMcpDegs((prev) => ({
        ...prev,
        [assayId]: { assayId, found: false, error: err?.message || "DEG lookup failed" },
      }));
    } finally {
      setDegLoading((prev) => ({ ...prev, [assayId]: false }));
    }
  };

  const {
    studyMetadata = [],
    observedResults = [],
    interpretationClaims = [],
    scoreBreakdown,
    schemaGuardrails = [],
    schemaContract,
  } = evidenceMap;

  const handleCopyContract = async () => {
    if (!schemaContract) return;
    const payload = JSON.stringify(schemaContract, null, 2);
    let copied = false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(payload);
        copied = true;
      }
    } catch {
      // Fall back to textarea copy below when Clipboard API is restricted
    }
    if (!copied) {
      try {
        const el = document.createElement("textarea");
        el.value = payload;
        el.setAttribute("readonly", "");
        el.style.position = "absolute";
        el.style.left = "-9999px";
        document.body.appendChild(el);
        el.select();
        copied = document.execCommand("copy");
        document.body.removeChild(el);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedContract(true);
      setTimeout(() => setCopiedContract(false), 2200);
    }
  };

  return (
    <div className="awg-evidence-card" data-testid="evidence-audit-card">
      <div className="awg-ev-header">
        <div className="awg-ev-title-wrap">
          <span className="awg-ev-icon">🔬</span>
          <div>
            <h4 className="awg-ev-title">
              NASA OSDR Evidence &amp; Provenance Audit
              <span className="awg-ev-auth-pill">
                Authoritative Grounding
              </span>
            </h4>
            <div className="awg-ev-subtitle">
              Verified against machine-readable OSDR records &amp; peer-reviewed publications
            </div>
          </div>
        </div>
        <div className="awg-ev-header-actions">
          {schemaContract && (
            <button
              type="button"
              onClick={handleCopyContract}
              className={`awg-ev-copy-btn ${copiedContract ? "copied" : ""}`}
              title="Copy machine-readable ingestion schema contract & CV split guardrails as JSON"
            >
              {copiedContract ? "✓ Copied Contract JSON" : "📋 Copy Schema Contract JSON"}
            </button>
          )}
          {onClose && (
            <button
              onClick={onClose}
              className="awg-ev-close-btn"
              title="Close Evidence Audit"
            >
              ×
            </button>
          )}
        </div>
      </div>

      {/* Schema & Validation Guardrails Strip */}
      {schemaGuardrails.length > 0 && (
        <div className="awg-ev-guardrails" aria-label="Schema and Validation Guardrails">
          {schemaGuardrails.map((g, idx) => (
            <div
              key={g.code + idx}
              className={`awg-ev-guardrail-row is-${g.severity || "warning"}`}
            >
              <span className="awg-ev-guardrail-badge">{g.code}</span>
              <div className="awg-ev-guardrail-copy">
                <strong>{g.title}:</strong> {g.detail}
              </div>
            </div>
          ))}
        </div>
      )}

      {schemaContract?.frozenPanelPolicy && (
        <div className="awg-ev-frozen-policy" data-testid="evidence-frozen-policy">
          <span className="awg-ev-frozen-pill">FROZEN PANEL CONTRACT</span>
          <div className="awg-ev-frozen-copy">
            <strong>
              {schemaContract.frozenPanelPolicy.referenceAccession} (
              {schemaContract.frozenPanelPolicy.discoveryPanelSize || 362} genes,{" "}
              {schemaContract.frozenPanelPolicy.discoveryThreshold}):
            </strong>{" "}
            {schemaContract.frozenPanelPolicy.rule}
          </div>
        </div>
      )}

      {/* Tabs */}
      <div className="awg-ev-tabs">
        <button
          onClick={() => setActiveTab("metadata")}
          className={`awg-ev-tab-btn ${activeTab === "metadata" ? "active" : ""}`}
        >
          Verified Metadata ({studyMetadata.length})
        </button>
        <button
          onClick={() => setActiveTab("results")}
          className={`awg-ev-tab-btn ${activeTab === "results" ? "active" : ""}`}
        >
          Observed Results ({observedResults.length})
        </button>
        <button
          onClick={() => setActiveTab("interpretations")}
          className={`awg-ev-tab-btn ${activeTab === "interpretations" ? "active" : ""}`}
        >
          Interpretation &amp; Hypotheses ({interpretationClaims.length})
        </button>
        {scoreBreakdown && (
          <button
            onClick={() => setActiveTab("scoring")}
            className={`awg-ev-tab-btn ${activeTab === "scoring" ? "active" : ""}`}
          >
            Compatibility Breakdown ({scoreBreakdown.totalScore}/100)
          </button>
        )}
      </div>

      {/* Tab: Verified Metadata */}
      {activeTab === "metadata" && (
        <div className="awg-ev-stack">
          {studyMetadata.map((meta, idx) => (
            <div key={meta.study_id + idx} className="awg-ev-panel">
              <div className="awg-ev-panel-top">
                <div className="awg-ev-id-row">
                  <span className="awg-ev-study-id">{meta.study_id}</span>
                  <span
                    className="awg-ev-verified-pill"
                    title="App-level curated manifest check (not an official NASA OSDR record field)"
                  >
                    {meta.dataQuality === "verified"
                      ? "Curated Snapshot · App Heuristic"
                      : meta.dataQuality === "partially_verified"
                        ? "Partial Snapshot · App Heuristic"
                        : "Unresolved · App Heuristic"}
                  </span>
                </div>
                <a
                  href={meta.repositoryUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="awg-ev-link"
                >
                  OSDR Record ↗
                </a>
              </div>

              <div className="awg-ev-meta-grid">
                <div>
                  <span className="awg-ev-label">Organism:</span>{" "}
                  <span className="awg-ev-value">{meta.organism}</span>
                </div>
                <div>
                  <span className="awg-ev-label">Tissue (Exact):</span>{" "}
                  <span className="awg-ev-value">{meta.tissue}</span>
                </div>
                <div>
                  <span className="awg-ev-label">Assay (Verified):</span>{" "}
                  <span className="awg-ev-value">{meta.assay}</span>
                </div>
                <div>
                  <span className="awg-ev-label">Platform:</span>{" "}
                  <span className="awg-ev-value">{meta.platform}</span>
                </div>
                <div>
                  <span className="awg-ev-label">Mission &amp; Factor:</span>{" "}
                  <span className="awg-ev-value">{meta.mission} ({meta.duration})</span>
                </div>
                <div>
                  <span className="awg-ev-label">Factor:</span>{" "}
                  <span className="awg-ev-value">{meta.factor}</span>
                </div>
              </div>
              <div className="awg-ev-source-foot" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <span>Source: {meta.sourceStatement}</span>
                <button
                  type="button"
                  className="ctrl-btn-small"
                  onClick={() => handleInspectLiveKg(meta.study_id)}
                  disabled={Boolean(mcpLoading[meta.study_id])}
                >
                  {mcpLoading[meta.study_id] ? "Querying KG MCP..." : "Inspect Live KG Assays (NASA MCP)"}
                </button>
              </div>
              {mcpStudies[meta.study_id] && (
                <div
                  style={{
                    marginTop: "10px",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid rgba(56, 189, 248, 0.25)",
                    background: "rgba(15, 23, 42, 0.45)",
                    fontSize: "12px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", marginBottom: "6px" }}>
                    <span className="awg-ev-verified-pill">Live GeneLab KG MCP</span>
                    <span style={{ color: "var(--text-muted)" }}>
                      Retrieved UTC: {mcpStudies[meta.study_id].retrievedUtc}
                    </span>
                  </div>
                  {mcpStudies[meta.study_id].error ? (
                    <div style={{ color: "#f87171" }}>{mcpStudies[meta.study_id].error}</div>
                  ) : !mcpStudies[meta.study_id].found ? (
                    <div style={{ color: "var(--text-muted)" }}>
                      Not indexed in NASA GeneLab Differential Omics KG (study metadata remains sourced from OSDR REST/curated manifest).
                    </div>
                  ) : (
                    <>
                      <div style={{ marginBottom: "6px" }}>
                        <strong>{mcpStudies[meta.study_id].projectTitle}</strong> ({mcpStudies[meta.study_id].assays?.length || 0} KG assay(s))
                      </div>
                      {(mcpStudies[meta.study_id].assays || []).map((assay) => {
                        const canLoadDegs = /rna|transcription|deseq2/i.test(
                          `${assay.technology} ${assay.measurement} ${assay.analysisMethod}`
                        );
                        const degData = mcpDegs[assay.assayId];
                        return (
                          <div
                            key={assay.assayId}
                            style={{
                              padding: "6px 8px",
                              marginTop: "6px",
                              borderRadius: "6px",
                              background: "rgba(255,255,255,0.03)",
                              border: "1px solid rgba(255,255,255,0.08)",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                              <div>
                                <code>{assay.assayId}</code> · {assay.analysisMethod || assay.technology} ({assay.factors1} vs. {assay.factors2}; {assay.material1})
                              </div>
                              {canLoadDegs && (
                                <button
                                  type="button"
                                  className="ctrl-btn-small"
                                  onClick={() => handleLoadEmpiricalDegs(assay.assayId)}
                                  disabled={Boolean(degLoading[assay.assayId])}
                                >
                                  {degLoading[assay.assayId] ? "Loading DEGs..." : "Load Empirical Top DEGs"}
                                </button>
                              )}
                            </div>
                            {degData && (
                              <div style={{ marginTop: "8px" }}>
                                <div style={{ fontSize: "11px", color: "#38bdf8", marginBottom: "4px" }}>
                                  Empirical NASA GeneLab KG Output · Not LLM-Synthesized
                                </div>
                                {degData.error ? (
                                  <div style={{ color: "#f87171" }}>{degData.error}</div>
                                ) : (
                                  <pre
                                    style={{
                                      maxHeight: "180px",
                                      overflow: "auto",
                                      padding: "8px",
                                      borderRadius: "6px",
                                      background: "rgba(2, 6, 23, 0.7)",
                                      fontSize: "11px",
                                      whiteSpace: "pre-wrap",
                                    }}
                                  >
                                    {degData.rawMarkdown}
                                  </pre>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Tab: Observed Results */}
      {activeTab === "results" && (
        <div className="awg-ev-stack">
          {observedResults.map((res, idx) => (
            <div key={res.study_id + idx} className="awg-ev-panel">
              <div className="awg-ev-panel-top">
                <div className="awg-ev-id-row">
                  <span className="awg-ev-observed-tag">
                    [OBSERVED RESULT] {res.study_id}
                  </span>
                  <span className="awg-ev-assay-ctx">{res.assayContext}</span>
                </div>
                {res.doi && (
                  <a
                    href={`https://doi.org/${res.doi}`}
                    target="_blank"
                    rel="noreferrer"
                    className="awg-ev-link mono"
                  >
                    DOI: {res.doi} ↗
                  </a>
                )}
              </div>
              <p className="awg-ev-body-copy">{res.finding}</p>
              <div className="awg-ev-citation">
                Citation: {res.sourceReference}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Tab: Interpretation & Hypotheses */}
      {activeTab === "interpretations" && (
        <div className="awg-ev-stack">
          {interpretationClaims.map((claim, idx) => {
            const isHypothesis = claim.subtype === "Hypothesis";
            const isCandidate = claim.subtype === "Candidate follow-up";
            const variantClass = isHypothesis
              ? "is-hypothesis"
              : isCandidate
              ? "is-candidate"
              : "is-interpretation";

            return (
              <div key={claim.topic + idx} className="awg-ev-panel">
                <div className="awg-ev-panel-top">
                  <div className="awg-ev-id-row">
                    <span className={`awg-ev-claim-badge ${variantClass}`}>
                      {claim.badge}
                    </span>
                    <strong className="awg-ev-claim-topic">{claim.topic}</strong>
                  </div>
                </div>
                <p className="awg-ev-body-copy">{claim.claim}</p>
                <div className="awg-ev-rationale">
                  <strong>Rationale:</strong> {claim.rationale}
                </div>
                <div className="awg-ev-caution-box">
                  ⚠️ Epistemic Limit: {claim.epistemicCaution}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Tab: Scoring Breakdown */}
      {activeTab === "scoring" && scoreBreakdown && (
        <div className="awg-ev-stack">
          <div className="awg-ev-panel is-scoring">
            <div className="awg-ev-score-hero">
              <span className="awg-ev-score-hero-label">Total Compatibility Score:</span>
              <span className="awg-ev-score-hero-val">
                {scoreBreakdown.totalScore}/100
              </span>
            </div>
            <div className="awg-ev-readiness">
              Readiness: <strong>{scoreBreakdown.comparisonReadiness}</strong>
            </div>

            {/* Itemized Points */}
            <div className="awg-ev-score-rows">
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">1. Organism Match</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.organismMatch} / 20</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">2. Tissue &amp; Material Overlap</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.tissueOverlap} / 20</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">3. Exposure &amp; Platform Similarity</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.exposurePlatformSimilarity} / 20</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">4. Assay Complementarity</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.assayComplementarity} / 15</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">5. Timepoint &amp; Duration Comparability</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.timepointDurationComparability} / 10</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">6. Control-Design Comparability</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.controlDesignComparability} / 10</span>
              </div>
              <div className="awg-ev-score-row">
                <span className="awg-ev-score-name">7. Publication &amp; Evidence Availability</span>
                <span className="awg-ev-score-pts">{scoreBreakdown.publicationEvidenceAvailability} / 5</span>
              </div>
            </div>

            {/* Why points earned */}
            {scoreBreakdown.whyEarned?.length > 0 && (
              <div className="awg-ev-score-notes earned">
                <div className="awg-ev-notes-heading earned">Points Earned:</div>
                <ul className="awg-ev-notes-list">
                  {scoreBreakdown.whyEarned.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Why points withheld */}
            {scoreBreakdown.whyWithheld?.length > 0 && (
              <div className="awg-ev-score-notes withheld">
                <div className="awg-ev-notes-heading withheld">Points Withheld / Caveats:</div>
                <ul className="awg-ev-notes-list muted">
                  {scoreBreakdown.whyWithheld.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            {schemaContract?.recommendedCvStrategy && (
              <div className="awg-ev-cv-box">
                <strong>Recommended Ingestion / CV Contract:</strong>{" "}
                {schemaContract.recommendedCvStrategy}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
