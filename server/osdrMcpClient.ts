/**
 * NASA OSDR / GeneLab Knowledge Graph MCP Client (Streamable HTTP JSON-RPC 2.0)
 *
 * Connects cleanly to NASA's public hosted MCP endpoint (`sbl-sdsc/mcp-genelab`)
 * at `https://visualization.osdr.nasa.gov/kg/mcp` without external dependencies.
 * Zero live network calls are issued when a mock fetch hook is active in tests.
 */

export const DEFAULT_OSDR_MCP_ENDPOINT =
  process.env.OSDR_MCP_URL || "https://visualization.osdr.nasa.gov/kg/mcp";

export const OSDR_MCP_ATTRIBUTION =
  "NASA OSDR / GeneLab Knowledge Graph MCP (sbl-sdsc/mcp-genelab)";

const SESSION_TTL_MS = 45 * 60 * 1000;
const STUDY_CACHE_TTL_MS = 15 * 60 * 1000;

export interface OsdrMcpAssayRecord {
  assayId: string;
  technology: string;
  measurement: string;
  analysisMethod: string;
  factors1: string;
  factors2: string;
  material1: string;
  material2: string;
}

export interface OsdrMcpStudyInfo {
  accession: string;
  found: boolean;
  projectTitle: string;
  projectType: string;
  organism: string;
  mission: string;
  description: string;
  assays: OsdrMcpAssayRecord[];
  factorGroups: Array<{ index: number; label: string }>;
  rawMarkdown: string;
  csvText: string;
  retrievedUtc: string;
  sourceEndpoint: string;
  attribution: string;
  error?: string;
}

export interface OsdrMcpDegResult {
  assayId: string;
  found: boolean;
  topN: number;
  adjPThreshold: number;
  rawMarkdown: string;
  csvText: string;
  retrievedUtc: string;
  sourceEndpoint: string;
  attribution: string;
  error?: string;
}

export interface OsdrMcpDiagnostics {
  enabled: boolean;
  endpoint: string;
  attribution: string;
  connectionStatus: "connected" | "degraded" | "offline" | "untested";
  serverName: string | null;
  serverVersion: string | null;
  protocolVersion: string | null;
  toolCount: number;
  tools: string[];
  totalCalls: number;
  failedCalls: number;
  cachedStudies: string[];
  lastCheckedAt: string | null;
  lastSuccessfulCallAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
}

export interface OsdrMcpPingResult {
  success: boolean;
  latencyMs: number;
  serverName: string | null;
  serverVersion: string | null;
  toolCount: number;
  tools: string[];
  error?: string;
}

type FetchLike = typeof fetch;

let customFetchForTesting: FetchLike | null = null;
let cachedSessionId: string | null = null;
let cachedSessionExpiresAt = 0;

const studyCache = new Map<string, { value: OsdrMcpStudyInfo; expiresAt: number }>();

let connectionStatus: OsdrMcpDiagnostics["connectionStatus"] = "untested";
let serverName: string | null = null;
let serverVersion: string | null = null;
let protocolVersion: string | null = null;
let discoveredTools: string[] = [];
let totalCalls = 0;
let failedCalls = 0;
let lastCheckedAt: string | null = null;
let lastSuccessfulCallAt: string | null = null;
let lastLatencyMs: number | null = null;
let lastError: string | null = null;
let nextRpcId = 1;

export function setOsdrMcpFetchForTesting(fn: FetchLike | null): void {
  customFetchForTesting = fn;
}

export function resetOsdrMcpStateForTesting(): void {
  customFetchForTesting = null;
  cachedSessionId = null;
  cachedSessionExpiresAt = 0;
  studyCache.clear();
  connectionStatus = "untested";
  serverName = null;
  serverVersion = null;
  protocolVersion = null;
  discoveredTools = [];
  totalCalls = 0;
  failedCalls = 0;
  lastCheckedAt = null;
  lastSuccessfulCallAt = null;
  lastLatencyMs = null;
  lastError = null;
  nextRpcId = 1;
}

function getRuntimeFetch(): FetchLike {
  return customFetchForTesting || fetch;
}

function normalizeStudyId(rawId: string): string | null {
  const match = String(rawId || "").trim().match(/^OSD[-_]?(\d+)$/i);
  return match ? `OSD-${match[1]}` : null;
}

function parseSseOrJsonRpcPayload(rawBody: string, contentType: string): any {
  const trimmed = String(rawBody || "").trim();
  if (!trimmed) {
    throw new Error("Empty response from NASA OSDR MCP server");
  }

  if (contentType.includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }

  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);

  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(dataLines[i]);
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
        return parsed;
      }
    } catch {
      // keep scanning SSE lines
    }
  }

  throw new Error("Unable to parse JSON-RPC message from MCP SSE stream");
}

async function callMcpJsonRpc(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number = 8000
): Promise<any> {
  const endpoint = DEFAULT_OSDR_MCP_ENDPOINT;
  const start = Date.now();
  const id = nextRpcId++;
  totalCalls++;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await getRuntimeFetch()(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "NASA-OSDR-ChatBot/1.2",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);

    const latency = Math.max(1, Date.now() - start);
    lastLatencyMs = latency;
    lastCheckedAt = new Date().toISOString();

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      failedCalls++;
      connectionStatus = res.status >= 500 ? "degraded" : "offline";
      lastError = `HTTP ${res.status}: ${errText || res.statusText}`;
      throw new Error(lastError);
    }

    const contentType = res.headers.get("content-type") || "";
    const bodyText = await res.text();
    const rpc = parseSseOrJsonRpcPayload(bodyText, contentType);

    if (rpc?.error) {
      failedCalls++;
      connectionStatus = "degraded";
      lastError = rpc.error.message || `MCP RPC error (${rpc.error.code || "unknown"})`;
      throw new Error(lastError);
    }

    connectionStatus = "connected";
    lastSuccessfulCallAt = new Date().toISOString();
    lastError = null;
    return rpc?.result;
  } catch (err: any) {
    clearTimeout(timer);
    if (!lastCheckedAt) {
      lastCheckedAt = new Date().toISOString();
    }
    if (err?.name === "AbortError") {
      failedCalls++;
      connectionStatus = "offline";
      lastError = `MCP request timed out after ${timeoutMs}ms`;
      throw new Error(lastError);
    }
    if (!lastError || err?.message !== lastError) {
      failedCalls++;
      connectionStatus = "offline";
      lastError = err?.message || "Failed to connect to NASA OSDR MCP";
    }
    throw err;
  }
}

function extractTextContent(result: any): string {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n\n")
    .trim();
}

export async function ensureMcpSession(forceNew: boolean = false): Promise<string> {
  if (!forceNew && cachedSessionId && Date.now() < cachedSessionExpiresAt) {
    return cachedSessionId;
  }

  const res = await callMcpJsonRpc("tools/call", {
    name: "create_session",
    arguments: {},
  });
  const text = extractTextContent(res);
  const match = text.match(/session_id:\s*([A-Za-z0-9_-]+)/i);
  if (!match?.[1]) {
    throw new Error("MCP create_session did not return a valid session_id");
  }
  cachedSessionId = match[1];
  cachedSessionExpiresAt = Date.now() + SESSION_TTL_MS;
  return cachedSessionId;
}

function isSessionExpiredMessage(text: string): boolean {
  return /\b(?:session|session_id)\b[^\n]*(?:unknown|expired|not found|invalid|missing)/i.test(text);
}

export async function callMcpToolWithSession(
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number = 10000
): Promise<{ text: string; isError: boolean }> {
  let sessionId = await ensureMcpSession(false);

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await callMcpJsonRpc(
      "tools/call",
      {
        name: toolName,
        arguments: {
          ...args,
          session_id: sessionId,
        },
      },
      timeoutMs
    );
    const text = extractTextContent(res);
    const isError = Boolean(res?.isError);

    if (attempt === 0 && (isError || isSessionExpiredMessage(text)) && isSessionExpiredMessage(text)) {
      cachedSessionId = null;
      cachedSessionExpiresAt = 0;
      sessionId = await ensureMcpSession(true);
      continue;
    }

    return { text, isError };
  }

  return { text: "", isError: true };
}

function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function extractCsvBlock(markdown: string): string {
  const match = markdown.match(/```csv\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : "";
}

function extractField(markdown: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\*\\*${escaped}:\\*\\*\\s*(.+)`, "i");
  const m = markdown.match(re);
  return m ? m[1].trim() : "";
}

export function parseStudyInfoMarkdown(
  studyId: string,
  markdown: string
): Omit<OsdrMcpStudyInfo, "factorGroups" | "retrievedUtc" | "sourceEndpoint" | "attribution"> {
  const normalizedId = normalizeStudyId(studyId) || studyId.toUpperCase();
  const cleanMd = String(markdown || "").trim();
  const csvText = extractCsvBlock(cleanMd);

  const notFound =
    !cleanMd ||
    /\b(?:no study found|study not found|not found in the knowledge graph|unknown study)\b/i.test(cleanMd);

  const projectTitle = extractField(cleanMd, "Project Title");
  const projectType = extractField(cleanMd, "Project Type");
  const organism = extractField(cleanMd, "Organism");
  const mission = extractField(cleanMd, "Mission(s)") || extractField(cleanMd, "Mission");
  const description = extractField(cleanMd, "Description");

  const assays: OsdrMcpAssayRecord[] = [];
  if (csvText) {
    const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length >= 2) {
      const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
      const idx = (name: string) => headers.indexOf(name);
      for (const rowLine of lines.slice(1)) {
        const cols = parseCsvRow(rowLine);
        const assayId = (cols[idx("assay_id")] || cols[0] || "").replace(/^`|`$/g, "").trim();
        if (!assayId) continue;
        assays.push({
          assayId,
          technology: cols[idx("technology")] || cols[1] || "",
          measurement: cols[idx("measurement")] || cols[2] || "",
          analysisMethod: cols[idx("analysis_method")] || cols[3] || "",
          factors1: cols[idx("factors_1")] || cols[4] || "",
          factors2: cols[idx("factors_2")] || cols[5] || "",
          material1: cols[idx("material_1")] || cols[6] || "",
          material2: cols[idx("material_2")] || cols[7] || "",
        });
      }
    }
  }

  // Fallback to markdown table if CSV fence was omitted
  if (assays.length === 0 && cleanMd.includes("| Assay ID |")) {
    const tableLines = cleanMd
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith("|") && !l.includes("---"));
    for (const row of tableLines) {
      const cells = row
        .split("|")
        .slice(1, -1)
        .map((c) => c.replace(/^`|`$/g, "").trim());
      if (cells.length >= 8 && cells[0].toUpperCase().startsWith("OSD-")) {
        assays.push({
          assayId: cells[0],
          technology: cells[1],
          measurement: cells[2],
          analysisMethod: cells[3],
          factors1: cells[4],
          factors2: cells[5],
          material1: cells[6],
          material2: cells[7],
        });
      }
    }
  }

  const found = !notFound && Boolean(projectTitle || organism || description || assays.length > 0);

  return {
    accession: normalizedId,
    found,
    projectTitle,
    projectType,
    organism,
    mission,
    description,
    assays,
    rawMarkdown: cleanMd,
    csvText,
  };
}

export function parseSelectAssaysMarkdown(markdown: string): Array<{ index: number; label: string }> {
  const groups: Array<{ index: number; label: string }> = [];
  const lines = String(markdown || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length >= 2 && /^\d+$/.test(cells[0])) {
      groups.push({
        index: parseInt(cells[0], 10),
        label: cells[1],
      });
    }
  }
  return groups;
}

export async function pingOsdrMcp(): Promise<OsdrMcpPingResult> {
  const start = Date.now();
  try {
    const initRes = await callMcpJsonRpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: {
        name: "osdr-chatbot",
        version: "1.2.0",
      },
    });
    serverName = initRes?.serverInfo?.name || "mcp-genelab";
    serverVersion = initRes?.serverInfo?.version || "unknown";
    protocolVersion = initRes?.protocolVersion || "2025-03-26";

    const listRes = await callMcpJsonRpc("tools/list", {});
    const tools = Array.isArray(listRes?.tools)
      ? listRes.tools.map((t: any) => String(t?.name || "")).filter(Boolean)
      : [];
    discoveredTools = tools;

    const latencyMs = Math.max(1, Date.now() - start);
    lastLatencyMs = latencyMs;
    return {
      success: true,
      latencyMs,
      serverName,
      serverVersion,
      toolCount: tools.length,
      tools,
    };
  } catch (err: any) {
    const latencyMs = Math.max(1, Date.now() - start);
    lastLatencyMs = latencyMs;
    return {
      success: false,
      latencyMs,
      serverName,
      serverVersion,
      toolCount: discoveredTools.length,
      tools: discoveredTools,
      error: err?.message || "Failed to connect to NASA OSDR KG MCP",
    };
  }
}

export async function fetchOsdrMcpStudyInfo(
  studyId: string,
  options: { forceRefresh?: boolean } = {}
): Promise<OsdrMcpStudyInfo> {
  const normId = normalizeStudyId(studyId);
  const retrievedUtc = new Date().toISOString();

  if (!normId) {
    return {
      accession: String(studyId || "").trim().toUpperCase(),
      found: false,
      projectTitle: "",
      projectType: "",
      organism: "",
      mission: "",
      description: "",
      assays: [],
      factorGroups: [],
      rawMarkdown: "",
      csvText: "",
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
      error: "Invalid OSDR accession format. Expected OSD-###.",
    };
  }

  if (!options.forceRefresh) {
    const cached = studyCache.get(normId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }

  try {
    const infoCall = await callMcpToolWithSession("get_study_info", { study_id: normId });
    const parsed = parseStudyInfoMarkdown(normId, infoCall.text);

    let factorGroups: Array<{ index: number; label: string }> = [];
    if (parsed.found) {
      try {
        const selectCall = await callMcpToolWithSession("select_assays", { study_id: normId });
        if (!selectCall.isError) {
          factorGroups = parseSelectAssaysMarkdown(selectCall.text);
        }
      } catch {
        // Non-critical if select_assays has no factor table
      }
    }

    const result: OsdrMcpStudyInfo = {
      ...parsed,
      factorGroups,
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
    };

    if (result.found) {
      studyCache.set(normId, { value: result, expiresAt: Date.now() + STUDY_CACHE_TTL_MS });
    }
    return result;
  } catch (err: any) {
    return {
      accession: normId,
      found: false,
      projectTitle: "",
      projectType: "",
      organism: "",
      mission: "",
      description: "",
      assays: [],
      factorGroups: [],
      rawMarkdown: "",
      csvText: "",
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
      error: err?.message || `Unable to reach NASA OSDR KG MCP for ${normId}`,
    };
  }
}

export async function fetchOsdrMcpTopDegs(
  assayId: string,
  options: { topN?: number; adjPThreshold?: number } = {}
): Promise<OsdrMcpDegResult> {
  const cleanAssayId = String(assayId || "").trim();
  const topN = Math.min(50, Math.max(1, Math.round(options.topN ?? 10)));
  const adjPThreshold =
    typeof options.adjPThreshold === "number" && Number.isFinite(options.adjPThreshold)
      ? options.adjPThreshold
      : 0.05;
  const retrievedUtc = new Date().toISOString();

  if (!/^OSD-\d+-[A-Za-z0-9_-]+$/i.test(cleanAssayId)) {
    return {
      assayId: cleanAssayId,
      found: false,
      topN,
      adjPThreshold,
      rawMarkdown: "",
      csvText: "",
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
      error: "Invalid assay_id format. Expected OSD-###-<hash> from get_study_info.",
    };
  }

  try {
    const degCall = await callMcpToolWithSession("find_differentially_expressed_genes", {
      assay_id: cleanAssayId,
      top_n: topN,
      adj_p_threshold: adjPThreshold,
    });
    const rawMarkdown = degCall.text;
    const csvText = extractCsvBlock(rawMarkdown);
    const found = !degCall.isError && rawMarkdown.length > 0;

    return {
      assayId: cleanAssayId,
      found,
      topN,
      adjPThreshold,
      rawMarkdown,
      csvText,
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
      ...(degCall.isError ? { error: rawMarkdown || "MCP tool returned an error" } : {}),
    };
  } catch (err: any) {
    return {
      assayId: cleanAssayId,
      found: false,
      topN,
      adjPThreshold,
      rawMarkdown: "",
      csvText: "",
      retrievedUtc,
      sourceEndpoint: DEFAULT_OSDR_MCP_ENDPOINT,
      attribution: OSDR_MCP_ATTRIBUTION,
      error: err?.message || `Unable to fetch DEGs for assay ${cleanAssayId}`,
    };
  }
}

export function getOsdrMcpDiagnostics(): OsdrMcpDiagnostics {
  return {
    enabled: true,
    endpoint: DEFAULT_OSDR_MCP_ENDPOINT,
    attribution: OSDR_MCP_ATTRIBUTION,
    connectionStatus,
    serverName,
    serverVersion,
    protocolVersion,
    toolCount: discoveredTools.length,
    tools: discoveredTools,
    totalCalls,
    failedCalls,
    cachedStudies: Array.from(studyCache.keys()),
    lastCheckedAt,
    lastSuccessfulCallAt,
    lastLatencyMs,
    lastError,
  };
}
