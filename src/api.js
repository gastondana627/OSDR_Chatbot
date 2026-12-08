// Format any error object, string, or structure cleanly into readable human text
export function formatErrorMessage(err) {
  if (!err) return "Unknown error occurred";
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (typeof err === "object") {
    // If it's a nested API error object
    const category = err.errorCategory || err.category;
    const catPrefix = category ? `[${String(category).toUpperCase()}] ` : "";
    const resolution = err.resolution ? `\n\nResolution: ${err.resolution}` : "";

    if (typeof err.message === "string" && err.message) {
      return `${catPrefix}${err.message}${resolution}`;
    }
    if (typeof err.error === "string" && err.error) {
      return `${catPrefix}${err.error}${resolution}`;
    }
    if (typeof err.error === "object" && err.error !== null) {
      return formatErrorMessage(err.error);
    }
    if (typeof err.technicalMessage === "string" && err.technicalMessage) {
      return `${catPrefix}${err.technicalMessage}${resolution}`;
    }
    try {
      return JSON.stringify(err, null, 2);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

// Thin client for the backend API with robust URL resolution and production diagnostics.
export function getApiBaseUrl() {
  if (typeof window !== "undefined" && window.location && window.location.origin) {
    return `${window.location.origin}/api/`;
  }
  return "/api/";
}

export function buildApiUrl(endpoint) {
  const clean = String(endpoint || "").replace(/^\/+/, "");
  return `${getApiBaseUrl()}${clean}`;
}

const API = getApiBaseUrl();

async function handleApiResponse(response, contextName, targetUrl) {
  if (!response.ok) {
    let detail = "";
    try {
      const json = await response.json();
      detail = formatErrorMessage(json);
    } catch {
      try {
        const text = await response.text();
        if (text && !text.includes("<!DOCTYPE html>")) {
          detail = text.slice(0, 300);
        }
      } catch {}
    }

    let category = "API Error";
    if (response.status === 404) {
      category = "404 Route Not Found";
      detail = detail || `Endpoint '${targetUrl}' was not found. Verify Vercel /api routing and serverless function deployment.`;
    } else if (response.status === 401 || response.status === 403) {
      category = "Auth/Config Error";
      detail = detail || "GEMINI_API_KEY is missing or unauthorized in the server environment.";
    } else if (response.status === 429) {
      category = "Quota/Rate Limit Error";
      detail = detail || "Gemini API rate limit or quota exceeded.";
    } else if (response.status >= 500) {
      category = "Backend Server Error";
      detail = detail || "Internal server error occurred while processing the request.";
    }

    const err = new Error(`[${category} ${response.status}] ${contextName}: ${detail}`);
    err.status = response.status;
    err.url = targetUrl;
    throw err;
  }
  return response.json();
}

export async function fetchHealth() {
  const url = buildApiUrl("health");
  const r = await fetch(url);
  return handleApiResponse(r, "Health Check", url);
}

export async function fetchSystemDiagnostics(forceRefresh = false) {
  const url = buildApiUrl(`diagnostics${forceRefresh ? "?refresh=true" : ""}`);
  const r = await fetch(url);
  return handleApiResponse(r, "System Diagnostics", url);
}

export async function fetchModels() {
  const url = buildApiUrl("models");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch Models", url);
}

export async function fetchStudies() {
  const url = buildApiUrl("studies");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch Studies", url);
}

export async function fetchOsdrDiagnostics() {
  const url = buildApiUrl("osdr/diagnostics");
  const r = await fetch(url);
  return handleApiResponse(r, "OSDR Diagnostics", url);
}

export async function testOsdrConnection() {
  const url = buildApiUrl("osdr/test-connection");
  const r = await fetch(url, { method: "POST" });
  return handleApiResponse(r, "Test OSDR Connection", url);
}

export async function fetchOsdrMcpStatus() {
  const url = buildApiUrl("osdr/mcp/status");
  const r = await fetch(url);
  return handleApiResponse(r, "OSDR MCP Status", url);
}

export async function testOsdrMcpConnection() {
  const url = buildApiUrl("osdr/mcp/test-connection");
  const r = await fetch(url, { method: "POST" });
  return handleApiResponse(r, "Test OSDR KG MCP Connection", url);
}

export async function fetchOsdrMcpStudy(studyId, forceRefresh = false) {
  const cleanId = encodeURIComponent(String(studyId || "").trim().toUpperCase());
  const url = buildApiUrl(`osdr/mcp/study/${cleanId}${forceRefresh ? "?refresh=true" : ""}`);
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch OSDR KG MCP Study", url);
}

export async function fetchOsdrMcpDegs(assayId, topN = 10) {
  const cleanAssayId = encodeURIComponent(String(assayId || "").trim());
  const url = buildApiUrl(`osdr/mcp/degs/${cleanAssayId}?top_n=${encodeURIComponent(String(topN))}`);
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch OSDR KG MCP DEGs", url);
}

export async function searchLiveOsdrStudies(query) {
  const url = buildApiUrl(`osdr/search-live?q=${encodeURIComponent(query)}`);
  const r = await fetch(url);
  return handleApiResponse(r, "Search Live OSDR", url);
}

export async function searchLocalStudies(query, limit = 15) {
  const url = buildApiUrl(`search?q=${encodeURIComponent(query)}&k=${limit}`);
  const r = await fetch(url);
  return handleApiResponse(r, "Search Local Studies", url);
}

export async function searchOsdrCatalog(query, { isLive = false, limit = 15 } = {}) {
  try {
    if (isLive) {
      const res = await searchLiveOsdrStudies(query);
      return res.results || [];
    }
    const res = await searchLocalStudies(query, limit);
    return res.results || [];
  } catch (err) {
    console.warn("Catalog search fallback:", err);
    // Fallback to cached studies
    const fallback = await fetchStudies().catch(() => ({ studies: [] }));
    const term = (query || "").toLowerCase();
    return (fallback.studies || [])
      .filter((s) => !term || s.study_id.toLowerCase().includes(term) || (s.title && s.title.toLowerCase().includes(term)))
      .map((s) => ({
        study_id: s.study_id,
        title: s.title,
        score: 1.0,
      }));
  }
}

export async function fetchAwgSuggestions() {
  const url = buildApiUrl("awg/suggestions");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch AWG Suggestions", url);
}

export async function fetchAwgRandomPair() {
  const url = buildApiUrl("awg/random-pair");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch Random AWG Pair", url);
}

export async function fetchAwgCompatibility(studyA, studyB) {
  const url = buildApiUrl(`awg/compatibility?studyA=${encodeURIComponent(studyA)}&studyB=${encodeURIComponent(studyB)}`);
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch AWG Compatibility", url);
}

export async function generateAwgMediaSet({ studies, query, summary }) {
  const url = buildApiUrl("awg/media-set");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ studies, query, summary }),
  });
  return handleApiResponse(resp, "Generate AWG Media Set", url);
}

export async function generateAwgImage({ studies, query, summary }) {
  const url = buildApiUrl("awg/image");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ studies, query, summary }),
  });
  return handleApiResponse(resp, "Generate AWG Image", url);
}

export async function generateAwgVideo({ studies, query, summary }) {
  const url = buildApiUrl("awg/video");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ studies, query, summary }),
  });
  return handleApiResponse(resp, "Generate AWG Video", url);
}

export async function generateTranslationalClip({ studies, query, summary, direction, seed }) {
  const url = buildApiUrl("awg/translational-clip");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ studies, query, summary, direction, seed }),
  });
  return handleApiResponse(resp, "Generate Translational Clip", url);
}

export const generateRelatableClip = generateTranslationalClip;

export async function fetchAwgMemeConcept({ studies, query, summary, memeAngle, seed, freshVariation }) {
  const url = buildApiUrl("awg/meme");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ studies, query, summary, memeAngle, seed, freshVariation }),
  });
  return handleApiResponse(resp, "Generate AWG Meme Concept", url);
}

export const fetchAwgMemeClip = fetchAwgMemeConcept;

export async function fetchMediaAuditLog(limit = 20) {
  const url = buildApiUrl(`awg/media/audit?limit=${limit}`);
  const resp = await fetch(url);
  return handleApiResponse(resp, "Fetch Media Audit Log", url);
}

export async function fetchAwgRadar({ tab, window, subgroup, lead, search, refresh = false } = {}) {
  const params = new URLSearchParams();
  if (tab) params.set("tab", tab);
  if (window) params.set("window", window);
  if (subgroup) params.set("subgroup", subgroup);
  if (lead) params.set("lead", lead);
  if (search) params.set("search", search);
  if (refresh) params.set("refresh", "true");
  const qs = params.toString();
  const url = buildApiUrl(`awg/radar${qs ? `?${qs}` : ""}`);
  const resp = await fetch(url);
  return handleApiResponse(resp, "Fetch AWG Release Radar", url);
}

export async function refreshAwgRadar(force = true) {
  const url = buildApiUrl("awg/radar/refresh");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ force }),
  });
  return handleApiResponse(resp, "Refresh AWG Release Radar", url);
}

export async function fetchRadarWebhookStatus() {
  const url = buildApiUrl("awg/radar/webhook/status");
  const resp = await fetch(url);
  return handleApiResponse(resp, "Fetch Radar Webhook Status", url);
}

export async function triggerRadarMonitorCheck(force = true) {
  const url = buildApiUrl("awg/radar/webhook/check");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ force, notify: true, triggerSource: "ui_8h_check" }),
  });
  return handleApiResponse(resp, "Run 8h Radar Monitor Check", url);
}

export async function sendRadarWebhookTest(idToken = "") {
  const url = buildApiUrl("awg/radar/webhook/test");
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    credentials: "include",
    body: JSON.stringify({}),
  });
  return handleApiResponse(resp, "Send Radar Webhook Test Ping", url);
}

export async function fetchAwgIntegrations() {
  const url = buildApiUrl("awg/integrations");
  const resp = await fetch(url);
  return handleApiResponse(resp, "Fetch AWG Community Integrations", url);
}

export async function exportEvidenceBundle(entries, format = "markdown") {
  const url = buildApiUrl("evidence-bundle");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entries, format }),
  });
  if (!response.ok) {
    return handleApiResponse(response, "Export Evidence Bundle", url);
  }
  return response.blob();
}

// Stream a chat answer. Calls onSources(studies, model, isAwg, awgDetails, provider) once,
// then onToken(t) per token, then onDone().
export async function streamChat({ message, history, model }, { onSources, onProvider, onToken, onError, onDone }) {
  const targetUrl = buildApiUrl("chat");
  const STREAM_INACTIVITY_TIMEOUT_MS = 28000;
  const controller = new AbortController();
  let timeoutId = null;
  let timedOut = false;
  let doneCalled = false;

  const finishOnce = () => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!doneCalled) {
      doneCalled = true;
      onDone?.();
    }
  };

  const resetInactivityTimer = () => {
    if (timeoutId) clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, STREAM_INACTIVITY_TIMEOUT_MS);
  };

  try {
    resetInactivityTimer();
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream, application/json",
      },
      body: JSON.stringify({ message, history, model }),
      signal: controller.signal,
    });

    const contentType = resp.headers.get("content-type") || "";

    // Handle JSON responses (e.g., degraded responses or preflight validation errors)
    if (contentType.includes("application/json")) {
      let jsonPayload = null;
      try {
        jsonPayload = await resp.json();
      } catch {}

      if (!resp.ok || !jsonPayload || jsonPayload.status === "degraded" || jsonPayload.error) {
        onError?.(formatErrorMessage(jsonPayload || `Request failed with status ${resp.status}`));
      } else if (jsonPayload.text || jsonPayload.message) {
        onSources?.(jsonPayload.studies || [], jsonPayload.model || model, jsonPayload.isAwg || false, jsonPayload.awgDetails || null, jsonPayload.provider || "");
        onProvider?.({ provider: jsonPayload.provider || "", model: jsonPayload.model || model });
        onToken?.(jsonPayload.text || jsonPayload.message);
      }
      finishOnce();
      return;
    }

    if (!resp.ok || !resp.body) {
      let detail = "";
      let jsonPayload = null;
      try {
        jsonPayload = await resp.json();
        detail = formatErrorMessage(jsonPayload);
      } catch {
        try {
          const text = await resp.text();
          if (text && !text.includes("<!DOCTYPE html>")) {
            detail = text.slice(0, 300);
          }
        } catch {}
      }

      if (detail) {
        onError?.(detail);
      } else if (resp.status === 404) {
        onError?.(`[HTTP 404] Backend route not found at ${targetUrl}. Check Vercel serverless /api configuration (vercel.json).`);
      } else if (resp.status === 401 || resp.status === 403) {
        onError?.(`[HTTP ${resp.status}] Authentication / Configuration Error: GEMINI_API_KEY is not configured or unauthorized on server.`);
      } else if (resp.status === 429) {
        onError?.(`[HTTP 429] Rate Limit / Quota Exceeded: Google Gemini model quota exhausted.`);
      } else if (resp.status >= 500) {
        onError?.(`[HTTP ${resp.status}] Server Error: Internal backend exception.`);
      } else {
        onError?.(`[HTTP ${resp.status}] Request failed with status code ${resp.status}.`);
      }
      finishOnce();
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      resetInactivityTimer();
      const { value, done } = await reader.read();
      if (done) break;
      resetInactivityTimer();
      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line.
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";
      for (const evt of events) {
        let event = "message";
        let data = "";
        for (const line of evt.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data) continue;
        try {
          const parsed = JSON.parse(data);
          if (event === "sources") {
            onSources?.(parsed.studies, parsed.model, parsed.isAwg, parsed.awgDetails, parsed.provider);
          } else if (event === "provider") {
            onProvider?.(parsed);
          } else if (event === "token") {
            onToken?.(parsed);
          } else if (event === "error") {
            onError?.(formatErrorMessage(parsed));
          } else if (event === "done") {
            finishOnce();
          }
        } catch {
          // ignore malformed SSE line
        }
      }
    }
    finishOnce();
  } catch (err) {
    if (timedOut || err?.name === "AbortError") {
      onError?.("The response stream timed out waiting for the upstream model provider. Switch to a fast Groq model or retry your request.");
    } else {
      onError?.(`[Network / Client Error] ${formatErrorMessage(err)}`);
    }
    finishOnce();
  }
}



export async function fetchTtsStatus() {
  const url = buildApiUrl("tts/status");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch TTS Status", url);
}

export async function fetchTtsAudio({ text, provider, messageId, chatModel, voice }) {
  const url = buildApiUrl("tts");
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, provider, messageId, chatModel, voice }),
  });
  return handleApiResponse(r, "Generate TTS Speech", url);
}


export async function fetchCapabilities() {
  const url = buildApiUrl("capabilities");
  const r = await fetch(url);
  return handleApiResponse(r, "Fetch Model Capabilities", url);
}

export async function fetchComputerUse({ task, startUrl, mode = "analyze" }) {
  const url = buildApiUrl("computer-use");
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task, startUrl, mode }),
  });
  return handleApiResponse(r, "Execute Computer Use Task", url);
}

export async function fetchAuthConfig() {
  const url = buildApiUrl("auth/config");
  const r = await fetch(url, { credentials: "include" });
  return handleApiResponse(r, "Fetch Firebase Auth Config", url);
}

export async function fetchAuthSession(idToken = "") {
  const url = buildApiUrl("auth/session");
  const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
  const r = await fetch(url, { headers, credentials: "include" });
  return handleApiResponse(r, "Verify Auth Session", url);
}

export async function fetchAdminSession(idToken = "") {
  const url = buildApiUrl("admin/session");
  const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
  const r = await fetch(url, { headers, credentials: "include" });
  return handleApiResponse(r, "Fetch Admin Session", url);
}

export async function verifyAdminFirebaseSession({ idToken, passcode = "" }) {
  const url = buildApiUrl("admin/verify");
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    credentials: "include",
    body: JSON.stringify({ passcode }),
  });
  return handleApiResponse(r, "Verify Firebase Admin Session", url);
}

export async function loginAdminWithCredentials({ email, password }) {
  const url = buildApiUrl("admin/login");
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ email, password }),
  });
  return handleApiResponse(r, "Admin Credential Login", url);
}

export async function logoutAdminSession() {
  const url = buildApiUrl("admin/logout");
  const r = await fetch(url, {
    method: "POST",
    credentials: "include",
  });
  return handleApiResponse(r, "Logout Admin Session", url);
}

export async function fetchAdminOverview(idToken = "") {
  const url = buildApiUrl("admin/overview");
  const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
  const r = await fetch(url, { headers, credentials: "include" });
  return handleApiResponse(r, "Fetch Admin Overview", url);
}

export async function updateFirebaseAdminClaim({ idToken = "", target, grantAdmin = true }) {
  const url = buildApiUrl("admin/claims");
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    credentials: "include",
    body: JSON.stringify({ target, grantAdmin }),
  });
  return handleApiResponse(r, "Update Admin Claim", url);
}
