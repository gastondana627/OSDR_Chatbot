import assert from "assert";
import { createEvidenceBundle } from "../server/evidenceBundle";

const timestamp = new Date("2026-11-20T10:00:00.000Z");
const entries = [
  {
    prompt: "Compare OSD_255 and OSD-557",
    response: "The analysis cites OSD-583 as additional context.",
    citedAccessions: ["OSD-255", { study_id: "OSD_685" }, "not-an-accession"],
    model: "gemini-3.7-flash",
    provider: "gemini",
  },
  {
    prompt: "Check OSD-680 metadata",
    response: "Deterministic manifest lookup for OSD-680.",
    citedAccessions: ["OSD-680"],
    model: "local-rag-v1",
    provider: "local_deterministic",
  },
];

const markdown = createEvidenceBundle(entries, "markdown", timestamp);
assert.strictEqual(markdown.extension, "md");
assert.match(markdown.contentType, /text\/markdown/);
assert.ok(markdown.body.includes("2026-11-20T10:00:00.000Z"));
assert.match(markdown.body, /Format version:\*\* 1\.1/);
assert.match(markdown.body, /Compare OSD_255 and OSD-557/);
assert.match(markdown.body, /The analysis cites OSD-583 as additional context/);
assert.match(markdown.body, /OSD-255, OSD-685, OSD-557, OSD-583/);
assert.match(markdown.body, /gemini-3\.7-flash/);
assert.match(markdown.body, /Provider:\*\* gemini/);
assert.match(markdown.body, /source_provenance`\):\*\* llm_synthesis/);
assert.match(markdown.body, /source_provenance`\):\*\* osdr_record/);
assert.match(markdown.body, /osdr_record_version/);
assert.match(markdown.body, /curated_snapshot_utc/);
assert.match(markdown.body, /source_mode=curated_snapshot/);
assert.match(markdown.body, /osdr_records/);

const jsonBundle = createEvidenceBundle(entries, "json", timestamp);
assert.strictEqual(jsonBundle.extension, "json");
const parsed = JSON.parse(jsonBundle.body);
assert.strictEqual(parsed.formatVersion, "1.1");
assert.strictEqual(parsed.generatedAt, "2026-11-20T10:00:00.000Z");
assert.strictEqual(parsed.exported_utc, "2026-11-20T10:00:00.000Z");
assert.strictEqual(parsed.metadata_source_mode, "curated_snapshot");
assert.strictEqual(parsed.retrieved_utc, parsed.curated_snapshot_utc);
assert.ok(typeof parsed.osdr_record_version === "string" && parsed.osdr_record_version.length > 0);
assert.strictEqual(parsed.activeModel, "local-rag-v1");
assert.strictEqual(parsed.activeProvider, "local_deterministic");
assert.strictEqual(parsed.activeSourceProvenance, "osdr_record");
assert.ok(Array.isArray(parsed.osdr_records) && parsed.osdr_records.length >= 4);
assert.deepStrictEqual(parsed.entries[0].citedAccessions, ["OSD-255", "OSD-685", "OSD-557", "OSD-583"]);
assert.strictEqual(parsed.entries[0].userPrompt, entries[0].prompt);
assert.strictEqual(parsed.entries[0].assistantResponse, entries[0].response);
assert.strictEqual(parsed.entries[0].source_provenance, "llm_synthesis");
assert.strictEqual(parsed.entries[1].source_provenance, "osdr_record");
assert.ok(
  parsed.entries[0].osdr_records.some(
    (r: any) =>
      r.accession === "OSD-255" &&
      r.source_mode === "curated_snapshot" &&
      r.curated_snapshot_utc === "2026-12-07T00:00:00Z" &&
      r.data_quality === "curated_snapshot_match (App Heuristic, not an OSDR record field)"
  )
);
assert.ok(
  parsed.entries[1].osdr_records.some(
    (r: any) =>
      r.accession === "OSD-680" &&
      r.osdr_record_version === "OSDR v3 (release 2024-12-16)" &&
      r.linked_publication_count === 0
  )
);

console.log("Evidence bundle formatting tests passed.");
