import { getStudyManifest } from "./studyManifests";
import { getStudyById } from "./osdrClient";

export type EvidenceBundleFormat = "markdown" | "json";
export type EvidenceSourceProvenance = "osdr_record" | "llm_synthesis";

export interface EvidenceBundleEntryInput {
  prompt?: unknown;
  response?: unknown;
  citedAccessions?: unknown;
  model?: unknown;
  provider?: unknown;
  sourceProvenance?: unknown;
}

export interface EvidenceBundleStudyRecord {
  accession: string;
  osdr_record_version: string;
  source_mode: "live_api" | "curated_snapshot";
  curated_snapshot_utc: string;
  retrieved_utc: string;
  source_url: string;
  data_quality: string;
  linked_publication_count: number;
}

interface EvidenceBundleEntry {
  userPrompt: string;
  assistantResponse: string;
  citedAccessions: string[];
  model: string;
  provider: string;
  source_provenance: EvidenceSourceProvenance;
  source_mode: "live_api" | "curated_snapshot" | "hybrid";
  osdr_record_version: string;
  curated_snapshot_utc: string;
  retrieved_utc: string;
  osdr_records: EvidenceBundleStudyRecord[];
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function canonicalizeAccession(value: string): string | undefined {
  const match = value.trim().match(/^OSD[-_]?(\d+)$/i);
  return match ? `OSD-${match[1]}` : undefined;
}

function collectAccessions(entry: EvidenceBundleEntryInput): string[] {
  const text = [asText(entry.prompt), asText(entry.response)].join("\n");
  const found = text.match(/OSD[-_]?\d+/gi) || [];
  const supplied = Array.isArray(entry.citedAccessions)
    ? entry.citedAccessions
        .map((value) => {
          if (typeof value === "string") return value;
          if (!value || typeof value !== "object") return undefined;
          const record = value as Record<string, unknown>;
          return [record.study_id, record.accession, record.id].find(
            (candidate): candidate is string => typeof candidate === "string"
          );
        })
        .filter((value): value is string => typeof value === "string")
    : [];
  const normalized = [...supplied, ...found]
    .map(canonicalizeAccession)
    .filter((accession): accession is string => accession !== undefined);
  return Array.from(new Set(normalized));
}

function resolveSourceProvenance(entry: EvidenceBundleEntryInput, provider: string): EvidenceSourceProvenance {
  const raw = asText(entry.sourceProvenance);
  if (raw === "osdr_record" || raw === "llm_synthesis") {
    return raw;
  }
  return provider === "local_deterministic" ? "osdr_record" : "llm_synthesis";
}

function formatEvidenceDataQuality(rawTier: string): string {
  switch (rawTier) {
    case "verified":
      return "curated_snapshot_match (App Heuristic, not an OSDR record field)";
    case "partially_verified":
      return "partial_curated_match (App Heuristic, not an OSDR record field)";
    default:
      return "unresolved (App Heuristic, not an OSDR record field)";
  }
}

function buildOsdrRecords(accessions: string[], generatedAt: string): EvidenceBundleStudyRecord[] {
  return accessions.map((accession) => {
    const manifest = getStudyManifest(accession);
    const study = getStudyById(accession);
    const osdrRecordVersion =
      manifest?.osdrRecordVersion || "Not specified in local OSDR manifest";
    const sourceMode: "live_api" | "curated_snapshot" =
      study?.source_type === "live_api" ? "live_api" : "curated_snapshot";
    const curatedSnapshotUtc =
      manifest?.sourceRetrievalTimestamp || study?.fetched_at || generatedAt;
    const retrievedUtc =
      sourceMode === "live_api"
        ? study?.fetched_at || curatedSnapshotUtc
        : curatedSnapshotUtc;
    const sourceUrl =
      manifest?.osdrRecordUrl || `https://osdr.nasa.gov/bio/repo/data/studies/${accession}`;
    const rawTier = manifest?.confidence || study?.data_quality || "unresolved";
    const linkedPublicationCount = manifest
      ? manifest.linkedPublications.length
      : study?.doi || study?.pmid
        ? 1
        : 0;
    return {
      accession,
      osdr_record_version: osdrRecordVersion,
      source_mode: sourceMode,
      curated_snapshot_utc: curatedSnapshotUtc,
      retrieved_utc: retrievedUtc,
      source_url: sourceUrl,
      data_quality: formatEvidenceDataQuality(rawTier),
      linked_publication_count: linkedPublicationCount,
    };
  });
}

function summarizeRecordVersions(records: EvidenceBundleStudyRecord[]): string {
  const versions = Array.from(
    new Set(records.map((rec) => `${rec.accession}:${rec.osdr_record_version}`))
  );
  return versions.length > 0 ? versions.join(", ") : "not listed in record";
}

function summarizeSourceMode(
  records: EvidenceBundleStudyRecord[]
): "live_api" | "curated_snapshot" | "hybrid" {
  if (records.length === 0) return "curated_snapshot";
  const modes = new Set(records.map((r) => r.source_mode));
  if (modes.size > 1) return "hybrid";
  return modes.has("live_api") ? "live_api" : "curated_snapshot";
}

function summarizeSnapshotUtc(records: EvidenceBundleStudyRecord[], fallbackUtc: string): string {
  const timestamps = Array.from(
    new Set(records.map((rec) => rec.curated_snapshot_utc).filter(Boolean))
  );
  if (timestamps.length === 0) return fallbackUtc;
  if (timestamps.length === 1) return timestamps[0];
  return timestamps.join(", ");
}

function normalizeEntry(entry: EvidenceBundleEntryInput, generatedAt: string): EvidenceBundleEntry {
  const provider = asText(entry.provider) || "Not reported";
  const citedAccessions = collectAccessions(entry);
  const osdrRecords = buildOsdrRecords(citedAccessions, generatedAt);
  const snapshotSummary = summarizeSnapshotUtc(osdrRecords, generatedAt);
  return {
    userPrompt: asText(entry.prompt),
    assistantResponse: asText(entry.response),
    citedAccessions,
    model: asText(entry.model) || "Not reported",
    provider,
    source_provenance: resolveSourceProvenance(entry, provider),
    source_mode: summarizeSourceMode(osdrRecords),
    osdr_record_version: summarizeRecordVersions(osdrRecords),
    curated_snapshot_utc: snapshotSummary,
    retrieved_utc: snapshotSummary,
    osdr_records: osdrRecords,
  };
}

export function createEvidenceBundle(
  input: EvidenceBundleEntryInput[],
  format: EvidenceBundleFormat,
  timestamp: Date = new Date()
): { body: string; contentType: string; extension: string } {
  const generatedAt = timestamp.toISOString();
  const entries = input.map((entry) => normalizeEntry(entry, generatedAt));
  const uniqueRecordsMap = new Map<string, EvidenceBundleStudyRecord>();
  for (const entry of entries) {
    for (const rec of entry.osdr_records) {
      if (!uniqueRecordsMap.has(rec.accession)) {
        uniqueRecordsMap.set(rec.accession, rec);
      }
    }
  }
  const osdrRecordsSummary = Array.from(uniqueRecordsMap.values());
  const topSourceMode = summarizeSourceMode(osdrRecordsSummary);
  const topSnapshotUtc = summarizeSnapshotUtc(osdrRecordsSummary, generatedAt);

  if (format === "json") {
    const latest = entries[entries.length - 1];
    return {
      body: JSON.stringify(
        {
          formatVersion: "1.1",
          generatedAt,
          exported_utc: generatedAt,
          metadata_source_mode: topSourceMode,
          curated_snapshot_utc: topSnapshotUtc,
          retrieved_utc: topSnapshotUtc,
          osdr_record_version: summarizeRecordVersions(osdrRecordsSummary),
          activeModel: latest?.model || "Not reported",
          activeProvider: latest?.provider || "Not reported",
          activeSourceProvenance: latest?.source_provenance || "llm_synthesis",
          osdr_records: osdrRecordsSummary,
          entries,
        },
        null,
        2
      ),
      contentType: "application/json; charset=utf-8",
      extension: "json",
    };
  }

  const sections = entries.map((entry, index) => {
    const recordLines =
      entry.osdr_records.length > 0
        ? [
            `**OSDR record metadata (\`osdr_records\`):**`,
            ...entry.osdr_records.map(
              (rec) =>
                `- ${rec.accession}: version=${rec.osdr_record_version}; source_mode=${rec.source_mode}; curated_snapshot_utc=${rec.curated_snapshot_utc}; source=${rec.source_url}; data_quality=${rec.data_quality}; linked_publications=${rec.linked_publication_count}`
            ),
          ]
        : [`**OSDR record metadata (\`osdr_records\`):** None cited`];

    return [
      `## Exchange ${index + 1}`,
      "",
      `**User prompt**`,
      "",
      entry.userPrompt || "_No prompt recorded._",
      "",
      `**Assistant response**`,
      "",
      entry.assistantResponse || "_No response recorded._",
      "",
      `**Cited OSDR accessions:** ${entry.citedAccessions.join(", ") || "None"}`,
      `**Model:** ${entry.model}`,
      `**Provider:** ${entry.provider}`,
      `**Source provenance (\`source_provenance\`):** ${entry.source_provenance}`,
      `**Metadata source mode (\`source_mode\`):** ${entry.source_mode}`,
      `**OSDR record version (\`osdr_record_version\`):** ${entry.osdr_record_version}`,
      `**Curated snapshot UTC (\`curated_snapshot_utc\`):** ${entry.curated_snapshot_utc}`,
      ...recordLines,
    ].join("\n");
  });

  return {
    body: [
      "# OSDR ChatBot Evidence Bundle",
      "",
      `**Format version:** 1.1`,
      `**Exported (UTC):** ${generatedAt}`,
      `**Metadata source mode:** ${topSourceMode}`,
      `**Curated snapshot (UTC):** ${topSnapshotUtc}`,
      `**OSDR record versions:** ${summarizeRecordVersions(osdrRecordsSummary)}`,
      "",
      ...sections,
      "",
    ].join("\n"),
    contentType: "text/markdown; charset=utf-8",
    extension: "md",
  };
}
