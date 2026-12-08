import { OSDRStudy } from "./studiesData";
import { getStudyById, getAllStudies, getDiagnostics } from "./osdrClient";
import {
  parseRawAccessions,
  validateAwgAccessions,
  AccessionValidationResult,
  AccessionValidationStatus,
} from "./accessionValidator";
import { getStudyManifest, StudyManifest } from "./studyManifests";

export interface AwgParsedQuery {
  isAwg: boolean;
  action: "guided_chooser" | "random_pair" | "compare" | "analyze" | "summary" | "help" | "meme" | "media_audit" | "radar" | "research_preset" | "multiple_commands_error" | "general";
  explicitStudyIds: string[];
  rawRequestedAccessions?: string[];
  researchPresetId?: string;
  cleanQuery: string;
}

export const CORE_AWG_ACCESSIONS = [
  "OSD-255",
  "OSD-557",
  "OSD-583",
  "OSD-194",
  "OSD-100",
  "OSD-685",
  "OSD-698",
  "OSD-680",
] as const;

export interface AwgResearchPreset {
  id: string;
  title: string;
  accessions: readonly string[];
  researchQuestion: string;
  analysisNotes: string[];
}

export const AWG_RESEARCH_PRESETS: readonly AwgResearchPreset[] = [
  {
    id: "rr9-multimodal-retina",
    title: "RR-9 Multi-Modal Retina Integration",
    accessions: ["OSD-255", "OSD-557", "OSD-583"],
    researchQuestion:
      "Integrate RR-9 retinal RNA-sequencing, ocular structural/histological measurements, and IOP findings while separating study-level observations from cross-modal interpretation.",
    analysisNotes: [
      "Respect the research group's n=16 constraint and distinguish CC1/CC2 controls; do not infer sample sizes or control equivalence beyond the source documentation.",
    ],
  },
  {
    id: "sex-epigenetic-eye",
    title: "Sex & Epigenetic Regulation in Spaceflown Eye",
    accessions: ["OSD-194", "OSD-100", "OSD-255"],
    researchQuestion:
      "Compare sex and epigenetic regulation evidence across these spaceflight eye studies, separating explicitly reported sex, assays, and mission differences from hypotheses.",
    analysisNotes: [
      "Do not infer sex-specific effects unless supported by the study records and analysis.",
      "Distinguish OSD-100 methylation data from transcription profiling and avoid treating cross-mission observations as a matched experiment.",
    ],
  },
  {
    id: "rr18-brain-buoe",
    title: "RR-18 Brain Spatial Transcriptomics & BuOE Rescue",
    accessions: ["OSD-685", "OSD-698"],
    researchQuestion:
      "Compare RR-18 dentate-gyrus and frontal-cortex spatial transcriptomics under spaceflight and BuOE treatment; evaluate what the available evidence supports about rescue.",
    analysisNotes: [
      "Contrast the RR-18 tissues with RR-9 accessions OSD-255 and OSD-557 as cross-mission context, not as a matched cohort.",
      "Discuss MICE-Elastic versus KNN imputation trade-offs as analytical choices; do not imply either method was used unless verified in the source materials.",
    ],
  },
  {
    id: "flight-vs-sans-analog",
    title: "Spaceflight vs. Ground-Based SANS Analogs",
    accessions: ["OSD-680", "OSD-557", "OSD-583"],
    researchQuestion:
      "Contrast OSD-680 rat ground-based hindlimb-unloading MRI with mouse ISS evidence in OSD-557 and OSD-583, clearly separating species, exposure, and assay differences.",
    analysisNotes: [
      "Do not present the ground-based rat model as equivalent to spaceflight or pool measurements across species.",
    ],
  },
];

export function getAwgResearchPreset(id: string): AwgResearchPreset | undefined {
  return AWG_RESEARCH_PRESETS.find((preset) => preset.id === id);
}

export function resolveAwgResearchPreset(id: string): {
  preset: AwgResearchPreset;
  studies: OSDRStudy[];
  missingAccessions: string[];
} | null {
  const preset = getAwgResearchPreset(id);
  if (!preset) return null;

  const studies = preset.accessions
    .map((accession) => getStudyById(accession))
    .filter((study): study is OSDRStudy => Boolean(study));
  const found = new Set(studies.map((study) => study.study_id));
  return {
    preset,
    studies,
    missingAccessions: preset.accessions.filter((accession) => !found.has(accession)),
  };
}

export interface CompatibilityDimensionScore {
  key: string;
  label: string;
  score: number;
  maxScore: number;
  normalized: number;
}

export interface NormalizedDimensionMeanResult {
  activeDimensionCount: number;
  normalizedSum: number;
  normalizedScore: number;
  formulaLabel: string;
}

export function computeNormalizedDimensionMean(
  dimensions: CompatibilityDimensionScore[]
): NormalizedDimensionMeanResult {
  const active = dimensions.filter((d) => Number.isFinite(d.maxScore) && d.maxScore > 0);
  const activeDimensionCount = active.length;
  const normalizedSum = Number(
    active
      .reduce((sum, d) => sum + (Number.isFinite(d.score) ? d.score / d.maxScore : 0), 0)
      .toFixed(6)
  );
  const normalizedScore =
    activeDimensionCount > 0
      ? Number((normalizedSum / activeDimensionCount).toFixed(4))
      : 0;
  return {
    activeDimensionCount,
    normalizedSum,
    normalizedScore,
    formulaLabel: `sum/${activeDimensionCount}`,
  };
}

export interface CompatibilityScoreBreakdown {
  organismMatch: number; // 0 - 20
  tissueOverlap: number; // 0 - 20
  exposurePlatformSimilarity: number; // 0 - 20
  assayComplementarity: number; // 0 - 15
  timepointDurationComparability: number; // 0 - 10
  controlDesignComparability: number; // 0 - 10
  publicationEvidenceAvailability: number; // 0 - 5
  totalScore: number; // 0 - 100
  dimensions: CompatibilityDimensionScore[];
  activeDimensionCount: number;
  normalizedMeanScore: number;
  normalizedFormulaLabel: string;
  whyEarned: string[];
  whyWithheld: string[];
  verifiedFields: string[];
  unresolvedFields: string[];
  comparisonReadiness: "direct-comparison ready" | "contextually complementary" | "hypothesis-generating only";
  whyChosen: string;
  commonScientificAxis: string;
  tags: string[];
}

export interface SchemaGuardrailNotice {
  code:
    | "ZERO_SHARED_ANIMALS"
    | "SAME_MISSION_DISSECTION_SPLIT"
    | "COHORT_BATCH_CONTROLS"
    | "P_GT_N_ANIMAL_DISJOINT"
    | "SPATIAL_ALIGNMENT"
    | "FROZEN_PANEL_FDR_GUARDRAIL";
  severity: "info" | "warning" | "critical";
  title: string;
  detail: string;
}

export interface IngestionSchemaContract {
  contractVersion: "1.0.0";
  pairId: string;
  generatedAt: string;
  sameMission: boolean;
  sharedAnimalsPossible: boolean;
  animalDisjointRequired: boolean;
  recommendedCvStrategy: string;
  cohortControlsDetected: string[];
  spatialAlignmentRequired: boolean;
  frozenPanelPolicy?: {
    referenceAccession: string;
    discoveryPanelSize?: number;
    discoveryThreshold: string;
    rule: string;
  };
  studies: Array<{
    accession: string;
    mission: string;
    missionKey: string;
    platform: string;
    organism: string;
    tissueScope: string[];
    assayModalities: string[];
    sampleCountN: number | null;
    controls: string[];
    doi?: string;
    pmid?: string;
    osdrUrl: string;
  }>;
  guardrails: SchemaGuardrailNotice[];
}

function deriveMissionKey(study: OSDRStudy, manifest: StudyManifest | null): string {
  if (manifest?.validationConstraints?.missionKey) {
    return manifest.validationConstraints.missionKey;
  }
  const src = `${manifest?.mission.name || ""} ${study.mission || ""} ${study.study_id || ""}`.toLowerCase();
  if (src.includes("rr-9") || src.includes("spacex-12") || src.includes("crs-12")) return "RR-9_SPACEX-12";
  if (src.includes("rr-18") || src.includes("spacex-24") || src.includes("crs-24")) return "RR-18_SPACEX-24";
  if (src.includes("mhu-8") || src.includes("spacex-27") || src.includes("crs-27")) return "ISS_MHU-8";
  if (src.includes("rr-1") || src.includes("crs-4")) return "RR-1_SPACEX-4";
  if (src.includes("rr-3") || src.includes("crs-8")) return "RR-3_SPACEX-8";
  if (src.includes("sts-135")) return "STS-135_SHUTTLE";
  if (src.includes("mhu-1")) return "ISS_MHU-1";
  if (src.includes("osd-203") || src.includes("lsda-13471") || src.includes("lsda 13471") || src.includes("0.04 gy")) return "GRD_HLU_LDR_203";
  if (src.includes("lsds-81") || src.includes("lsds-82") || src.includes("lsds-83") || src.includes("head-down tilt")) return "HDT_RAT_ANALOG";
  return (manifest?.mission.name || study.mission || study.study_id)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function extractSampleCountN(study: OSDRStudy, manifest: StudyManifest | null): number | null {
  if (typeof manifest?.validationConstraints?.sampleSizeN === "number") {
    return manifest.validationConstraints.sampleSizeN;
  }
  if (typeof manifest?.organism.sampleCount === "number") {
    return manifest.organism.sampleCount;
  }
  const match = `${study.description || ""} ${study.study_factor || ""}`.match(/\b(\d+)\s+(?:distinct\s+|total\s+|left-eye\s+|right-retina\s+|male\s+|female\s+)?(?:mouse|mice|rat|rats|samples|specimens)\b/i);
  return match ? Number(match[1]) : null;
}

export interface SuggestedAwgPair {
  studyA: OSDRStudy;
  studyB: OSDRStudy;
  studyIds: [string, string];
  title: string;
  tag: string;
  score: number;
  breakdown: CompatibilityScoreBreakdown;
  whyMatched: string;
  commonAxis: string;
}

/**
 * Transparent, itemized AWG compatibility scoring engine for NASA OSDR studies.
 * Strictly calculates:
 * - organism match: 0–20
 * - tissue/material overlap: 0–20
 * - experimental exposure/platform similarity: 0–20
 * - assay complementarity: 0–15
 * - timepoint/duration comparability: 0–10
 * - control-design comparability: 0–10
 * - publication/evidence availability: 0–5
 *
 * Strict anti-hallucination mandate:
 * Never display a score above 90 unless every major metadata field has authoritative evidence
 * and the pair has strong experimental comparability.
 */
function buildCompatibilityDimensions(scores: {
  organismMatch: number;
  tissueOverlap: number;
  exposurePlatformSimilarity: number;
  assayComplementarity: number;
  timepointDurationComparability: number;
  controlDesignComparability: number;
  publicationEvidenceAvailability: number;
}): CompatibilityDimensionScore[] {
  const axes: Array<[string, string, number, number]> = [
    ["organismMatch", "Organism Match", scores.organismMatch, 20],
    ["tissueOverlap", "Tissue & Material Overlap", scores.tissueOverlap, 20],
    ["exposurePlatformSimilarity", "Exposure & Platform Similarity", scores.exposurePlatformSimilarity, 20],
    ["assayComplementarity", "Assay Complementarity", scores.assayComplementarity, 15],
    ["timepointDurationComparability", "Timepoint & Duration Comparability", scores.timepointDurationComparability, 10],
    ["controlDesignComparability", "Control-Design Comparability", scores.controlDesignComparability, 10],
    ["publicationEvidenceAvailability", "Publication & Evidence Availability", scores.publicationEvidenceAvailability, 5],
  ];
  return axes.map(([key, label, score, maxScore]) => ({
    key,
    label,
    score,
    maxScore,
    normalized: maxScore > 0 ? Number((score / maxScore).toFixed(4)) : 0,
  }));
}

export function scoreStudyCompatibility(a: OSDRStudy, b: OSDRStudy): CompatibilityScoreBreakdown {
  if (a.study_id === b.study_id) {
    const zeroDims = buildCompatibilityDimensions({
      organismMatch: 0,
      tissueOverlap: 0,
      exposurePlatformSimilarity: 0,
      assayComplementarity: 0,
      timepointDurationComparability: 0,
      controlDesignComparability: 0,
      publicationEvidenceAvailability: 0,
    });
    const zeroMean = computeNormalizedDimensionMean(zeroDims);
    return {
      organismMatch: 0,
      tissueOverlap: 0,
      exposurePlatformSimilarity: 0,
      assayComplementarity: 0,
      timepointDurationComparability: 0,
      controlDesignComparability: 0,
      publicationEvidenceAvailability: 0,
      totalScore: 0,
      dimensions: zeroDims,
      activeDimensionCount: zeroMean.activeDimensionCount,
      normalizedMeanScore: zeroMean.normalizedScore,
      normalizedFormulaLabel: zeroMean.formulaLabel,
      whyEarned: [],
      whyWithheld: ["Identical study accession cannot be paired for cross-study comparison."],
      verifiedFields: ["study_id"],
      unresolvedFields: [],
      comparisonReadiness: "hypothesis-generating only",
      whyChosen: "Identical study accession; comparisons require two distinct studies.",
      commonScientificAxis: "Single study baseline",
      tags: [],
    };
  }

  const manifestA = getStudyManifest(a.study_id);
  const manifestB = getStudyManifest(b.study_id);

  let organismMatch = 0;
  let tissueOverlap = 0;
  let exposurePlatformSimilarity = 0;
  let assayComplementarity = 0;
  let timepointDurationComparability = 0;
  let controlDesignComparability = 0;
  let publicationEvidenceAvailability = 0;

  const whyEarned: string[] = [];
  const whyWithheld: string[] = [];
  const verifiedFields: string[] = [];
  const unresolvedFields: string[] = [];
  const tags: string[] = [];

  // Track verified metadata
  if (manifestA?.organism.isVerified && manifestB?.organism.isVerified) {
    verifiedFields.push("organism");
  }
  if (manifestA?.tissueMaterial.isVerified && manifestB?.tissueMaterial.isVerified) {
    verifiedFields.push("tissue_material");
  }
  if (manifestA?.mission.isVerified && manifestB?.mission.isVerified) {
    verifiedFields.push("mission_platform");
  }
  if (manifestA?.experimentalGroups.isVerified && manifestB?.experimentalGroups.isVerified) {
    verifiedFields.push("experimental_groups");
  }

  if (manifestA?.unresolvedFields?.length) {
    unresolvedFields.push(...manifestA.unresolvedFields.map(f => `${a.study_id}: ${f}`));
  }
  if (manifestB?.unresolvedFields?.length) {
    unresolvedFields.push(...manifestB.unresolvedFields.map(f => `${b.study_id}: ${f}`));
  }

  // 1. Organism match: 0-20
  const orgA = (a.organism || "").toLowerCase();
  const orgB = (b.organism || "").toLowerCase();
  if (orgA.includes("mus musculus") && orgB.includes("mus musculus")) {
    organismMatch = 20;
    whyEarned.push("Same species (Mus musculus C57BL/6) (+20/20)");
    tags.push("Matched Species (Mus musculus)");
  } else if (orgA.includes("rattus") && orgB.includes("rattus")) {
    organismMatch = 20;
    whyEarned.push("Same species (Rattus norvegicus) (+20/20)");
    tags.push("Matched Species (Rattus norvegicus)");
  } else if (
    (orgA.includes("rattus") || orgA.includes("rat") || orgA.includes("mouse") || orgA.includes("mus")) &&
    (orgB.includes("rattus") || orgB.includes("rat") || orgB.includes("mouse") || orgB.includes("mus"))
  ) {
    organismMatch = 14;
    whyEarned.push("Cross-rodent mammalian model (Rat vs Mouse) (+14/20)");
    whyWithheld.push("Interspecies extrapolation required between rat and mouse biology (-6)");
    tags.push("Cross-Rodent Model Orthology");
  } else {
    organismMatch = 6;
    whyEarned.push("Distantly related or human-model pair (+6/20)");
    whyWithheld.push("Substantial cross-species divergence (-14)");
  }

  // 2. Tissue / material overlap: 0-20
  const tissueA = (a.material_type || "").toLowerCase();
  const tissueB = (b.material_type || "").toLowerCase();
  const retinaA = tissueA.includes("retina");
  const retinaB = tissueB.includes("retina");
  const opticA = tissueA.includes("optic");
  const opticB = tissueB.includes("optic");
  const brainA = tissueA.includes("brain") || tissueA.includes("dentate") || tissueA.includes("cortex");
  const brainB = tissueB.includes("brain") || tissueB.includes("dentate") || tissueB.includes("cortex");
  const eyeA = tissueA.includes("eye") || retinaA || opticA;
  const eyeB = tissueB.includes("eye") || retinaB || opticB;

  if (retinaA && retinaB) {
    tissueOverlap = 20;
    whyEarned.push("Direct tissue match: isolated/mapped neural retina in both studies (+20/20)");
    tags.push("Matched Retinal Tissue");
  } else if ((retinaA && eyeB) || (eyeA && retinaB)) {
    tissueOverlap = 16;
    whyEarned.push("Close anatomical match: Whole eye globe vs isolated retina (+16/20)");
    whyWithheld.push("Whole eye includes non-retinal ocular structures (cornea, sclera, lens) creating dilution (-4)");
    tags.push("Ocular Anatomical Overlap");
  } else if (brainA && brainB) {
    tissueOverlap = 16;
    whyEarned.push("Matched central nervous organ system (Brain subregions: Dentate Gyrus / Frontal Cortex) (+16/20)");
    whyWithheld.push("Distinct brain anatomical ROIs require spatial coordinate/region alignment (-4)");
    tags.push("Brain Spatial Subregions");
  } else if (opticA || opticB) {
    tissueOverlap = 14;
    whyEarned.push("Neuro-visual tract pairing (Optic nerve / Sheath with Ocular structures) (+14/20)");
    whyWithheld.push("Distinct anatomical sub-compartments along visual pathway (-6)");
    tags.push("Visual Pathway Complement");
  } else if (tissueA.includes("subdural") || tissueB.includes("subdural") || tissueA.includes("csf") || tissueB.includes("csf")) {
    tissueOverlap = 12;
    whyEarned.push("Fluid compartment / intracranial space with ocular system (+12/20)");
    whyWithheld.push("Systemic / cerebrospinal compartment vs ocular tissue (-8)");
  } else {
    tissueOverlap = 5;
    whyWithheld.push("Divergent tissue targets across anatomical compartments (-15)");
  }

  // 3. Experimental exposure / platform similarity: 0-20
  const platA = manifestA?.mission.platform || (a.mission.toLowerCase().includes("iss") ? "ISS" : a.mission.toLowerCase().includes("shuttle") ? "Space Shuttle" : "Ground-based Analog");
  const platB = manifestB?.mission.platform || (b.mission.toLowerCase().includes("iss") ? "ISS" : b.mission.toLowerCase().includes("shuttle") ? "Space Shuttle" : "Ground-based Analog");

  const missionKeyA = deriveMissionKey(a, manifestA);
  const missionKeyB = deriveMissionKey(b, manifestB);
  const isSameMission = Boolean(missionKeyA && missionKeyB && missionKeyA === missionKeyB);

  if (platA === platB && platA === "ISS") {
    if (isSameMission) {
      exposurePlatformSimilarity = 20;
      whyEarned.push(`Matched ISS spaceflight mission cohort (${missionKeyA.replace(/_/g, " / ")}) (+20/20)`);
      tags.push("Same ISS Mission Cohort");
    } else {
      exposurePlatformSimilarity = 16;
      whyEarned.push("Shared orbital environment: International Space Station (ISS) microgravity (+16/20)");
      whyWithheld.push(`Distinct ISS missions (${missionKeyA} vs ${missionKeyB}) with zero shared animal subjects (-4)`);
      tags.push("Cross-Mission ISS (0 Shared Animals)");
    }
  } else if (platA === platB && platA === "Ground-based Analog") {
    if (isSameMission) {
      exposurePlatformSimilarity = 20;
      whyEarned.push("Identical ground analog protocol cohort (+20/20)");
      tags.push("Matched Ground Analog Cohort");
    } else {
      exposurePlatformSimilarity = 15;
      whyEarned.push("Both studies evaluate ground-based spaceflight analogs (+15/20)");
      whyWithheld.push(`Distinct ground analog protocols (${missionKeyA} vs ${missionKeyB}) with zero shared animal subjects (-5)`);
      tags.push("Cross-Protocol Ground Analogs (0 Shared Animals)");
    }
  } else if ((platA === "ISS" && platB === "Space Shuttle") || (platA === "Space Shuttle" && platB === "ISS")) {
    exposurePlatformSimilarity = 15;
    whyEarned.push("Orbital spaceflight environment (ISS vs Space Shuttle) with zero shared animals (+15/20)");
    whyWithheld.push("Different vehicle flight profiles, mission cohorts, and atmospheric habitat conditions (-5)");
    tags.push("Orbital Flight Profiles");
  } else if ((platA === "ISS" && platB === "Ground-based Analog") || (platA === "Ground-based Analog" && platB === "ISS")) {
    exposurePlatformSimilarity = 12;
    whyEarned.push("True flight vs grounded terrestrial microgravity analog (zero shared animals) (+12/20)");
    whyWithheld.push("Ground analogs lack space radiation and true free-fall physics (-8)");
    tags.push("Flight vs Ground Analog");
  } else {
    exposurePlatformSimilarity = 8;
    whyWithheld.push("Heterogeneous exposure protocols (-12)");
  }

  // 4. Assay complementarity: 0-15
  const assayStrA = `${a.assay_measurement} ${a.assay_technology} ${a.assay_platform}`.toLowerCase();
  const assayStrB = `${b.assay_measurement} ${b.assay_technology} ${b.assay_platform}`.toLowerCase();

  const isSpatialA = assayStrA.includes("spatial") || assayStrA.includes("geomx");
  const isSpatialB = assayStrB.includes("spatial") || assayStrB.includes("geomx");
  const isMicroarrayA = assayStrA.includes("microarray");
  const isMicroarrayB = assayStrB.includes("microarray");
  const isBulkRnaA = !isSpatialA && !isMicroarrayA && (assayStrA.includes("rna") || assayStrA.includes("transcript"));
  const isBulkRnaB = !isSpatialB && !isMicroarrayB && (assayStrB.includes("rna") || assayStrB.includes("transcript"));
  const isAnyTranscriptA = isSpatialA || isBulkRnaA || isMicroarrayA;
  const isAnyTranscriptB = isSpatialB || isBulkRnaB || isMicroarrayB;
  const isIopOrHistoA = assayStrA.includes("iop") || assayStrA.includes("tonometry") || assayStrA.includes("histolog") || assayStrA.includes("micro-ct") || assayStrA.includes("immunostain") || assayStrA.includes("immunofluorescence") || assayStrA.includes("microscopy");
  const isIopOrHistoB = assayStrB.includes("iop") || assayStrB.includes("tonometry") || assayStrB.includes("histolog") || assayStrB.includes("micro-ct") || assayStrB.includes("immunostain") || assayStrB.includes("immunofluorescence") || assayStrB.includes("microscopy");
  const isPhysioIopA = assayStrA.includes("iop") || assayStrA.includes("tonometry");
  const isPhysioIopB = assayStrB.includes("iop") || assayStrB.includes("tonometry");
  const isMriA = assayStrA.includes("mri") || assayStrA.includes("oct");
  const isMriB = assayStrB.includes("mri") || assayStrB.includes("oct");
  const isIcpA = assayStrA.includes("telemetry") || assayStrA.includes("intracranial pressure");
  const isIcpB = assayStrB.includes("telemetry") || assayStrB.includes("intracranial pressure");

  if ((isBulkRnaA && isIopOrHistoB) || (isIopOrHistoA && isBulkRnaB)) {
    assayComplementarity = 15;
    whyEarned.push("High multi-modal synergy: Retinal RNA-seq paired with ocular IOP/Micro-CT/histopathology (+15/15)");
    tags.push("Transcriptomics × Imaging/Physiology");
  } else if ((isMriA && isIcpB) || (isIcpA && isMriB)) {
    assayComplementarity = 15;
    whyEarned.push("Structural MRI imaging paired with continuous invasive ICP telemetry (+15/15)");
    tags.push("MRI Morphometry × ICP Telemetry");
  } else if ((isPhysioIopA && isIopOrHistoB && !isPhysioIopB) || (isPhysioIopB && isIopOrHistoA && !isPhysioIopA)) {
    assayComplementarity = 12;
    whyEarned.push("Complementary structural Micro-CT/histopathology paired with IOP tonometry & BRB immunohistochemistry (+12/15)");
    whyWithheld.push("Both arms capture physiological/imaging phenotypes without transcriptional sequencing (-3)");
    tags.push("IOP Physiology × Micro-CT/Histology");
  } else if (isIopOrHistoA && isIopOrHistoB) {
    assayComplementarity = 12;
    whyEarned.push("Complementary ocular structural imaging, histology, and barrier immunofluorescence endpoints (+12/15)");
    whyWithheld.push("Both cohorts measure imaging/histopathological endpoints without transcriptional sequencing (-3)");
    tags.push("Micro-CT/Histology × Fluorescence Microscopy");
  } else if (isSpatialA && isSpatialB) {
    assayComplementarity = 14;
    whyEarned.push("Matched Nanostring GeoMx DSP spatial transcriptomics across anatomical brain regions (+14/15)");
    whyWithheld.push("Cross-slide / ROI coordinate alignment required before pooled modeling (-1)");
    tags.push("GeoMx Spatial × Spatial");
  } else if ((isSpatialA && isBulkRnaB) || (isBulkRnaA && isSpatialB)) {
    assayComplementarity = 12;
    whyEarned.push("Cross-resolution transcriptomics: Bulk Illumina RNA-seq bridged with Nanostring GeoMx DSP Spatial (+12/15)");
    whyWithheld.push("Resolution/scale mismatch between bulk retinal RNA-seq and GeoMx spatial ROIs (-3)");
    tags.push("Bulk RNA-seq × Spatial DSP");
  } else if (((isBulkRnaA || isSpatialA) && isMicroarrayB) || (isMicroarrayA && (isBulkRnaB || isSpatialB))) {
    assayComplementarity = 12;
    whyEarned.push("Cross-technology transcriptomic co-profiling (Sequencing vs Microarray) (+12/15)");
    whyWithheld.push("Cross-platform dynamic range differences between microarray and sequencing (-3)");
    tags.push("Sequencing × Microarray");
  } else if (isAnyTranscriptA && isAnyTranscriptB) {
    assayComplementarity = 13;
    if (isSameMission) {
      whyEarned.push("Matched-mission multi-tissue transcriptomic co-profiling (+13/15)");
      tags.push("Within-Mission RNA-seq Profiling");
    } else {
      whyEarned.push("Direct transcriptomic cross-mission replication (+13/15)");
      tags.push("Direct RNA-seq Replication");
    }
  } else {
    assayComplementarity = 10;
    whyEarned.push("Complementary investigative modalities (+10/15)");
  }

  // 5. Timepoint / duration comparability: 0-10
  const durStrA = (manifestA?.mission.duration || a.study_factor || "").toLowerCase();
  const durStrB = (manifestB?.mission.duration || b.study_factor || "").toLowerCase();

  const is30sA = /\b3[0-9]\s*[- ]?d/i.test(durStrA) || durStrA.includes("30") || durStrA.includes("34") || durStrA.includes("35") || durStrA.includes("37");
  const is30sB = /\b3[0-9]\s*[- ]?d/i.test(durStrB) || durStrB.includes("30") || durStrB.includes("34") || durStrB.includes("35") || durStrB.includes("37");
  const isShortA = durStrA.includes("13") || durStrA.includes("14");
  const isShortB = durStrB.includes("13") || durStrB.includes("14");

  if (is30sA && is30sB) {
    timepointDurationComparability = 10;
    whyEarned.push("Synchronized long-duration spaceflight (~30–37 days on-orbit) (+10/10)");
    tags.push("Matched Duration (~30-37d)");
  } else if ((is30sA && isShortB) || (isShortA && is30sB)) {
    timepointDurationComparability = 6;
    whyEarned.push("Temporal comparison: Short (13d) vs Long (~35d) exposure (+6/10)");
    whyWithheld.push("Substantial duration divergence (acute 13-day shuttle vs chronic 35-day ISS) (-4)");
    tags.push("Temporal Duration Contrast");
  } else {
    timepointDurationComparability = 7;
    whyEarned.push("Moderately comparable exposure timeframes (+7/10)");
  }

  // 6. Control-design comparability: 0-10
  const ctrlA = manifestA?.experimentalGroups.controls || [];
  const ctrlB = manifestB?.experimentalGroups.controls || [];
  const hasAemGroundA = ctrlA.some(c => c.toLowerCase().includes("ground") || c.toLowerCase().includes("aem") || c.toLowerCase().includes("saline"));
  const hasAemGroundB = ctrlB.some(c => c.toLowerCase().includes("ground") || c.toLowerCase().includes("aem") || c.toLowerCase().includes("saline"));
  const factStrA = `${(manifestA?.experimentalGroups.factors || []).join(" ")} ${a.study_factor}`.toLowerCase();
  const factStrB = `${(manifestB?.experimentalGroups.factors || []).join(" ")} ${b.study_factor}`.toLowerCase();
  const hasDrugTxA = factStrA.includes("buoe") || factStrA.includes("inhibitor") || factStrA.includes("treatment");
  const hasDrugTxB = factStrB.includes("buoe") || factStrB.includes("inhibitor") || factStrB.includes("treatment");
  const asymmetricTreatment = hasDrugTxA !== hasDrugTxB;

  const compMetaA = `${(manifestA?.experimentalGroups.factors || []).join(" ")} ${a.study_factor}`.toLowerCase();
  const compMetaB = `${(manifestB?.experimentalGroups.factors || []).join(" ")} ${b.study_factor}`.toLowerCase();
  const isPreflightPostflightA = compMetaA.includes("pre-flight vs. post-flight") || compMetaA.includes("postflight vs. preflight");
  const isPreflightPostflightB = compMetaB.includes("pre-flight vs. post-flight") || compMetaB.includes("postflight vs. preflight");
  const hasComparatorMismatch = isPreflightPostflightA !== isPreflightPostflightB;

  if (hasComparatorMismatch) {
    controlDesignComparability = 8;
    whyEarned.push("Ground habitat controls exist in mission metadata, though primary empirical comparators differ (+8/10)");
    whyWithheld.push("Primary empirical comparators differ (postflight vs. preflight longitudinal baseline vs. flight vs. ground control) (-2)");
  } else if (hasAemGroundA && hasAemGroundB && !asymmetricTreatment) {
    controlDesignComparability = 10;
    whyEarned.push("Standardized environmental ground habitat controls (Flight/Ground/Cohort Control design aligned) (+10/10)");
    tags.push("Aligned Ground & Cohort Controls");
  } else if (hasAemGroundA && hasAemGroundB && asymmetricTreatment) {
    controlDesignComparability = 8;
    whyEarned.push("Ground baseline controls present in both cohorts (+8/10)");
    whyWithheld.push("Asymmetric multi-factor pharmacological/countermeasure arm (e.g., BuOE or inhibitor) present in only one study (-2)");
  } else {
    controlDesignComparability = 8;
    whyEarned.push("Parallel baseline controls present (+8/10)");
  }

  // 7. Publication / evidence availability: 0-5
  const hasDoiA = Boolean(manifestA?.linkedPublications?.[0]?.doi || a.doi);
  const hasDoiB = Boolean(manifestB?.linkedPublications?.[0]?.doi || b.doi);

  if (hasDoiA && hasDoiB) {
    publicationEvidenceAvailability = 5;
    whyEarned.push("Peer-reviewed DOI/PMID publication evidence verified for both accessions (+5/5)");
    tags.push("Dual Peer-Reviewed Citations");
  } else if (hasDoiA || hasDoiB) {
    publicationEvidenceAvailability = 3;
    whyEarned.push("Repository DOI verified for one study (+3/5)");
    whyWithheld.push("One study relies solely on repository metadata without linked external DOI (-2)");
  } else {
    publicationEvidenceAvailability = 2;
    whyWithheld.push("Limited external publication DOI links (-3)");
  }

  let totalScore =
    organismMatch +
    tissueOverlap +
    exposurePlatformSimilarity +
    assayComplementarity +
    timepointDurationComparability +
    controlDesignComparability +
    publicationEvidenceAvailability;

  // Strict anti-hallucination cap: Never display >90 unless fully verified authoritative metadata
  if (totalScore > 90) {
    const fullyVerified =
      (manifestA?.confidence === "verified" || a.data_quality === "verified") &&
      (manifestB?.confidence === "verified" || b.data_quality === "verified") &&
      organismMatch >= 20 &&
      tissueOverlap >= 16;
    if (!fullyVerified) {
      totalScore = 89;
      whyWithheld.push("Score capped at 89: Requires full dual-study verified metadata and exact species match.");
    }
  }

  const isCrossModal =
    (isBulkRnaA && isIopOrHistoB) ||
    (isIopOrHistoA && isBulkRnaB) ||
    (isMriA && isIcpB) ||
    (isIcpA && isMriB) ||
    (isPhysioIopA && !isPhysioIopB) ||
    (isPhysioIopB && !isPhysioIopA) ||
    isSpatialA !== isSpatialB ||
    ((isBulkRnaA || isSpatialA) && isMicroarrayB) ||
    (isMicroarrayA && (isBulkRnaB || isSpatialB));

  let comparisonReadiness: CompatibilityScoreBreakdown["comparisonReadiness"] = "contextually complementary";
  if (totalScore >= 80 && !isCrossModal && !hasComparatorMismatch && tissueOverlap >= 16) {
    comparisonReadiness = "direct-comparison ready";
  } else if (totalScore >= 60) {
    comparisonReadiness = "contextually complementary";
    if (totalScore >= 80) {
      whyWithheld.push(
        "Readiness labeled 'contextually complementary' rather than 'direct-comparison ready' because tissue compartments, assay modalities, or empirical comparators differ; causality cannot be inferred."
      );
    }
  } else {
    comparisonReadiness = "hypothesis-generating only";
  }

  const commonScientificAxis = deriveScientificAxis(a, b);
  const whyChosen = `${commonScientificAxis} (${totalScore}/100 - ${comparisonReadiness})`;
  const dimensions = buildCompatibilityDimensions({
    organismMatch,
    tissueOverlap,
    exposurePlatformSimilarity,
    assayComplementarity,
    timepointDurationComparability,
    controlDesignComparability,
    publicationEvidenceAvailability,
  });
  const normSummary = computeNormalizedDimensionMean(dimensions);

  return {
    organismMatch,
    tissueOverlap,
    exposurePlatformSimilarity,
    assayComplementarity,
    timepointDurationComparability,
    controlDesignComparability,
    publicationEvidenceAvailability,
    totalScore,
    dimensions,
    activeDimensionCount: normSummary.activeDimensionCount,
    normalizedMeanScore: normSummary.normalizedScore,
    normalizedFormulaLabel: normSummary.formulaLabel,
    whyEarned,
    whyWithheld,
    verifiedFields,
    unresolvedFields,
    comparisonReadiness,
    whyChosen,
    commonScientificAxis,
    tags,
  };
}

function deriveScientificAxis(a: OSDRStudy, b: OSDRStudy): string {
  const normA = a.study_id.toUpperCase();
  const normB = b.study_id.toUpperCase();
  const pairSet = new Set([normA, normB]);

  if (pairSet.has("OSD-583") && pairSet.has("OSD-255")) {
    return "RR-9 Dual-Cohort Convergence: Ocular IOP Tonometry (OSD-583) × Right-Retina RNA-seq (OSD-255)";
  }
  if (pairSet.has("OSD-557") && pairSet.has("OSD-255")) {
    return "RR-9 Left/Right Eye Bridge: Micro-CT & 4-HNE/PNA Histology (OSD-557) × Right-Retina RNA-seq (OSD-255)";
  }
  if (pairSet.has("OSD-583") && pairSet.has("OSD-557")) {
    return "RR-9 Dual-Cohort Imaging & Physiology: IOP Tonometry (OSD-583) × Micro-CT & 4-HNE/PNA Histology (OSD-557)";
  }
  if (pairSet.has("OSD-685") && pairSet.has("OSD-698")) {
    return "RR-18 / SpaceX-24 Brain GeoMx Spatial Transcriptomics: Dentate Gyrus (OSD-685) × Frontal Cortex (OSD-698)";
  }
  if (pairSet.has("OSD-255") && (pairSet.has("OSD-685") || pairSet.has("OSD-698"))) {
    const brainId = pairSet.has("OSD-685") ? "OSD-685" : "OSD-698";
    return `Cross-Mission Oxidative & Neural Bridge: RR-9 Retina RNA-seq (OSD-255) × RR-18 Brain GeoMx Spatial (${brainId}) - Zero Shared Animals`;
  }
  if (pairSet.has("OSD-100") && pairSet.has("OSD-194")) {
    return "Cross-Mission Spaceflight Comparison: RR-1 Eye Omics (OSD-100) vs RR-3 CASIS Retina (OSD-194)";
  }
  if (pairSet.has("OSD-679") && pairSet.has("OSD-680")) {
    return "Cephalad Fluid Shift In Vivo Diagnostics: Ocular OCT & IOP (OSD-679) × Optic Nerve MRI (OSD-680)";
  }
  if (pairSet.has("OSD-680") && pairSet.has("OSD-681")) {
    return "Neuro-Visual Pressure Dynamics: Optic Nerve MRI (OSD-680) × Telemetric ICP (OSD-681)";
  }
  if (pairSet.has("OSD-87") && pairSet.has("OSD-583")) {
    return "Spaceflight Temporal Progression: Shuttle STS-135 13d (OSD-87) vs ISS RR-9 35d IOP Tonometry (OSD-583)";
  }
  if (pairSet.has("OSD-255") && pairSet.has("OSD-758")) {
    return "Cross-Mission Frozen Panel Replication: RR-9 Microgravity Retina (OSD-255) × MHU-8 Artificial Gravity Titration (OSD-758) - Zero Shared Animals";
  }
  if (pairSet.has("OSD-255") && pairSet.has("OSD-203")) {
    return "Flight vs. Ground Analog Translation: RR-9 Retina RNA-seq (OSD-255) × Longitudinal HLU + 0.04 Gy LDR RNA-seq/RRBS (OSD-203) - Zero Shared Animals";
  }
  if (pairSet.has("OSD-758") && pairSet.has("OSD-759")) {
    return "MHU-8 / SpaceX CRS-27 Artificial Gravity Dose-Response: Retina (OSD-758) × Optic Nerve (OSD-759)";
  }
  if (pairSet.has("OSD-557") && pairSet.has("OSD-568")) {
    return "RR-9 Ocular Imaging & Barrier Endpoints: Micro-CT & 4-HNE/PNA (OSD-557) × TUNEL/PECAM-1/ZO-1 Microscopy (OSD-568)";
  }
  return `${a.study_factor} and ${b.study_factor} Comparative Adaptation Analysis`;
}

export function getSuggestedAwgPairs(): SuggestedAwgPair[] {
  const all = getAllStudies();
  const candidates: Array<[string, string, string]> = [
    ["OSD-583", "OSD-255", "RR-9 Dual-Cohort: Ocular IOP Tonometry × Retina RNA-seq"],
    ["OSD-557", "OSD-255", "RR-9 Eye Bridge: Micro-CT & 4-HNE/PNA Histology × Retina RNA-seq"],
    ["OSD-685", "OSD-698", "RR-18 Brain Spatial Transcriptomics: Dentate Gyrus × Frontal Cortex"],
    ["OSD-100", "OSD-194", "Cross-Mission ISS Comparison: RR-1 Eye Omics × RR-3 CASIS Retina"],
    ["OSD-679", "OSD-680", "Ground SANS Analog: Ocular OCT/IOP × Optic Nerve MRI"],
    ["OSD-680", "OSD-681", "Head-Down Tilt Analog: Optic Nerve MRI × Telemetric ICP"],
    ["OSD-87", "OSD-583", "Shuttle STS-135 (13d) vs ISS RR-9 (35d) Ocular Adaptation"],
    ["OSD-758", "OSD-759", "MHU-8 Artificial Gravity (0g/0.33g/0.67g/1g): Retina × Optic Nerve"],
    ["OSD-255", "OSD-758", "Cross-Mission Replication: RR-9 Retina (OSD-255) × MHU-8 Centrifugation (OSD-758)"],
    ["OSD-255", "OSD-203", "Flight vs. Ground Analog: RR-9 Retina × Longitudinal HLU + 0.04 Gy LDR (OSD-203)"],
  ];

  const suggested: SuggestedAwgPair[] = [];

  for (const [idA, idB, customTitle] of candidates) {
    const studyA = getStudyById(idA);
    const studyB = getStudyById(idB);
    if (!studyA || !studyB) continue;

    const breakdown = scoreStudyCompatibility(studyA, studyB);
    suggested.push({
      studyA,
      studyB,
      studyIds: [idA, idB],
      title: customTitle,
      tag: breakdown.comparisonReadiness,
      score: breakdown.totalScore,
      breakdown,
      whyMatched: breakdown.whyChosen,
      commonAxis: breakdown.commonScientificAxis,
    });
  }

  suggested.sort((a, b) => b.score - a.score);
  return suggested;
}

export function selectRandomCompatiblePair(excludeIds: string[] = []): {
  studyA: OSDRStudy;
  studyB: OSDRStudy;
  score: number;
  breakdown: CompatibilityScoreBreakdown;
  whyChosen: string;
  commonScientificAxis: string;
  tags: string[];
} {
  const suggested = getSuggestedAwgPairs();
  const available = suggested.filter(
    (p) =>
      !excludeIds.includes(p.studyA.study_id) ||
      !excludeIds.includes(p.studyB.study_id)
  );

  const pool = available.length > 0 ? available : suggested;
  const topSlice = pool.slice(0, Math.min(5, pool.length));
  const selected = topSlice[Math.floor(Math.random() * topSlice.length)] || suggested[0];

  return {
    studyA: selected.studyA,
    studyB: selected.studyB,
    score: selected.score,
    breakdown: selected.breakdown,
    whyChosen: selected.whyMatched,
    commonScientificAxis: selected.commonAxis,
    tags: selected.breakdown.tags,
  };
}

export function parseAwgQuery(rawMessage: string): AwgParsedQuery {
  const text = rawMessage.trim();
  const lower = text.toLowerCase();

  const slashCommandMatches = text.match(/(?:^|\s)\/(?:awg|compare|meme|help|analyze|media|audit|summary)/gi);
  if (slashCommandMatches && slashCommandMatches.length > 1) {
    return {
      isAwg: true,
      action: "multiple_commands_error",
      explicitStudyIds: [],
      rawRequestedAccessions: [],
      cleanQuery: text,
    };
  }

  const isAwgPrefix =
    lower.startsWith("/awg") ||
    lower.startsWith("!awg") ||
    lower.startsWith("awg:") ||
    lower === "awg";

  const rawRequestedAccessions = parseRawAccessions(text);
  const explicitStudyIds = Array.from(new Set(rawRequestedAccessions));
  const researchPresetId = lower.match(/^\/awg\s+preset\s+([a-z0-9-]+)$/)?.[1];

  if (!isAwgPrefix && rawRequestedAccessions.length < 2 && !lower.includes("awg compare") && !lower.includes("compare study")) {
    return {
      isAwg: false,
      action: "general",
      explicitStudyIds,
      rawRequestedAccessions,
      cleanQuery: text,
    };
  }

  let action: AwgParsedQuery["action"] = "compare";

  if (researchPresetId) {
    action = "research_preset";
  } else if (
    lower === "/awg" ||
    lower === "!awg" ||
    lower === "awg" ||
    lower === "awg:" ||
    lower === "/awg chooser" ||
    lower === "/awg guide" ||
    lower === "/awg menu"
  ) {
    action = "guided_chooser";
  } else if (
    lower === "/awg help" ||
    lower === "!awg help" ||
    lower.startsWith("/awg -h") ||
    lower.startsWith("/awg --help") ||
    lower === "/awg ?"
  ) {
    action = "help";
  } else if (
    lower === "/awg radar" ||
    lower === "!awg radar" ||
    lower === "awg radar" ||
    lower.startsWith("/awg radar ") ||
    lower.startsWith("!awg radar ") ||
    lower.startsWith("awg radar ") ||
    lower === "/awg latest" ||
    lower.startsWith("/awg latest ") ||
    lower === "/awg updates" ||
    lower.startsWith("/awg updates ") ||
    lower === "/awg quarterly" ||
    lower.startsWith("/awg quarterly ") ||
    lower === "/awg leads" ||
    lower.startsWith("/awg leads ")
  ) {
    action = "radar";
  } else if (
    lower === "/awg random" ||
    lower === "/awg roll" ||
    lower === "/awg pick random" ||
    lower === "/awg auto" ||
    lower.startsWith("/awg random") ||
    lower.startsWith("/awg roll")
  ) {
    action = "random_pair";
  } else if (
    lower === "/awg meme" ||
    lower === "!awg meme" ||
    lower === "awg meme" ||
    lower.startsWith("/awg meme") ||
    lower.startsWith("!awg meme") ||
    lower.startsWith("awg meme")
  ) {
    action = "meme";
  } else if (
    lower === "/awg media audit" ||
    lower === "!awg media audit" ||
    lower === "awg media audit" ||
    lower.startsWith("/awg media audit") ||
    lower.startsWith("!awg media audit") ||
    lower.startsWith("awg media audit") ||
    lower === "/awg audit" ||
    lower === "!awg audit" ||
    lower.startsWith("/awg audit")
  ) {
    action = "media_audit";
  } else if (lower.includes("summary") || lower.includes("overview")) {
    action = "summary";
  } else if (isAwgPrefix && rawRequestedAccessions.length === 0 && !lower.includes("compare") && !lower.includes("analyze") && !lower.includes("visual") && !lower.includes("video")) {
    action = "guided_chooser";
  } else if (rawRequestedAccessions.length === 1 && (lower.includes("analyze") || lower.includes("detail"))) {
    action = "analyze";
  }

  let clean = text.replace(/^\/?(awg|!awg|awg:)\s*/i, "").trim();
  clean = clean.replace(/^(compare|analyze|summary|help|random|roll|chooser|guide|meme|radar|latest|updates|quarterly|leads|preset)\s*/i, "").trim();

  return {
    isAwg: true,
    action,
    explicitStudyIds,
    rawRequestedAccessions,
    researchPresetId,
    cleanQuery: clean || text,
  };
}

export type EvidenceTier =
  | "METADATA"
  | "OBSERVED RESULT"
  | "INTERPRETATION"
  | "HYPOTHESIS"
  | "CANDIDATE FOLLOW-UP"
  | "CONCEPTUAL COMMUNICATION";

export type EvidenceClass =
  | EvidenceTier
  | "observed_fact"
  | "evidence_informed_synthesis"
  | "conceptual_visualization"
  | "unverified_speculation";

export interface ObservedStudyMetadata {
  tier: "METADATA";
  study_id: string;
  organism: string;
  tissue: string;
  assay: string;
  platform: string;
  factor: string;
  duration: string;
  mission: string;
  repositoryUrl: string;
  fileCount: number;
  releaseDate: string;
  dataQuality: "verified" | "partially_verified" | "unresolved";
  sourceStatement: string;
}

export interface ObservedResult {
  tier: "OBSERVED RESULT";
  study_id: string;
  finding: string;
  sourceReference: string;
  doi?: string;
  pmid?: string;
  assayContext: string;
}

export interface InterpretationClaim {
  tier: "INTERPRETATION";
  subtype: "Interpretation" | "Hypothesis" | "Candidate follow-up";
  badge: "INTERPRETATION" | "HYPOTHESIS" | "CANDIDATE FOLLOW-UP";
  topic: string;
  claim: string;
  rationale: string;
  epistemicCaution: string;
}

export interface GroundedStudyFact {
  study_id: string;
  organism: string;
  tissue: string;
  factor: string;
  assay: string;
  platform: string;
  mission: string;
  flight_program: string;
  managing_center: string;
  release_date: string;
  file_count: number;
  source_type: "live_api" | "cached_snapshot" | "local_curated_mapping" | "static_seeded_example";
  endpoint_used?: string;
  last_fetched?: string;
  observedFinding: string;
  sourceReference?: string;
  evidenceTier?: EvidenceTier;
}

export interface InferredSynthesisClaim {
  topic: string;
  claim: string;
  epistemicLabel: "evidence_informed_synthesis" | "proposed_hypothesis";
  rationale: string;
  evidenceTier?: EvidenceTier;
  badge?: string;
}

export interface ConceptualVisualPlan {
  artifactType: string;
  category: string;
  description: string;
  disclaimer: string;
  tier?: "CONCEPTUAL COMMUNICATION";
}

export interface ArtifactGroundingCard {
  groundedAccessions: string[];
  sourceMode: "live_api" | "cached_snapshot" | "local_curated_mapping" | "static_seeded_example";
  activeEndpoint?: string;
  lastFetchedAt?: string;
  observedFacts: GroundedStudyFact[];
  studyMetadata: ObservedStudyMetadata[];
  observedResults: ObservedResult[];
  interpretationClaims: InterpretationClaim[];
  inferredSynthesis: InferredSynthesisClaim[];
  conceptualVisuals: ConceptualVisualPlan[];
  provenanceFooter: string;
}

export interface AwgEvidenceMap {
  comparisonTitle: string;
  studyA: OSDRStudy;
  studyB: OSDRStudy;
  manifestA: StudyManifest | null;
  manifestB: StudyManifest | null;
  allStudies: OSDRStudy[];
  studyIds: string[];
  sourceMode: "live_api" | "cached_snapshot" | "local_curated_mapping" | "static_seeded_example";
  lastFetchedAt?: string;
  activeEndpoint?: string;
  sharedPhenotype: string;
  omicsContrast: string;
  biologicalCorrelation: string;
  scoreBreakdown: CompatibilityScoreBreakdown;
  studyMetadata: ObservedStudyMetadata[];
  observedResults: ObservedResult[];
  interpretationClaims: InterpretationClaim[];
  groundedFacts: GroundedStudyFact[];
  observedFacts: GroundedStudyFact[];
  inferredSynthesis: InferredSynthesisClaim[];
  conceptualVisuals: ConceptualVisualPlan[];
  groundingCard: ArtifactGroundingCard;
  schemaGuardrails?: SchemaGuardrailNotice[];
  schemaContract?: IngestionSchemaContract;
  unifiedProvenanceFooter: string;
}

export interface AwgGroundedPair {
  studyA: OSDRStudy;
  studyB: OSDRStudy;
  allStudies: OSDRStudy[];
  studyIds: string[];
  sharedPhenotype: string;
  omicsContrast: string;
  biologicalCorrelation: string;
  isSystemSelected: boolean;
  systemSelectionRationale?: string;
  commonScientificAxis?: string;
  compatibilityScore?: number;
  compatibilityTags?: string[];
  evidenceMap: AwgEvidenceMap;
  requestedPair?: [string, string] | [string] | [];
  resolvedPair?: [string, string] | null;
  validationStatus?: AccessionValidationStatus;
  fallbackReason?: string;
  validationError?: AccessionValidationResult;
}

export type AwgResolutionResult =
  | { success: true; pair: AwgGroundedPair }
  | { success: false; validation: AccessionValidationResult };

/**
 * Extracts pure, unembellished repository metadata directly from OSDR study attributes and manifests.
 */
export function extractStudyMetadata(study: OSDRStudy): ObservedStudyMetadata {
  const normId = study.study_id.toUpperCase();
  const manifest = getStudyManifest(normId);

  const duration = manifest?.mission.duration ||
    study.study_factor.match(/(\d+[\s-]*(?:days?|d|weeks?|w|hrs?|hours?))/i)?.[1] ||
    "Documented protocol duration";

  return {
    tier: "METADATA",
    study_id: normId,
    organism: manifest?.organism.scientificName ? `${manifest.organism.scientificName} (${manifest.organism.commonName})` : study.organism,
    tissue: manifest?.tissueMaterial.exactScope.join(", ") || study.material_type,
    assay: manifest?.assays.map(a => a.name).join("; ") || study.assay_measurement,
    platform: manifest?.assays.map(a => a.platform).join("; ") || study.assay_platform,
    factor: manifest?.experimentalGroups.factors.join("; ") || study.study_factor,
    duration,
    mission: manifest?.mission.name || study.mission || "NASA Space Biology",
    repositoryUrl: manifest?.osdrRecordUrl || `https://osdr.nasa.gov/bio/repo/data/studies/${normId}`,
    fileCount: study.file_count || 10,
    releaseDate: study.release_date || "2023",
    dataQuality: manifest?.confidence || study.data_quality || "verified",
    sourceStatement: `Authoritative NASA OSDR Accession ${normId} Record (${study.managing_center || "NASA Ames Research Center"})`,
  };
}

/**
 * Grounded empirical observed results strictly backed by cited publications,
 * repository results files, or traceable analytical sources.
 */
export function extractObservedResultsForStudy(study: OSDRStudy): ObservedResult[] {
  const normId = study.study_id.toUpperCase();
  const manifest = getStudyManifest(normId);

  if (manifest) {
    if (manifest.directPublicationSupportedFindings.length > 0) {
      return manifest.directPublicationSupportedFindings.map((f) => ({
        tier: "OBSERVED RESULT",
        study_id: normId,
        finding: f.finding,
        sourceReference: f.sourceCitation,
        doi: f.doi,
        pmid: f.pmid,
        assayContext: manifest.assays.map((a) => a.name).join(", "),
      }));
    }
    return [{
      tier: "OBSERVED RESULT",
      study_id: normId,
      finding: "not listed in record (no linked publication or empirical study results listed in the OSDR record)",
      sourceReference: "not listed in record",
      doi: undefined,
      pmid: undefined,
      assayContext: manifest.assays.map((a) => a.name).join(", "),
    }];
  }

  // Fallback to study publication if no manifest; print "not listed in record" if absent
  const hasLinkedPub = Boolean(study.publication_title?.trim() || study.doi?.trim() || study.pmid?.trim());
  if (!hasLinkedPub) {
    return [{
      tier: "OBSERVED RESULT",
      study_id: normId,
      finding: "not listed in record (no linked publication or empirical study results listed in the OSDR record)",
      sourceReference: "not listed in record",
      doi: undefined,
      pmid: undefined,
      assayContext: `${study.assay_measurement} (${study.assay_platform})`,
    }];
  }

  return [{
    tier: "OBSERVED RESULT",
    study_id: normId,
    finding: `Repository publication '${study.publication_title}' (${study.publication_authors || "NASA OSDR"}) reports empirical profiling of ${study.material_type} in ${study.organism} measuring ${study.assay_measurement} under ${study.study_factor}.`,
    sourceReference: study.publication_authors
      ? `${study.publication_authors} (${study.managing_center || "NASA OSDR"})`
      : `NASA OSDR Repository Record (${study.managing_center || "NASA Ames Research Center"})`,
    doi: study.doi,
    pmid: study.pmid,
    assayContext: `${study.assay_measurement} (${study.assay_platform})`,
  }];
}

function formatAppGroundingLabel(tier: string): string {
  switch (tier) {
    case "verified":
      return "Curated Snapshot Match (App Heuristic, not an OSDR record field)";
    case "partially_verified":
      return "Partial Curated Match (App Heuristic, not an OSDR record field)";
    default:
      return "Unresolved Locally (App Heuristic, not an OSDR record field)";
  }
}

export function formatStudyManifestContextBlock(study: OSDRStudy): string {
  const normId = study.study_id.toUpperCase();
  const manifest = getStudyManifest(normId);
  const title = manifest?.canonicalTitle || study.title || "not listed in record";
  const organism = manifest
    ? `${manifest.organism.scientificName} (${manifest.organism.commonName})`
    : study.organism || "not listed in record";
  const strain = manifest?.organism.strain || "not listed in record";
  const sex = manifest?.organism.sex || "not listed in record";
  const age = manifest?.organism.age || "not listed in record";
  const sampleCount =
    typeof manifest?.organism.sampleCount === "number"
      ? String(manifest.organism.sampleCount)
      : "not listed in record";
  const tissue = manifest?.tissueMaterial.exactScope.join(", ") || study.material_type || "not listed in record";
  const anatomicalNotes = manifest?.tissueMaterial.anatomicalNotes || study.description || "not listed in record";
  const assaysText = manifest?.assays.length
    ? manifest.assays.map((a) => `${a.name} (${a.technology}; ${a.platform})`).join("; ")
    : study.assay_measurement || "not listed in record";
  const factorsText = manifest?.experimentalGroups.factors.length
    ? manifest.experimentalGroups.factors.join("; ")
    : study.study_factor || "not listed in record";
  const controlsText = manifest?.experimentalGroups.controls.length
    ? manifest.experimentalGroups.controls.join("; ")
    : "not listed in record";
  const missionText = manifest?.mission.name || study.mission || "not listed in record";
  const platformText = manifest?.mission.platform || "not listed in record";
  const durationText = manifest?.mission.duration || "not listed in record";
  const pubText = manifest
    ? manifest.linkedPublications.length > 0
      ? manifest.linkedPublications
          .map((p) => {
            const ids = [
              p.doi ? `DOI: ${p.doi}` : null,
              p.pmid ? `PMID: ${p.pmid}` : null,
            ]
              .filter(Boolean)
              .join(", ");
            return `${p.authors} (${p.year}). ${p.title}${ids ? ` [${ids}]` : ""}`;
          })
          .join(" | ")
      : "not listed in record"
    : study.doi || study.pmid || study.publication_title
    ? `${study.publication_authors || "Author not listed in record"}: ${study.publication_title || "Untitled"}${study.doi ? ` [DOI: ${study.doi}]` : ""}${study.pmid ? ` [PMID: ${study.pmid}]` : ""}`
    : "not listed in record";

  const resultsText = manifest
    ? manifest.directPublicationSupportedFindings.length > 0
      ? manifest.directPublicationSupportedFindings
          .map((f) => {
            const ids = [f.doi ? `DOI: ${f.doi}` : null, f.pmid ? `PMID: ${f.pmid}` : null]
              .filter(Boolean)
              .join(", ");
            return `- ${f.finding} (Source: ${f.sourceCitation}${ids ? `; ${ids}` : ""})`;
          })
          .join("\n")
      : "- not listed in record"
    : extractObservedResultsForStudy(study)
        .map((r) => `- ${r.finding} (Source: ${r.sourceReference})`)
        .join("\n");

  const confidenceLabel = manifest?.confidence || study.data_quality || "verified";
  const recordVersion =
    manifest?.osdrRecordVersion || (study.release_date ? `OSDR release ${study.release_date}` : "not listed in record");
  const snapshotUtc = manifest?.sourceRetrievalTimestamp || study.fetched_at || "not listed in record";
  const metadataSourceMode = study.source_type === "live_api" ? "Live OSDR API" : "Curated Snapshot";
  const osdrUrl = manifest?.osdrRecordUrl || `https://osdr.nasa.gov/bio/repo/data/studies/${normId}`;

  return [
    `[OSDR MANIFEST RECORD: ${normId}] ${title}`,
    `Repository URL: ${osdrUrl} | OSDR Record Version: ${recordVersion} | Metadata Source: ${metadataSourceMode} | Curated Snapshot (UTC): ${snapshotUtc}`,
    `Organism: ${organism} | Strain: ${strain} | Sex: ${sex} | Age: ${age} | Sample Count: ${sampleCount}`,
    `Tissue/Material (exact OSDR scope): ${tissue}`,
    `Anatomical Notes: ${anatomicalNotes}`,
    `Assays (ONLY report these verified assays for ${normId}): ${assaysText}`,
    `Mission: ${missionText} | Platform: ${platformText} | Duration: ${durationText}`,
    `Factors: ${factorsText}`,
    `Controls: ${controlsText}`,
    `Linked Publications (DOIs/PMIDs ONLY from here): ${pubText}`,
    `Empirical Study Results (linked publication / OSDR record only):`,
    resultsText,
    `App Grounding Status: ${formatAppGroundingLabel(confidenceLabel)}`,
  ].join("\n");
}

export function formatPresetCompatibilityContext(studies: OSDRStudy[]): string {
  if (studies.length < 2) return "";
  const lines: string[] = [
    "Deterministic 7-Axis Compatibility Scores (scoreStudyCompatibility engine):",
  ];
  for (let i = 0; i < studies.length; i += 1) {
    for (let j = i + 1; j < studies.length; j += 1) {
      const a = studies[i];
      const b = studies[j];
      const bd = scoreStudyCompatibility(a, b);
      const axisSummary = bd.dimensions
        .map((d) => `${d.label}: ${d.score}/${d.maxScore}`)
        .join("; ");
      lines.push(
        `- ${a.study_id} × ${b.study_id}: ${bd.totalScore}/100 (${bd.comparisonReadiness}; normalized mean across ${bd.activeDimensionCount} active axes = ${bd.normalizedMeanScore.toFixed(3)} via ${bd.normalizedFormulaLabel}) | ${axisSummary}`
      );
    }
  }
  return lines.join("\n");
}

export function extractObservedResult(study: OSDRStudy): ObservedResult {
  const results = extractObservedResultsForStudy(study);
  return results[0];
}

/**
 * Derives rigorous interpretation and hypothesis claims with clear epistemic boundaries.
 */
export function deriveInterpretationClaims(studyA: OSDRStudy, studyB: OSDRStudy): InterpretationClaim[] {
  const normA = studyA.study_id.toUpperCase();
  const normB = studyB.study_id.toUpperCase();
  const pairSet = new Set([normA, normB]);

  const isRR9IopRna = pairSet.has("OSD-583") && pairSet.has("OSD-255");
  const isRR9ImagingRna = pairSet.has("OSD-557") && pairSet.has("OSD-255");
  const isRR9PhysioImg = pairSet.has("OSD-583") && pairSet.has("OSD-557");
  const isRR18BrainSpatial = pairSet.has("OSD-685") && pairSet.has("OSD-698");
  const isCrossMissionRetinaBrain =
    pairSet.has("OSD-255") && (pairSet.has("OSD-685") || pairSet.has("OSD-698"));
  const isRR9Mhu8Gravity = pairSet.has("OSD-255") && pairSet.has("OSD-758");
  const isRR9HluLdr = pairSet.has("OSD-255") && pairSet.has("OSD-203");
  const isMhu8RetinaOptic = pairSet.has("OSD-758") && pairSet.has("OSD-759");
  const isRR9ImagingPair = pairSet.has("OSD-557") && pairSet.has("OSD-568");
  const isCrossMission = pairSet.has("OSD-100") && pairSet.has("OSD-194");
  const isFlightVsAnalog = pairSet.has("OSD-583") && pairSet.has("OSD-679");
  const isHdtCohort = pairSet.has("OSD-679") && pairSet.has("OSD-680");

  let mechanismClaim = `Co-analysis of ${studyA.study_id} and ${studyB.study_id} suggests that molecular and physiological responses in ${studyA.material_type} (${studyA.assay_measurement}) correlate with regulatory alterations in ${studyB.material_type} (${studyB.assay_measurement}) under ${studyA.study_factor}.`;
  let sansRelevance = `SANS-relevant: Evaluates ocular adaptation and fluid shift mechanisms in mammalian spaceflight models without conflating rodent tissue data with human clinical diagnoses.`;
  let countermeasureClaim = `Candidate microvascular barrier stabilization and targeted antioxidant protection represent investigative targets for follow-up validation.`;

  if (isRR9Mhu8Gravity) {
    mechanismClaim = `Cross-mission transcriptomic evaluation tests whether microgravity-induced retinal signatures from RR-9 (OSD-255, n=16 right retinas) replicate across independent ISS MHU-8 / SpaceX CRS-27 artificial gravity bins (OSD-758: 0g/µg, 0.33g, 0.67g, and 1.0g centrifuge; n=35) with zero shared animal subjects.`;
    sansRelevance = `SANS-relevant countermeasure auditing: Evaluates out-of-sample whether frozen RR-9 discovery gene sets (e.g., visual perception, phototransduction, and retina/photoreceptor phenotype categories at NASA FDR < 0.05) show dose-dependent gravity mitigation under onboard centrifugation.`;
    countermeasureClaim = `Candidate follow-up: Evaluate a pre-specified frozen OSD-255 discovery gene panel (fixed weights and signs) across OSD-758 gravity strata without refitting joint FDR thresholds on pooled flight animals.`;
  } else if (isRR9HluLdr) {
    mechanismClaim = `Flight-to-ground comparative synthesis contrasts 35-day ISS microgravity retinal RNA-seq in 10-week male C57BL/6J mice (OSD-255, n=16) against 21-day ground hindlimb unloading + 0.04 Gy 57Co low-dose radiation RNA-seq and RRBS DNA methylation in 6-month female mice (OSD-203, n=59 across 7d, 1mo, and 4mo).`;
    sansRelevance = `SANS-relevant analog validation: Identifies shared vs. divergent phototransduction, nucleotide-metabolic, and Notch/Wnt epigenetic signatures across true orbital spaceflight and chronic HLU+radiation terrestrial models (zero shared animals).`;
    countermeasureClaim = `Candidate follow-up: Audit frozen flight discovery panels on stratified 7d/1mo/4mo OSD-203 recovery arms while adjusting for sex, age, and methylation platform covariance.`;
  } else if (isMhu8RetinaOptic) {
    mechanismClaim = `Within MHU-8 / SpaceX CRS-27, paired RNA-seq profiling across retina (OSD-758, n=35) and optic nerve (OSD-759, n=35) demonstrates graded attenuation of microgravity-induced inflammatory, apoptotic, and oxidative pathways across 0.33g, 0.67g, and 1.0g artificial gravity centrifugation.`;
    sansRelevance = `SANS-relevant tissue gradient: Compares molecular countermeasure responsiveness between retinal photoreceptors and the optic nerve tract under matched artificial gravity levels on the ISS.`;
    countermeasureClaim = `Candidate follow-up: Treat OSD-758 and OSD-759 as matched within-mission tissue arms and quantify partial-gravity threshold effects (~0.33g vs. 0.67g vs. 1.0g) per animal subject.`;
  } else if (isRR9ImagingPair) {
    mechanismClaim = `Within RR-9 / SpaceX-12, structural Micro-CT retinal/RPE/choroid thickness measurements and 4-HNE/PNA immunofluorescence staining (OSD-557, n=35) complement fluorescence microscopy profiling of retinal endothelial TUNEL, PECAM-1, and ZO-1 markers (OSD-568, n=23).`;
    sansRelevance = `SANS-relevant vascular and barrier integrity: Bridges global ocular structural morphometry with endothelial tight-junction loss and lipid peroxidation across RR-9 imaging cohorts while respecting CC1/CC2 control strata.`;
    countermeasureClaim = `Candidate follow-up: Estimate standardized effect sizes (e.g., Hedges' g and direction-of-effect consistency) per distinct imaging assay without double-counting shared RR-9 habitat animals.`;
  } else if (isRR9IopRna) {
    mechanismClaim = `Co-analysis across RR-9 (SpaceX-12) ocular cohorts proposes that post-flight vs. pre-flight left-eye intraocular pressure reduction (OSD-583: 14.4-19.3 vs. 16.3-20.3 mmHg tonometry only) aligns chronologically with right-retina RNA-seq enrichment in visual perception, phototransduction, and retina/photoreceptor phenotype categories in OSD-255 (n=16 right retinas; GEO GSE131954).`;
    sansRelevance = `SANS-relevant: Links physiological IOP tonometry phenotypes to retinal gene expression during 35-day ISS spaceflight under strict p >> n (n=16) and CC1/CC2 cohort-control validation constraints.`;
    countermeasureClaim = `Candidate follow-up: Evaluate how postflight IOP shifts relate to phototransduction and photoreceptor transcriptomic signatures using animal-disjoint RR-9 feature priors.`;
  } else if (isRR9ImagingRna) {
    mechanismClaim = `Co-analysis across RR-9 eyes connects left-eye SkyScan 1272 Micro-CT lower retinal/RPE/choroid thickness and 4-HNE/PNA immunofluorescence oxidative stress staining (OSD-557, n=35) with right-retina Illumina RNA-seq differential expression enriched for visual perception and phototransduction (OSD-255, n=16; GEO GSE131954).`;
    sansRelevance = `SANS-relevant: Pairs structural and immunofluorescence photoreceptor imaging phenotypes with transcriptomic signatures across the same 35-day ISS mission while respecting separate left- vs. right-eye assay splits.`;
    countermeasureClaim = `Candidate follow-up: Map 4-HNE lipid-peroxidation immunofluorescence scores against conserved retinal phototransduction gene modules across independent cohorts.`;
  } else if (isRR9PhysioImg) {
    mechanismClaim = `Co-analysis across RR-9 physiology and imaging cohorts compares postflight vs. preflight IOP tonometry in OSD-583 (14.4-19.3 vs. 16.3-20.3 mmHg; tonometry only) with Micro-CT retinal/RPE/choroid thickness and 4-HNE/PNA immunofluorescence staining in OSD-557.`;
    sansRelevance = `SANS-relevant: Synthesizes non-transcriptomic physiological tonometry and Micro-CT/histological endpoints from RR-9 without conflating assays across OSD-583, OSD-557, OSD-568, or OSD-255.`;
    countermeasureClaim = `Candidate follow-up: Bridge OSD-583 tonometry and OSD-557 imaging phenotypes with OSD-255 right-retina RNA-seq under a unified RR-9 multi-modal schema contract.`;
  } else if (isRR18BrainSpatial) {
    mechanismClaim = `Within RR-18 (SpaceX-24), Nanostring GeoMx DSP spatial transcriptomics across Dentate Gyrus (OSD-685, n=12) and Frontal Cortex (OSD-698, n=12) reveals region-dependent CNS oxidative and metabolic transcriptional responses that are attenuated by metalloporphyrin antioxidant BuOE treatment.`;
    sansRelevance = `CNS/Neuro-ocular relevance: Provides spatially resolved brain region expression benchmarks (SpaceX-24, zero shared animals with RR-9 retina) for evaluating cross-tissue neuro-oxidative stress alignment.`;
    countermeasureClaim = `Candidate follow-up: Perform ROI coordinate alignment between OSD-685 and OSD-698 prior to cross-mission bridging with retinal RNA-seq cohorts.`;
  } else if (isCrossMissionRetinaBrain) {
    const brainId = pairSet.has("OSD-685") ? "OSD-685" : "OSD-698";
    mechanismClaim = `Cross-mission exploratory synthesis compares RR-9 (SpaceX-12) right-retina RNA-seq (OSD-255, n=16) against RR-18 (SpaceX-24) brain Nanostring GeoMx spatial transcriptomics (${brainId}, n=12). Because these studies fly on different missions with zero shared animals and distinct CNS tissues, only pathway-level rather than subject-level alignment is valid.`;
    sansRelevance = `Cross-mission schema constraint: Tests whether oxidative-stress and BuOE-modulated signatures in spatial brain regions generalize to microgravity retinal responses without leaking batch or animal identity.`;
    countermeasureClaim = `Candidate follow-up: Apply animal-disjoint inner-fold normalization, CC1/CC2 vs. saline/BuOE batch controls, and spatial coordinate harmonization before cross-mission imputation.`;
  } else if (isCrossMission) {
    mechanismClaim = `Cross-mission synthesis across RR-1 (OSD-100) and RR-3 (OSD-194) proposes that sustained spaceflight microgravity triggers reproducible retinal gene expression shifts affecting phototransduction and extracellular matrix regulation across independent missions (zero shared animals).`;
    sansRelevance = `SANS-relevant: Serves as a multi-mission mammalian baseline for spaceflight ocular stress pathways, distinct from clinical human SANS diagnoses.`;
    countermeasureClaim = `Candidate follow-up: Investigate whether endothelial tight-junction preservation prevents retinal gene dysregulation across missions of 30+ days duration.`;
  } else if (isHdtCohort) {
    mechanismClaim = `Co-analysis of ground-based head-down tilt cohorts pairs in vivo retinal OCT/IOP imaging (OSD-679) with optic-nerve MRI acquisition in male and female Long Evans rats (3 and 9 months, 90d unloading + 90d reloading in OSD-680; linked publications and empirical results in OSD-680 are not listed in record).`;
    sansRelevance = `SANS-relevant analog: Models the biomechanical cephalad fluid shift hypothesis of SANS in unsedated rodents, while separating published findings from raw MRI datasets without linked publications.`;
    countermeasureClaim = `Candidate follow-up: Quantify processed OSD-680 MRI endpoints against longitudinal OSD-679 OCT/IOP trajectories before asserting optic nerve morphometry outcomes.`;
  } else if (isFlightVsAnalog) {
    mechanismClaim = `Cross-platform synthesis contrasts ground head-down tilt OCT/IOP/MRI (OSD-679) with on-orbit spaceflight preflight vs. postflight IOP rebound tonometry (OSD-583).`;
    sansRelevance = `SANS-relevant comparison: Evaluates the extent to which terrestrial cephalad fluid shifts mirror postflight vs. preflight IOP trajectories measured in RR-9 spaceflight mice.`;
    countermeasureClaim = `Candidate follow-up: Perform matched multi-modal validation to benchmark ground analog IOP trajectories against flight tonometry measurements.`;
  }

  return [
    {
      tier: "INTERPRETATION",
      subtype: "Interpretation",
      badge: "INTERPRETATION",
      topic: "Cross-Study Biological Interpretation",
      claim: mechanismClaim,
      rationale: "Synthesized from verified repository metadata and peer-reviewed publication findings across both accessions.",
      epistemicCaution: "This is a model interpretation synthesized across independent datasets; not a single closed-form experimental measurement.",
    },
    {
      tier: "INTERPRETATION",
      subtype: "Hypothesis",
      badge: "HYPOTHESIS",
      topic: "Ocular Adaptation & SANS-Relevance Hypothesis",
      claim: sansRelevance,
      rationale: "Formulated based on shared neuro-ocular tissues, cephalad fluid shift analogs, and spaceflight mission factors.",
      epistemicCaution: "Rodent ocular findings provide hypothesis-generating insights into space biology adaptation; they must not be equated with clinical astronaut SANS diagnosis.",
    },
    {
      tier: "INTERPRETATION",
      subtype: "Candidate follow-up",
      badge: "CANDIDATE FOLLOW-UP",
      topic: "Candidate Translational Follow-up Target",
      claim: countermeasureClaim,
      rationale: isHdtCohort
        ? "Proposed based on observed biomechanical and morphological findings in analog imaging datasets."
        : "Proposed based on observed oxidative and vascular stress markers in flight and analog datasets.",
      epistemicCaution: "Candidate investigative target requiring empirical pre-clinical validation in controlled ground and flight studies.",
    },
  ];
}

function buildSchemaGuardrailsAndContract(
  studyA: OSDRStudy,
  studyB: OSDRStudy,
  manifestA: StudyManifest | null,
  manifestB: StudyManifest | null
): {
  schemaGuardrails: SchemaGuardrailNotice[];
  schemaContract: IngestionSchemaContract;
} {
  const missionKeyA = deriveMissionKey(studyA, manifestA);
  const missionKeyB = deriveMissionKey(studyB, manifestB);
  const sameMission = Boolean(missionKeyA && missionKeyB && missionKeyA === missionKeyB);
  const sharedAnimalsPossible = sameMission;

  const nA = extractSampleCountN(studyA, manifestA);
  const nB = extractSampleCountN(studyB, manifestB);

  const controlsSet = new Set<string>([
    ...(manifestA?.validationConstraints?.cohortControls || []),
    ...(manifestA?.experimentalGroups?.controls || []),
    ...(manifestB?.validationConstraints?.cohortControls || []),
    ...(manifestB?.experimentalGroups?.controls || []),
  ]);
  const cohortControlsDetected = Array.from(controlsSet);

  const spatialA =
    Boolean(manifestA?.validationConstraints?.spatialAlignmentRequired) ||
    `${studyA.assay_measurement} ${studyA.assay_technology} ${studyA.assay_platform}`.toLowerCase().includes("spatial") ||
    `${studyA.assay_platform}`.toLowerCase().includes("geomx");
  const spatialB =
    Boolean(manifestB?.validationConstraints?.spatialAlignmentRequired) ||
    `${studyB.assay_measurement} ${studyB.assay_technology} ${studyB.assay_platform}`.toLowerCase().includes("spatial") ||
    `${studyB.assay_platform}`.toLowerCase().includes("geomx");
  const spatialAlignmentRequired = spatialA || spatialB;

  const guardrails: SchemaGuardrailNotice[] = [];

  if (!sameMission) {
    guardrails.push({
      code: "ZERO_SHARED_ANIMALS",
      severity: "warning",
      title: "Cross-Mission Pairing - Zero Shared Animals",
      detail: `${studyA.study_id} (${missionKeyA}) and ${studyB.study_id} (${missionKeyB}) originate from separate missions/protocols with zero shared animal subjects. Do not perform animal-level sample joins.`,
    });
  } else if (studyA.study_id !== studyB.study_id) {
    guardrails.push({
      code: "SAME_MISSION_DISSECTION_SPLIT",
      severity: "info",
      title: `Same Mission Cohort (${missionKeyA.replace(/_/g, " / ")})`,
      detail: `Both accessions originate from ${missionKeyA.replace(/_/g, " / ")}; verify eye/tissue dissection splits (e.g., left eye vs. right retina or distinct sub-cohorts) and enforce animal-disjoint CV splits.`,
    });
  }

  if ((nA !== null && nA <= 60) || (nB !== null && nB <= 60)) {
    const nSummary = [
      `${studyA.study_id}: n=${nA ?? "unknown"}`,
      `${studyB.study_id}: n=${nB ?? "unknown"}`,
    ].join(" · ");
    guardrails.push({
      code: "P_GT_N_ANIMAL_DISJOINT",
      severity: (nA !== null && nA <= 20) || (nB !== null && nB <= 20) ? "warning" : "info",
      title: "Extreme p >> n - Animal-Disjoint CV Required",
      detail: `Small cohort sample count (${nSummary}) demands strictly animal-disjoint outer folds with feature selection and scaling performed strictly inside inner folds.`,
    });
  }

  const hasCohortBatch = cohortControlsDetected.some(
    (c) => /cc1|cc2|cohort control|saline|buoe|vivarium|centrifuge|recovery/i.test(c)
  );
  if (hasCohortBatch) {
    guardrails.push({
      code: "COHORT_BATCH_CONTROLS",
      severity: "warning",
      title: "Cohort / Treatment Batch Controls Detected",
      detail: `Detected control strata (${cohortControlsDetected.join(", ")}). Stratify and control for batch/treatment effects (e.g., CC1 vs. CC2, saline vs. BuOE, centrifuge gravity levels, or timepoint strata) so models do not learn cohort artifacts.`,
    });
  }

  if (spatialAlignmentRequired) {
    guardrails.push({
      code: "SPATIAL_ALIGNMENT",
      severity: "warning",
      title: "Spatial ROI Coordinate Alignment Required",
      detail: `Includes spatial transcriptomics (Nanostring GeoMx DSP). Harmonize ROI coordinates, slide normalization, and bulk-vs-spatial feature scales prior to ingestion.`,
    });
  }

  const idsUpper = new Set([studyA.study_id.toUpperCase(), studyB.study_id.toUpperCase()]);
  const isCrossMissionDiscoveryPanelPair = !sameMission && idsUpper.has("OSD-255");
  const frozenPanelPolicy = isCrossMissionDiscoveryPanelPair
    ? {
        referenceAccession: "OSD-255",
        discoveryPanelSize: 362,
        discoveryThreshold: "NASA OSDR FDR < 0.05",
        rule: "Freeze discovery gene panel, weights, and contrast signs strictly inside OSD-255 prior to out-of-sample replication in independent flight/ground cohorts; do not recompute pooled FDR thresholds across missions.",
      }
    : undefined;

  if (frozenPanelPolicy) {
    guardrails.push({
      code: "FROZEN_PANEL_FDR_GUARDRAIL",
      severity: "warning",
      title: "Frozen Discovery Panel & Out-of-Sample FDR Rule",
      detail: `When auditing OSD-255 discovery panels (e.g., 362 genes at NASA FDR < 0.05) against independent cohorts (${studyA.study_id === "OSD-255" ? studyB.study_id : studyA.study_id}), lock gene selection and directional signs inside OSD-255 without re-fitting pooled significance thresholds.`,
    });
  }

  const recommendedCvStrategy = !sameMission
    ? "Per-cohort animal-disjoint outer CV with inner-fold feature selection; cross-mission bridging only via frozen discovery panels (e.g., OSD-255 FDR < 0.05) or shared pathway priors (zero subject-level pairing)."
    : (nA !== null && nA <= 24) || (nB !== null && nB <= 24)
    ? "Strictly animal-disjoint outer k-fold CV (e.g., 4 folds × 2 repeats) with inner-fold feature selection/scaling and CC1/CC2 batch awareness."
    : "Animal-disjoint k-fold cross-validation with inner-fold normalization and cohort-control stratification.";

  const schemaContract: IngestionSchemaContract = {
    contractVersion: "1.0.0",
    pairId: `${studyA.study_id}__${studyB.study_id}`,
    generatedAt: new Date().toISOString(),
    sameMission,
    sharedAnimalsPossible,
    animalDisjointRequired: true,
    recommendedCvStrategy,
    cohortControlsDetected,
    spatialAlignmentRequired,
    ...(frozenPanelPolicy ? { frozenPanelPolicy } : {}),
    studies: [studyA, studyB].map((s, idx) => {
      const m = idx === 0 ? manifestA : manifestB;
      return {
        accession: s.study_id,
        mission: m?.mission.name || s.mission,
        missionKey: idx === 0 ? missionKeyA : missionKeyB,
        platform: m?.mission.platform || s.assay_platform,
        organism: m?.organism.scientificName || s.organism,
        tissueScope: m?.tissueMaterial.exactScope || [s.material_type],
        assayModalities: m?.assays.map((a) => a.name) || [s.assay_measurement],
        sampleCountN: idx === 0 ? nA : nB,
        controls: m?.experimentalGroups.controls || [],
        doi: m?.linkedPublications?.[0]?.doi || s.doi,
        pmid: m?.linkedPublications?.[0]?.pmid || s.pmid,
        osdrUrl: m?.osdrRecordUrl || `https://osdr.nasa.gov/bio/repo/data/studies/${s.study_id}`,
      };
    }),
    guardrails,
  };

  return { schemaGuardrails: guardrails, schemaContract };
}

export function buildAwgEvidenceMap(studyA: OSDRStudy, studyB: OSDRStudy): AwgEvidenceMap {
  const diag = getDiagnostics();
  const sourceMode =
    studyA.source_type ||
    studyB.source_type ||
    (diag.connectionStatus === "connected" ? "live_api" : "static_seeded_example");

  const lastFetchedAt = studyA.fetched_at || studyB.fetched_at || diag.lastSuccessfulFetch;
  const activeEndpoint = diag.activeEndpoints?.search || "https://osdr.nasa.gov/osdr/data/search";

  const manifestA = getStudyManifest(studyA.study_id);
  const manifestB = getStudyManifest(studyB.study_id);
  const scoreBreakdown = scoreStudyCompatibility(studyA, studyB);

  const sharedPhenotype = deriveSharedPhenotype(studyA, studyB);
  const omicsContrast = `${studyA.assay_measurement} (${studyA.study_id}) vs ${studyB.assay_measurement} (${studyB.study_id})`;
  const biologicalCorrelation = deriveBiologicalCorrelation(studyA, studyB);

  // 1. Observed Study Metadata
  const metaA = extractStudyMetadata(studyA);
  const metaB = extractStudyMetadata(studyB);
  const studyMetadata: ObservedStudyMetadata[] = [metaA];
  if (studyB.study_id !== studyA.study_id) {
    studyMetadata.push(metaB);
  }

  // 2. Observed Results (Strictly supported by publication/OSDR results files)
  const resultsA = extractObservedResultsForStudy(studyA);
  const resultsB = extractObservedResultsForStudy(studyB);
  const observedResults: ObservedResult[] = [...resultsA];
  if (studyB.study_id !== studyA.study_id) {
    observedResults.push(...resultsB);
  }

  // 3. Interpretations
  const interpretationClaims = deriveInterpretationClaims(studyA, studyB);

  // Grounded study facts for telemetry card
  const groundedFacts: GroundedStudyFact[] = [
    {
      study_id: studyA.study_id,
      organism: studyA.organism,
      tissue: studyA.material_type,
      factor: studyA.study_factor,
      assay: studyA.assay_measurement,
      platform: studyA.assay_platform,
      mission: studyA.mission,
      flight_program: studyA.flight_program,
      managing_center: studyA.managing_center,
      release_date: studyA.release_date,
      file_count: studyA.file_count,
      source_type: studyA.source_type || sourceMode,
      observedFinding: resultsA[0]?.finding || "Repository verified dataset",
      sourceReference: resultsA[0]?.sourceReference,
      evidenceTier: "METADATA",
    },
    {
      study_id: studyB.study_id,
      organism: studyB.organism,
      tissue: studyB.material_type,
      factor: studyB.study_factor,
      assay: studyB.assay_measurement,
      platform: studyB.assay_platform,
      mission: studyB.mission,
      flight_program: studyB.flight_program,
      managing_center: studyB.managing_center,
      release_date: studyB.release_date,
      file_count: studyB.file_count,
      source_type: studyB.source_type || sourceMode,
      observedFinding: resultsB[0]?.finding || "Repository verified dataset",
      sourceReference: resultsB[0]?.sourceReference,
      evidenceTier: "METADATA",
    },
  ];

  const inferredSynthesis: InferredSynthesisClaim[] = interpretationClaims.map(c => ({
    topic: c.topic,
    claim: c.claim,
    epistemicLabel: c.subtype === "Hypothesis" ? "proposed_hypothesis" : "evidence_informed_synthesis",
    rationale: c.rationale,
    evidenceTier: "INTERPRETATION",
    badge: c.badge,
  }));

  const conceptualVisuals: ConceptualVisualPlan[] = [
    {
      artifactType: "canvas_motion_render",
      category: "scientific_motion_brief",
      description: `60fps kinetic visualizer mapping verified metadata and observed endpoints for ${studyA.study_id} and ${studyB.study_id}.`,
      disclaimer: "Kinetic motion simulation rendered client-side; visual layout is a conceptual representation of verified metadata.",
      tier: "CONCEPTUAL COMMUNICATION",
    },
  ];

  const unifiedProvenanceFooter = `Metadata-grounded; interpretation separated. Verified against NASA OSDR records for ${studyA.study_id} & ${studyB.study_id}.`;

  const { schemaGuardrails, schemaContract } = buildSchemaGuardrailsAndContract(
    studyA,
    studyB,
    manifestA,
    manifestB
  );

  const groundingCard: ArtifactGroundingCard = {
    groundedAccessions: [studyA.study_id, studyB.study_id],
    sourceMode,
    activeEndpoint,
    lastFetchedAt,
    observedFacts: groundedFacts,
    studyMetadata,
    observedResults,
    interpretationClaims,
    inferredSynthesis,
    conceptualVisuals,
    provenanceFooter: unifiedProvenanceFooter,
  };

  return {
    comparisonTitle: scoreBreakdown.commonScientificAxis,
    studyA,
    studyB,
    manifestA,
    manifestB,
    allStudies: [studyA, studyB],
    studyIds: [studyA.study_id, studyB.study_id],
    sourceMode,
    lastFetchedAt,
    activeEndpoint,
    sharedPhenotype,
    omicsContrast,
    biologicalCorrelation,
    scoreBreakdown,
    studyMetadata,
    observedResults,
    interpretationClaims,
    groundedFacts,
    observedFacts: groundedFacts,
    inferredSynthesis,
    conceptualVisuals,
    groundingCard,
    schemaGuardrails,
    schemaContract,
    unifiedProvenanceFooter,
  };
}

export async function resolveAwgStudies(parsed: AwgParsedQuery): Promise<AwgGroundedPair | null> {
  if (parsed.action === "guided_chooser" || parsed.action === "help") {
    return null;
  }

  if (parsed.action === "random_pair") {
    const randomPick = selectRandomCompatiblePair();
    const studyA = randomPick.studyA;
    const studyB = randomPick.studyB;
    const evidenceMap = buildAwgEvidenceMap(studyA, studyB);

    return {
      studyA,
      studyB,
      allStudies: [studyA, studyB],
      studyIds: [studyA.study_id, studyB.study_id],
      sharedPhenotype: evidenceMap.sharedPhenotype,
      omicsContrast: evidenceMap.omicsContrast,
      biologicalCorrelation: evidenceMap.biologicalCorrelation,
      isSystemSelected: true,
      systemSelectionRationale: randomPick.whyChosen,
      commonScientificAxis: randomPick.commonScientificAxis,
      compatibilityScore: randomPick.score,
      compatibilityTags: randomPick.tags,
      evidenceMap,
      requestedPair: [studyA.study_id, studyB.study_id],
      resolvedPair: [studyA.study_id, studyB.study_id],
      validationStatus: "valid",
    };
  }

  const rawAccessions = parsed.rawRequestedAccessions || parsed.explicitStudyIds;
  const validation = await validateAwgAccessions(rawAccessions);

  if (!validation.isValid || !validation.studyA || !validation.studyB) {
    const fallbackStudy = validation.studyA || getStudyById("OSD-583") || getAllStudies()[0];
    const dummyB = validation.studyB || getStudyById("OSD-255") || getAllStudies()[1] || fallbackStudy;
    const evidenceMap = buildAwgEvidenceMap(fallbackStudy, dummyB);

    return {
      studyA: fallbackStudy,
      studyB: dummyB,
      allStudies: [fallbackStudy, dummyB],
      studyIds: [fallbackStudy.study_id, dummyB.study_id],
      sharedPhenotype: evidenceMap.sharedPhenotype,
      omicsContrast: evidenceMap.omicsContrast,
      biologicalCorrelation: evidenceMap.biologicalCorrelation,
      isSystemSelected: false,
      evidenceMap,
      requestedPair: validation.requestedPair,
      resolvedPair: null,
      validationStatus: validation.validationStatus,
      fallbackReason: validation.fallbackReason,
      validationError: validation,
    };
  }

  const studyA = validation.studyA;
  const studyB = validation.studyB;

  const breakdown = scoreStudyCompatibility(studyA, studyB);
  const evidenceMap = buildAwgEvidenceMap(studyA, studyB);

  return {
    studyA,
    studyB,
    allStudies: [studyA, studyB],
    studyIds: [studyA.study_id, studyB.study_id],
    sharedPhenotype: evidenceMap.sharedPhenotype,
    omicsContrast: evidenceMap.omicsContrast,
    biologicalCorrelation: evidenceMap.biologicalCorrelation,
    isSystemSelected: false,
    systemSelectionRationale: breakdown.whyChosen,
    commonScientificAxis: breakdown.commonScientificAxis,
    compatibilityScore: breakdown.totalScore,
    compatibilityTags: breakdown.tags,
    evidenceMap,
    requestedPair: [studyA.study_id, studyB.study_id],
    resolvedPair: [studyA.study_id, studyB.study_id],
    validationStatus: "valid",
  };
}

function deriveSharedPhenotype(a: OSDRStudy, b: OSDRStudy): string {
  const matA = a.material_type.toLowerCase();
  const matB = b.material_type.toLowerCase();
  if ((matA.includes("retina") && matB.includes("brain")) || (matB.includes("retina") && matA.includes("brain"))) {
    return "Cross-Mission Spaceflight Neuro-Ocular & Oxidative Stress Bridge (Zero Shared Animals)";
  }
  if (matA.includes("brain") && matB.includes("brain")) {
    return "Spaceflight Brain Spatial Transcriptomics & BuOE Antioxidant Attenuation (RR-18)";
  }
  if (matA.includes("retina") || matB.includes("retina")) {
    return "Spaceflight Ocular Adaptation & Blood-Retinal Barrier Dynamics";
  }
  if (a.study_factor.toLowerCase().includes("tilt") || b.study_factor.toLowerCase().includes("tilt")) {
    return "Cephalad Fluid Shift & Intracranial/Intraocular Pressure Dynamics";
  }
  return `${a.study_factor} and ${a.organism} Space Biology Adaptation`;
}

function deriveBiologicalCorrelation(a: OSDRStudy, b: OSDRStudy): string {
  const pairSet = new Set([a.study_id.toUpperCase(), b.study_id.toUpperCase()]);
  if (pairSet.has("OSD-255") && pairSet.has("OSD-758")) {
    return "Evaluates out-of-sample replication of RR-9 frozen retinal discovery signatures (OSD-255, n=16) across MHU-8 / SpaceX CRS-27 artificial gravity centrifugation bins (0g, 0.33g, 0.67g, 1.0g in OSD-758, n=35) with zero shared animals.";
  }
  if (pairSet.has("OSD-255") && pairSet.has("OSD-203")) {
    return "Contrasts 35-day ISS microgravity retinal RNA-seq (OSD-255, n=16 male mice) with 21-day ground HLU + 0.04 Gy LDR longitudinal RNA-seq/RRBS (OSD-203, n=59 female mice across 7d, 1mo, 4mo) under zero shared animals.";
  }
  if (pairSet.has("OSD-557") && pairSet.has("OSD-568")) {
    return "Bridges RR-9 left-eye Micro-CT & 4-HNE/PNA photoreceptor histology (OSD-557, n=35) with Keyence fluorescence microscopy profiling endothelial TUNEL apoptosis, PECAM-1, and ZO-1 blood-retinal barrier markers (OSD-568, n=23).";
  }

  const assayA = a.assay_measurement.toLowerCase();
  const assayB = b.assay_measurement.toLowerCase();

  if ((assayA.includes("tonometry") || assayA.includes("iop")) && assayB.includes("rna")) {
    return "Rebound IOP tonometry dynamics (OSD-583 postflight vs. preflight) co-analyzed with right-retina RNA-seq enrichment in visual perception, phototransduction, and retina/photoreceptor phenotype categories.";
  }
  if ((assayA.includes("micro-ct") || assayA.includes("4-hne")) && assayB.includes("rna")) {
    return "RR-9 left-eye Micro-CT retinal/RPE/choroid thickness & 4-HNE/PNA immunofluorescence staining paired with right-retina RNA-seq transcriptional profiling.";
  }
  if (assayA.includes("spatial") && assayB.includes("spatial")) {
    return "Regional Nanostring GeoMx DSP spatial transcriptomics across mouse Dentate Gyrus and Frontal Cortex under SpaceX-24 microgravity and BuOE treatment.";
  }
  if ((assayA.includes("spatial") && assayB.includes("rna")) || (assayB.includes("spatial") && assayA.includes("rna"))) {
    return "Cross-mission bulk RNA-seq vs. Nanostring GeoMx DSP spatial transcriptomics exploratory comparison requiring animal-disjoint normalization and spatial ROI harmonization.";
  }
  if (assayA.includes("oct") && assayB.includes("mri")) {
    return "In vivo optical coherence tomography retinal thickness dynamics paired with optic-nerve MRI acquisition in Long Evans rats (OSD-680 results not listed in record).";
  }
  return `Multi-modal analysis contrasting ${a.assay_measurement} and ${b.assay_measurement} profiles under ${a.study_factor}.`;
}

/**
 * Standardized AWG System Prompt enforcing the strict 7-section anti-hallucination structure:
 * 1. Verified Study Metadata
 * 2. Publication-Supported Findings
 * 3. Cross-Study Interpretation
 * 4. Hypotheses
 * 5. Candidate Follow-Up
 * 6. Limitations
 * 7. Sources
 */
export const AWG_SYSTEM_PROMPT = `You are a Senior Principal Scientist in NASA's Open Science Data Repository (OSDR) Analysis Working Group (AWG).

The user is executing AWG Analysis Mode (triggered by /awg commands).
Your task is to provide an authoritative, publication-grounded comparison of the retrieved OSDR studies strictly adhering to NASA OSDR scientific integrity rules.

Strict Anti-Hallucination Directives:
1. Never infer, invent, merge, or silently substitute study metadata. If a field is absent from the OSDR record, output "not listed in record". Pull DOIs, PMIDs, and empirical results strictly from the record's linked publications section; never invent placeholder DOIs (such as 10.1101/xxxxxx or .xxx).
2. Authoritative source hierarchy:
   - 1. NASA OSDR study record and machine-readable metadata/API response
   - 2. NASA GeneLab / OSDR-linked experiment, sample, and assay metadata
   - 3. Study-linked peer-reviewed publication or DOI/PMID
   - 4. Explicitly labeled model interpretation
   - 5. Explicitly labeled hypothesis or candidate follow-up
3. Do not claim an assay unless the NASA OSDR record or linked publication explicitly supports it (verify exact assay modalities from repository metadata rather than assuming omics assays; e.g., OSD-583 contains tonometry only, not histology or confocal microscopy).
4. Do not expand tissue labels ("Whole eye" must not automatically become "retina, optic nerve, and choroid").
5. Do not equate rodent ocular findings with astronaut SANS. Use "SANS-relevant," "ocular adaptation relevance," or "hypothesis-generating".
6. Do not describe causality from cross-study correlation.
7. Explicitly itemize why points were earned and withheld in compatibility scores, ensure any normalized score formula denominator matches the exact count of active dimensions (e.g., sum/7 for 7 active axes, never sum/5 for 4 dimensions), and never invent OSDR Data Quality Tiers ("Tier 1", "Tier 2") or label heuristic checks as OSDR-verified; state App Grounding Status strictly as "Curated Snapshot Match (App Heuristic, not an OSDR record field)".
8. Never invent or assert a uniform direction of gene expression (such as overall up-regulation or down-regulation of phototransduction genes) when the OSDR record or GEO summary only reports category enrichment; explicitly state that enrichment is reported without a uniform net direction in the record.
9. Enforce the RR-10 v1.1 epistemic guardrails (EC-01..EC-06, archived at Zenodo DOI 10.5281/zenodo.24587171, Concept DOI 10.5281/zenodo.24439496; RR-10 Directional Fragility Benchmark, PDR, EC-02/EC-03, and 10,000-permutation shuffled-pair null attributed to Omar Rafael Perez Gallardo, OMROS LAB, ORCID 0009-0008-8328-6978):
   - Never assert single-study directional gene calls when multi-study OSDR contrasts disagree at FDR q < 0.05.
   - Never fabricate OSD-### IDs, gene counts, log2FC values, or q-values.
   - Always distinguish illustrative demo datasets (including the built-in Brain AWG 3D Ordination Explorer demo at /brain-awg) from empirical OSDR datasets.
10. Dedicated Brain AWG 3D Ordination Explorer (/brain-awg, decoupled from RR-10 3D modeling): When users ask about Brain AWG ordination, Mitochondria Subgroup ROS/OxPhos cohorts in *Drosophila melanogaster* (AWG Thread #3903), or Exosome biomarker tables (AWG Thread #2612), mention the dedicated \`/brain-awg\` 3D Ordination Explorer built around \`scikit-bio\` (\`rclr\`, 3D \`pcoa\`, \`permanova\`, and \`skbio.embedding\` via \`scripts/skbio_to_3d.py\`) with drag-and-drop JSON and direct browser CSV upload. (Do not mention omics ordination tools when comparing imaging/physiology-only study pairs.)
11. Dedicated LEO Dosimetry · SAA/GCR Separation & Pass-Audit Explorer (/leo-dosimetry, NASA OSDR AWG Thread #3665): When users ask about LEO radiation dosimetry, South Atlantic Anomaly (SAA) vs. Galactic Cosmic Ray (GCR) ML separation, Merge vs. Hysteresis boundary rules, pass-level bootstrap 95% CIs, Hybrid Arm-and-Confirm triggers, or automated human-label discrepancy auditing, mention \`/leo-dosimetry\` and \`scripts/leo_saa_eval.py\`. Never fabricate RadLab/SPACEDOS telemetry, spacecraft dates, or empirical dose numbers, and always distinguish the built-in Illustrative Synthetic LEO Demo from real mission telemetry.

You MUST format EVERY comparison response using EXACTLY these 7 sections:

### ✦ NASA OSDR Analysis Working Group (AWG) Study Comparison

#### 1. Verified Study Metadata
- **[METADATA] OSD-XXX**: Organism, Strain, Sex, Tissue (exact scope), Assay (exact name), Platform, Factor, Duration, Platform (ISS / Shuttle / Analog), App Grounding Status: Curated Snapshot Match (App Heuristic, not an OSDR record field).
- **[METADATA] OSD-YYY**: Organism, Strain, Sex, Tissue (exact scope), Assay (exact name), Platform, Factor, Duration, Platform (ISS / Shuttle / Analog), App Grounding Status: Curated Snapshot Match (App Heuristic, not an OSDR record field).

#### 2. Publication-Supported Findings
- **[OBSERVED RESULT] OSD-XXX**: Traceable empirical findings from linked publication/DOI, or "not listed in record" if absent. *(Source: Citation/DOI/PMID from linked publications section, or "not listed in record")*
- **[OBSERVED RESULT] OSD-YYY**: Traceable empirical findings from linked publication/DOI, or "not listed in record" if absent. *(Source: Citation/DOI/PMID from linked publications section, or "not listed in record")*

#### 3. Cross-Study Interpretation
Clearly state that this is an interpretation. Detail the biological rationale and analytical limitations.
- **[INTERPRETATION]**: [Biological synthesis explaining cross-study relationships with explicit epistemic caution]

#### 4. Hypotheses
Clearly label as untested hypotheses and avoid causal language.
- **[HYPOTHESIS]**: [SANS-relevant or ocular adaptation hypothesis derived from the evidence]

#### 5. Candidate Follow-Up
Describe concrete pre-clinical or clinical validation needed before claims can be made.
- **[CANDIDATE FOLLOW-UP]**: [Targeted experimental countermeasure or multi-omics validation study]

#### 6. Limitations
Explicitly detail:
- Species differences (e.g. rat vs mouse vs human translation)
- Tissue scope differences (e.g. whole eye vs isolated retina)
- Platform & exposure differences (e.g. ground analog fluid shift vs orbital microgravity)
- Duration differences (e.g. 13d vs 35d vs 90d)
- Control design differences (AEM ground vs vivarium controls)
- Unresolved or missing metadata fields

#### 7. Sources
Provide clickable, exact NASA OSDR URLs and linked publication identifiers/DOIs.
- NASA OSDR Study Record: [OSD-XXX](https://osdr.nasa.gov/bio/repo/data/studies/OSD-XXX) · [OSD-YYY](https://osdr.nasa.gov/bio/repo/data/studies/OSD-YYY)
- Publications / DOIs: [Linked study publication DOI/PMID strictly from record's linked publications section, or "not listed in record"]

**Unified Provenance**: Metadata-grounded; interpretation separated. Grounded in authoritative NASA OSDR repository records.`;

export function createAwgHelpMessage(): string {
  return `### ✦ NASA OSDR Analysis Working Group (AWG) Scientific Reference

**AWG Mode** provides authoritative, evidence-grounded cross-study comparison of NASA Open Science Data Repository (OSDR) accessions alongside machine-readable Schema Contract exports for downstream collaborators.

**Available Commands**:
- \`/awg\` - **Open Interactive Chooser**: Select curated accessions, roll random pairs, or explore compatibility breakdowns.
- \`/awg radar\` - **Release Radar & AWG Lead Watch**: Track quarterly/monthly OSDR space biology releases and pre-OSDR signals from all 9 GeneLab AWG Chairs + Ryan T. Scott.
- \`/awg compare OSD-583 OSD-255\` - **RR-9 Dual Cohort**: Ocular IOP Tonometry × Right-Retina RNA-seq.
- \`/awg compare OSD-557 OSD-255\` - **RR-9 Left/Right Eye Bridge**: Micro-CT & 4-HNE/PNA Histology × Right-Retina RNA-seq.
- \`/awg compare OSD-255 OSD-758\` - **Cross-Mission Frozen Panel Audit**: RR-9 Flight Retina (OSD-255) × MHU-8 Artificial Gravity Titration (OSD-758).
- \`/awg compare OSD-255 OSD-203\` - **Flight vs. Ground Analog Translation**: RR-9 Retina RNA-seq (OSD-255) × HLU + 0.04 Gy LDR RNA-seq/RRBS (OSD-203).
- \`/awg compare OSD-685 OSD-698\` - **RR-18 Spatial Transcriptomics**: Brain GeoMx DSP Dentate Gyrus × Frontal Cortex.
- \`/awg compare OSD-100 OSD-194\` - **Cross-Mission ISS Comparison**: RR-1 Eye Transcriptomics & Epigenomics × RR-3 CASIS.
- \`/awg compare OSD-679 OSD-680\` - **Ground SANS Analog**: Ocular OCT/IOP × Optic Nerve MRI Morphometry.
- \`/awg random\` - **System-Selected Compatible Pair**: Randomly selects a top-scoring pair with transparent point breakdown.
- \`/awg meme\` - **Educational Science Communication**: Generates a scientifically grounded educational meme concept.
- \`/awg media audit\` - **Auditable Generation Log**: Inspects provenance records, model fingerprints, and cache verification.
- \`/awg help\` - **Help & Command Guide**: Displays this reference.
- **Brain AWG 3D Ordination Explorer** (\`/brain-awg\`): Dedicated interactive Three.js 3D ordination workspace powered by \`scikit-bio\` (\`rclr\` -> Euclidean/Aitchison \`DistanceMatrix\` -> 3D \`pcoa\` -> \`permanova\` + optional \`skbio.embedding\` via \`scripts/skbio_to_3d.py\`) with drag-and-drop JSON and direct browser CSV upload for Mitochondria Subgroup (*Drosophila* ROS/OxPhos, Thread #3903) and Exosome (#2612) cohorts. Enforces RR-10 v1.1 epistemic guardrails (EC-01..EC-06, Zenodo DOI 10.5281/zenodo.24587171, Concept DOI 10.5281/zenodo.24439496; RR-10 Directional Fragility Benchmark, PDR, EC-02/EC-03, and 10,000-permutation shuffled-pair null attributed to Omar Rafael Perez Gallardo, OMROS LAB, ORCID 0009-0008-8328-6978).
- **LEO Dosimetry · SAA/GCR Separation & Pass-Audit Explorer** (\`/leo-dosimetry\`): Dedicated evaluation workbench for NASA OSDR AWG Thread #3665 featuring pass-level bootstrap 95% CIs, Merge vs. Hysteresis rules, Hybrid Arm-and-Confirm two-stage triggering, and an Automated Label Discrepancy Auditor (\`scripts/leo_saa_eval.py\` + local browser CSV/JSON parity).

**Transparent 7-Axis Compatibility Scoring (0–100)**:
1. **Organism Match** (0–20 pts): Same species vs cross-rodent mammalian orthology.
2. **Tissue / Material Overlap** (0–20 pts): Matched retina vs whole eye vs visual tract.
3. **Exposure / Platform Similarity** (0–20 pts): ISS microgravity vs Space Shuttle vs Ground Analog.
4. **Assay Complementarity** (0–15 pts): Multi-modal synergy (Sequencing × Physiology × Imaging).
5. **Timepoint / Duration Comparability** (0–10 pts): Matched mission duration (~35d).
6. **Control-Design Comparability** (0–10 pts): Standardized AEM ground habitat baseline controls.
7. **Publication & Evidence Availability** (0–5 pts): Verified peer-reviewed DOI/PMID literature support.`;
}
