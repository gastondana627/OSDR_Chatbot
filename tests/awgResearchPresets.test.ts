import assert from "assert";
import { getStudyById } from "../server/rag";
import {
  AWG_RESEARCH_PRESETS,
  AWG_SYSTEM_PROMPT,
  CORE_AWG_ACCESSIONS,
  formatPresetCompatibilityContext,
  formatStudyManifestContextBlock,
  parseAwgQuery,
  resolveAwgResearchPreset,
} from "../server/awg";
import {
  createPlaceholderDoiStreamSanitizer,
  sanitizePlaceholderDois,
} from "../server/textProviders";

for (const accession of CORE_AWG_ACCESSIONS) {
  const study = getStudyById(accession);
  assert.ok(study, `${accession} must be present in the curated study index`);
  assert.strictEqual(study?.study_id, accession, `${accession} must use its canonical accession key`);
  assert.ok(study?.title.trim(), `${accession} must have a title`);
  assert.ok(study?.organism.trim(), `${accession} must have organism metadata`);
  assert.ok(study?.material_type.trim(), `${accession} must have tissue/material metadata`);
  assert.ok(study?.assay_measurement.trim(), `${accession} must have assay metadata`);
}

for (const preset of AWG_RESEARCH_PRESETS) {
  const parsed = parseAwgQuery(`/awg preset ${preset.id}`);
  assert.strictEqual(parsed.action, "research_preset");
  assert.strictEqual(parsed.researchPresetId, preset.id);

  const resolved = resolveAwgResearchPreset(preset.id);
  assert.ok(resolved, `${preset.id} must resolve`);
  assert.deepStrictEqual(resolved?.missingAccessions, [], `${preset.id} must resolve every requested study`);
  assert.deepStrictEqual(
    resolved?.studies.map((study) => study.study_id),
    preset.accessions,
    `${preset.id} must preserve its curated accession order`
  );
}

const rr9 = resolveAwgResearchPreset("rr9-multimodal-retina");
assert.ok(rr9?.preset.analysisNotes.some((note) => note.includes("n=16") && note.includes("CC1/CC2")));

const rr18 = resolveAwgResearchPreset("rr18-brain-buoe");
assert.ok(rr18?.preset.analysisNotes.some((note) => note.includes("MICE-Elastic") && note.includes("KNN")));

// Manifest context injection for one-click presets
const osd680Block = formatStudyManifestContextBlock(getStudyById("OSD-680")!);
assert.ok(osd680Block.includes("Long Evans"));
assert.ok(osd680Block.includes("Male & Female"));
assert.ok(osd680Block.includes("Sample Count: 68"));
assert.ok(osd680Block.includes("OSDR v3 (release 2024-12-16)"));
assert.ok(osd680Block.includes("Curated Snapshot Match (App Heuristic, not an OSDR record field)"));
assert.ok(osd680Block.includes("not listed in record"));
assert.ok(!osd680Block.includes("CO2"));
assert.ok(!osd680Block.toLowerCase().includes("optic nerve sheath distension"));

const osd583Block = formatStudyManifestContextBlock(getStudyById("OSD-583")!);
assert.ok(osd583Block.includes("Assays (ONLY report these verified assays for OSD-583): Intraocular Pressure Tonometry (Rebound Tonometry"));
assert.ok(osd583Block.includes("14.4"));

const rr9Compat = formatPresetCompatibilityContext(rr9!.studies);
assert.ok(rr9Compat.includes("10.1038/s41598-019-44696-0") || rr9Compat.includes("sum/7"));
assert.ok(AWG_SYSTEM_PROMPT.includes("Curated Snapshot Match (App Heuristic, not an OSDR record field)"));
assert.ok(AWG_SYSTEM_PROMPT.includes("without a uniform net direction"));
assert.ok(AWG_SYSTEM_PROMPT.includes("not listed in record"));

// Placeholder DOI guardrail (static + split-chunk streaming)
const dirty = "Unverified preprint DOI: 10.1101/xxxxxx, link [10.1101/xxxxxx](https://doi.org/10.1101/xxxxxx), suffix 10.1038/s41598.xxx, valid 10.1038/s41598-019-44696-0.";
const cleaned = sanitizePlaceholderDois(dirty);
assert.ok(!cleaned.includes("10.1101/xxxxxx"));
assert.ok(!cleaned.includes("s41598.xxx"));
assert.ok(cleaned.includes("not listed in record"));
assert.ok(cleaned.includes("10.1038/s41598-019-44696-0"));

const streamSanitizer = createPlaceholderDoiStreamSanitizer();
const streamedOut =
  ["See [10.110", "1/xxxxxx]", "(https://doi.org/10.1101/xxxxxx)", " and 10.1038/s41598-019-44696-0."]
    .map((chunk) => streamSanitizer.push(chunk))
    .join("") + streamSanitizer.flush();
assert.ok(!streamedOut.includes("10.1101/xxxxxx"));
assert.ok(streamedOut.includes("not listed in record"));
assert.ok(streamedOut.includes("10.1038/s41598-019-44696-0"));

console.log("AWG curated accession and research preset tests passed.");
