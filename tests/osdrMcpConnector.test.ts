import assert from "assert";
import http from "http";
import { createExpressApp } from "../server/app";
import {
  setOsdrMcpFetchForTesting,
  resetOsdrMcpStateForTesting,
  pingOsdrMcp,
  fetchOsdrMcpStudyInfo,
  fetchOsdrMcpTopDegs,
  getOsdrMcpDiagnostics,
  parseStudyInfoMarkdown,
  parseSelectAssaysMarkdown,
} from "../server/osdrMcpClient";

const SAMPLE_STUDY_INFO_MD = `## Study: OSD-255

**Project Title:** Rodent Research-9
**Project Type:** Spaceflight Study
**Organism:** Mus musculus (Taxonomy: 10090)
**Mission(s):** SpaceX-12

**Description:** Right-retina RNA-seq spaceflight dataset.

### Assay Details

| Assay ID | Technology | Measurement | Analysis Method | Factors 1 | Factors 2 | Material 1 | Material 2 |
|----------|-----------|-------------|-----------------|-----------|-----------|------------|------------|
| \`OSD-255-1bba53d0f02d72d8402cb60ca02230cb\` | RNA Sequencing (RNA-Seq) | transcription profiling | DESeq2 | Space Flight | Ground Control | Right retina | Right retina |

**CSV (copy-and-save as \`study_OSD-255_assays.csv\`):**
\`\`\`csv
assay_id,technology,measurement,analysis_method,factors_1,factors_2,material_1,material_2
OSD-255-1bba53d0f02d72d8402cb60ca02230cb,RNA Sequencing (RNA-Seq),transcription profiling,DESeq2,Space Flight,Ground Control,Right retina,Right retina
\`\`\``;

const SAMPLE_SELECT_ASSAYS_MD = `## Factor arrays across all assays for study: OSD-255

| Index | Factors |
|-------|---------|
| 1 | Ground Control |
| 2 | Space Flight |`;

const SAMPLE_DEGS_MD = `## Top 10 Up/Down Regulated Genes (OSD-255-1bba53d0f02d72d8402cb60ca02230cb)

| Gene | log2fc | adj_p_value |
|------|--------|-------------|
| GeneA | 1.85 | 0.004 |

\`\`\`csv
gene,log2fc,adj_p_value
GeneA,1.85,0.004
\`\`\``;

function makeSseResponse(payload: unknown): Response {
  const sseBody = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  return new Response(sseBody, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function runTests() {
  console.log("=== Running NASA OSDR Knowledge Graph MCP Connector Tests ===\n");

  // Test 1: Pure Markdown & CSV Parsers
  console.log("1. Testing Markdown/CSV parsers for get_study_info & select_assays...");
  {
    const parsedInfo = parseStudyInfoMarkdown("OSD-255", SAMPLE_STUDY_INFO_MD);
    assert.strictEqual(parsedInfo.accession, "OSD-255");
    assert.strictEqual(parsedInfo.found, true);
    assert.strictEqual(parsedInfo.projectTitle, "Rodent Research-9");
    assert.strictEqual(parsedInfo.organism, "Mus musculus (Taxonomy: 10090)");
    assert.strictEqual(parsedInfo.mission, "SpaceX-12");
    assert.strictEqual(parsedInfo.assays.length, 1);
    assert.strictEqual(parsedInfo.assays[0].assayId, "OSD-255-1bba53d0f02d72d8402cb60ca02230cb");
    assert.strictEqual(parsedInfo.assays[0].analysisMethod, "DESeq2");
    assert.strictEqual(parsedInfo.assays[0].factors1, "Space Flight");
    assert.strictEqual(parsedInfo.assays[0].material1, "Right retina");

    const groups = parseSelectAssaysMarkdown(SAMPLE_SELECT_ASSAYS_MD);
    assert.deepStrictEqual(groups, [
      { index: 1, label: "Ground Control" },
      { index: 2, label: "Space Flight" },
    ]);
    console.log("   ✓ Study info CSV & factor groups parsed accurately");
  }

  // Test 2: pingOsdrMcp(), Session Lifecycle, Cache, & Auto-Renewal on Expiry
  console.log("\n2. Testing pingOsdrMcp, session lifecycle, cache, and expired-session recovery...");
  {
    resetOsdrMcpStateForTesting();
    let createSessionCount = 0;
    let studyInfoCalls = 0;
    let degCalls = 0;
    let expireNextStudyCallOnce = false;

    setOsdrMcpFetchForTesting(async (_input, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const { id, method, params } = body;

      if (method === "initialize") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mcp-genelab", version: "1.0.0" },
          },
        });
      }

      if (method === "tools/list") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              { name: "create_session" },
              { name: "get_study_info" },
              { name: "select_assays" },
              { name: "find_differentially_expressed_genes" },
            ],
          },
        });
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments || {};

        if (toolName === "create_session") {
          createSessionCount++;
          return makeSseResponse({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `session_id: sess_mock_${createSessionCount}` }],
            },
          });
        }

        if (toolName === "get_study_info") {
          studyInfoCalls++;
          if (expireNextStudyCallOnce) {
            expireNextStudyCallOnce = false;
            return makeSseResponse({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "Error: session unknown or expired. Call create_session()." }],
              },
            });
          }
          assert.ok(String(args.session_id || "").startsWith("sess_mock_"));
          return makeSseResponse({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: SAMPLE_STUDY_INFO_MD }] },
          });
        }

        if (toolName === "select_assays") {
          return makeSseResponse({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: SAMPLE_SELECT_ASSAYS_MD }] },
          });
        }

        if (toolName === "find_differentially_expressed_genes") {
          degCalls++;
          return makeSseResponse({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: SAMPLE_DEGS_MD }] },
          });
        }
      }

      throw new Error(`Unexpected MCP method: ${method}`);
    });

    const pingRes = await pingOsdrMcp();
    assert.strictEqual(pingRes.success, true);
    assert.strictEqual(pingRes.serverName, "mcp-genelab");
    assert.strictEqual(pingRes.toolCount, 4);

    const studyRes = await fetchOsdrMcpStudyInfo("OSD-255");
    assert.strictEqual(studyRes.found, true);
    assert.strictEqual(studyRes.assays.length, 1);
    assert.strictEqual(createSessionCount, 1, "Should create session once");
    assert.strictEqual(studyInfoCalls, 1);

    // Cached repeat call must not issue extra network calls
    const cachedStudy = await fetchOsdrMcpStudyInfo("osd255");
    assert.strictEqual(cachedStudy.accession, "OSD-255");
    assert.strictEqual(studyInfoCalls, 1, "Cached lookup should not re-query MCP");

    // Force refresh with simulated session expiry -> auto-renews session and retries once
    expireNextStudyCallOnce = true;
    const refreshed = await fetchOsdrMcpStudyInfo("OSD-255", { forceRefresh: true });
    assert.strictEqual(refreshed.found, true);
    assert.strictEqual(createSessionCount, 2, "Expired session must trigger automatic renewal");
    assert.strictEqual(studyInfoCalls, 3);

    const degRes = await fetchOsdrMcpTopDegs("OSD-255-1bba53d0f02d72d8402cb60ca02230cb", { topN: 10 });
    assert.strictEqual(degRes.found, true);
    assert.ok(degRes.rawMarkdown.includes("GeneA"));
    assert.ok(degRes.csvText.includes("gene,log2fc,adj_p_value"));
    assert.strictEqual(degCalls, 1);

    const diag = getOsdrMcpDiagnostics();
    assert.strictEqual(diag.connectionStatus, "connected");
    assert.ok(diag.cachedStudies.includes("OSD-255"));

    console.log("   ✓ Ping, session auto-renewal, caching, and DEG extraction verified");
  }

  // Test 3: Graceful Offline / Error Handling & Invalid Input Guards
  console.log("\n3. Testing graceful offline/error handling and invalid ID rejection...");
  {
    const badStudy = await fetchOsdrMcpStudyInfo("NOT_A_STUDY");
    assert.strictEqual(badStudy.found, false);
    assert.ok(badStudy.error?.includes("Invalid OSDR accession"));

    const badDegs = await fetchOsdrMcpTopDegs("OSD-255");
    assert.strictEqual(badDegs.found, false);
    assert.ok(badDegs.error?.includes("Invalid assay_id format"));

    setOsdrMcpFetchForTesting(async () => {
      throw new Error("Simulated network outage");
    });

    const failedPing = await pingOsdrMcp();
    assert.strictEqual(failedPing.success, false);
    assert.ok(failedPing.error?.includes("Simulated network outage"));

    const failedStudy = await fetchOsdrMcpStudyInfo("OSD-999", { forceRefresh: true });
    assert.strictEqual(failedStudy.found, false);
    assert.ok(failedStudy.error?.includes("Simulated network outage"));
    assert.strictEqual(getOsdrMcpDiagnostics().connectionStatus, "offline");
    console.log("   ✓ Offline errors & malformed inputs handled cleanly without crashing");
  }

  // Test 4: Express API Endpoints (/api/osdr/mcp/*)
  console.log("\n4. Testing Express API routes (/api/osdr/mcp/*)...");
  {
    resetOsdrMcpStateForTesting();
    setOsdrMcpFetchForTesting(async (_input, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const { id, method, params } = body;
      if (method === "initialize") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "mcp-genelab", version: "1.0.0" } },
        });
      }
      if (method === "tools/list") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "create_session" }, { name: "get_study_info" }] },
        });
      }
      if (params?.name === "create_session") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "session_id: sess_route_1" }] },
        });
      }
      if (params?.name === "get_study_info") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: SAMPLE_STUDY_INFO_MD }] },
        });
      }
      if (params?.name === "select_assays") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: SAMPLE_SELECT_ASSAYS_MD }] },
        });
      }
      if (params?.name === "find_differentially_expressed_genes") {
        return makeSseResponse({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: SAMPLE_DEGS_MD }] },
        });
      }
      throw new Error("Unexpected tool call in route test");
    });

    const app = createExpressApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://localhost:${port}`;

    try {
      const rStatus = await fetch(`${baseUrl}/api/osdr/mcp/status`);
      assert.strictEqual(rStatus.status, 200);
      const dStatus = await rStatus.json();
      assert.strictEqual(dStatus.mcp.endpoint, "https://visualization.osdr.nasa.gov/kg/mcp");

      const rPing = await fetch(`${baseUrl}/api/osdr/mcp/test-connection`, { method: "POST" });
      assert.strictEqual(rPing.status, 200);
      const dPing = await rPing.json();
      assert.strictEqual(dPing.testResult.success, true);
      assert.strictEqual(dPing.mcp.toolCount, 2);

      const rStudy = await fetch(`${baseUrl}/api/osdr/mcp/study/OSD-255`);
      assert.strictEqual(rStudy.status, 200);
      const dStudy = await rStudy.json();
      assert.strictEqual(dStudy.study.found, true);
      assert.strictEqual(dStudy.study.assays[0].assayId, "OSD-255-1bba53d0f02d72d8402cb60ca02230cb");

      const rBadStudy = await fetch(`${baseUrl}/api/osdr/mcp/study/INVALID`);
      assert.strictEqual(rBadStudy.status, 400);

      const rDegs = await fetch(`${baseUrl}/api/osdr/mcp/degs/OSD-255-1bba53d0f02d72d8402cb60ca02230cb`);
      assert.strictEqual(rDegs.status, 200);
      const dDegs = await rDegs.json();
      assert.strictEqual(dDegs.degs.found, true);
      assert.ok(dDegs.degs.rawMarkdown.includes("GeneA"));

      console.log("   ✓ Express /api/osdr/mcp/* routes verified cleanly");
    } finally {
      server.close();
      resetOsdrMcpStateForTesting();
    }
  }

  console.log("\n============================================================");
  console.log("🎉 ALL NASA OSDR KNOWLEDGE GRAPH MCP CONNECTOR TESTS PASSED!");
  console.log("============================================================\n");
}

runTests().catch((err) => {
  console.error("❌ OSDR MCP connector test failed:", err);
  process.exit(1);
});
