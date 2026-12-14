// ARTEX Traffic Capture — background service worker.
//
// Captures the network activity of one tab through the chrome.debugger API
// (Network domain, including *ExtraInfo for Cookie / Set-Cookie headers) and
// pushes text request/response pairs to the ARTEX ingest endpoint in batches.
// Session state is persisted to and rehydrated from chrome.storage.session so
// MV3 service-worker idle restarts do not silently drop capture state.

const FLUSH_AT = 10; // entries per batch
const MAX_QUEUE = 200; // cap unsent queue in memory / session storage
// JavaScript string length, in UTF-16 code units, not bytes. The server
// ingest cap is 256 KiB of bytes and remains the backstop.
const MAX_BODY = 256 * 1024;
const MAX_TRACKED = 500; // unfinished requests kept in memory
const SKIP_MIME = ["image/", "font/", "audio/", "video/", "application/octet-stream"];
const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;

let session = {
  capturing: false,
  tabId: null,
  queue: [], // pending ExternalExchange objects
  requests: new Map(), // debugger requestId -> partial request/response info
  ingested: 0,
  failed: 0,
  lastError: "",
};

let readyPromise = null;
let flushInFlight = null;
let eventChain = Promise.resolve();

function isLoopbackHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function validateServerUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    return { ok: false, error: "Set the ARTEX URL and token first." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: "Invalid ARTEX URL." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:") {
    return { ok: true, url: trimmed, origin: parsed.origin, loopback };
  }
  if (parsed.protocol === "http:" && loopback) {
    return { ok: true, url: trimmed, origin: parsed.origin, loopback: true };
  }
  return {
    ok: false,
    error: "Remote ARTEX URL must use https:// (plain http:// is only allowed for localhost/127.0.0.1/[::1]).",
  };
}

async function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const saved = await chrome.storage.session.get([
        "capturing",
        "tabId",
        "ingested",
        "failed",
        "lastError",
        "queue",
      ]);
      session.ingested = Number(saved.ingested) || 0;
      session.failed = Number(saved.failed) || 0;
      session.lastError = typeof saved.lastError === "string" ? saved.lastError : "";
      session.queue = Array.isArray(saved.queue) ? saved.queue.slice(0, MAX_QUEUE) : [];

      if (saved.capturing && saved.tabId != null) {
        let stillAttached = false;
        try {
          const targets = await chrome.debugger.getTargets();
          stillAttached = targets.some((t) => t.tabId === saved.tabId && t.attached);
        } catch (_) {
          stillAttached = false;
        }
        if (stillAttached) {
          session.capturing = true;
          session.tabId = saved.tabId;
          chrome.action.setBadgeText({ text: "REC" });
          chrome.action.setBadgeBackgroundColor({ color: "#c2410c" });
        } else {
          session.capturing = false;
          session.tabId = null;
          chrome.action.setBadgeText({ text: "" });
          await saveState();
        }
      }
    })();
  }
  return readyPromise;
}

async function saveState() {
  const state = {
    capturing: session.capturing,
    tabId: session.tabId,
    ingested: session.ingested,
    failed: session.failed,
    lastError: session.lastError,
    queued: session.queue.length,
    queue: session.queue.slice(0, MAX_QUEUE),
  };
  try {
    await chrome.storage.session.set(state);
  } catch (_) {
    // If queued bodies exceed chrome.storage.session quota, still persist metadata.
    await chrome.storage.session.set({
      capturing: state.capturing,
      tabId: state.tabId,
      ingested: state.ingested,
      failed: state.failed,
      lastError: state.lastError,
      queued: state.queued,
    });
  }
}

async function getConfig() {
  const { serverUrl = "", token = "" } = await chrome.storage.local.get(["serverUrl", "token"]);
  return { serverUrl: serverUrl.trim().replace(/\/+$/, ""), token: token.trim() };
}

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}

async function hasHostPermission(origin, loopback) {
  if (loopback) return true;
  if (!chrome.permissions || !chrome.permissions.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [`${origin}/*`] });
  } catch (_) {
    return false;
  }
}

async function start() {
  await ensureReady();
  if (session.capturing) return { ok: true };
  const { serverUrl, token } = await getConfig();
  if (!serverUrl || !token) {
    return { ok: false, error: "Set the ARTEX URL and token first." };
  }
  const checked = validateServerUrl(serverUrl);
  if (!checked.ok) return { ok: false, error: checked.error };
  if (!(await hasHostPermission(checked.origin, checked.loopback))) {
    return { ok: false, error: `Click "Save settings" to grant host permission for ${checked.origin}.` };
  }
  const tabId = await getActiveTabId();
  if (tabId == null) return { ok: false, error: "No active tab." };
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    return { ok: false, error: `attach failed: ${e.message}` };
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.enable", {});
  } catch (e) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch (_) {
      // ignore detach cleanup error
    }
    return { ok: false, error: `Network.enable failed: ${e.message}` };
  }
  session = {
    ...session,
    capturing: true,
    tabId,
    queue: [],
    requests: new Map(),
    ingested: 0,
    failed: 0,
    lastError: "",
  };
  chrome.action.setBadgeText({ text: "REC" });
  chrome.action.setBadgeBackgroundColor({ color: "#c2410c" });
  await saveState();
  return { ok: true };
}

async function stop() {
  await ensureReady();
  if (session.capturing && session.tabId != null) {
    await flushAll();
    try {
      await chrome.debugger.sendCommand({ tabId: session.tabId }, "Network.disable", {});
      await chrome.debugger.detach({ tabId: session.tabId });
    } catch (_) {
      // tab may already be gone; nothing to do
    }
  }
  session.capturing = false;
  session.tabId = null;
  session.requests.clear();
  chrome.action.setBadgeText({ text: "" });
  await saveState();
  return { ok: true };
}

function skipBody(mimeType) {
  const mt = (mimeType || "").toLowerCase();
  return SKIP_MIME.some((p) => mt.startsWith(p));
}

function truncate(s) {
  if (s.length <= MAX_BODY) return s;
  return s.slice(0, MAX_BODY) + "\n... [truncated by extension]";
}

function sanitizeHeaderValue(name, rawVal) {
  const cleaned = String(rawVal == null ? "" : rawVal).replace(/\0/g, "");
  if (!/[\r\n]/.test(cleaned)) return cleaned;
  const parts = cleaned
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  // Server ingest rejects CR/LF inside header values; join multi-line CDP
  // headers (e.g. multiple Set-Cookie headers from *ExtraInfo) safely.
  return parts.join(name === "cookie" ? "; " : ", ");
}

function normalizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  const entries = Array.isArray(rawHeaders)
    ? rawHeaders.map((h) => (h && h.name != null ? [h.name, h.value] : null)).filter(Boolean)
    : Object.entries(rawHeaders);
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey).trim().toLowerCase();
    // Skip HTTP/2 pseudo-headers (:method, :path, :status, ...) and invalid names.
    if (!key || !VALID_HEADER_NAME.test(key)) continue;
    const val = sanitizeHeaderValue(key, rawVal);
    if (Object.prototype.hasOwnProperty.call(out, key) && out[key] && val) {
      out[key] = `${out[key]}${key === "cookie" ? "; " : ", "}${val}`;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function mergeHeaders(baseHeaders, extraHeaders) {
  return {
    ...normalizeHeaders(baseHeaders),
    ...normalizeHeaders(extraHeaders),
  };
}

function getOrCreateTracked(requestId) {
  let info = session.requests.get(requestId);
  if (info) return info;
  if (session.requests.size >= MAX_TRACKED) {
    const oldest = session.requests.keys().next().value;
    session.requests.delete(oldest);
  }
  info = {
    requestId,
    method: "",
    url: "",
    headers: {},
    extraRequestHeaders: null,
    postData: "",
    response: null,
    extraResponseHeaders: null,
    extraStatusCode: 0,
  };
  session.requests.set(requestId, info);
  return info;
}

async function queueExchange(info, response, fetchBody = true) {
  const reqHeaders = mergeHeaders(info.headers, info.extraRequestHeaders);
  const respHeaders = mergeHeaders(response?.headers, info.extraResponseHeaders);
  const mime = respHeaders["content-type"] || "";

  const reqBody = info.postData || "";
  let respBody = "";
  if (fetchBody && !skipBody(mime) && session.tabId != null) {
    try {
      const body = await chrome.debugger.sendCommand(
        { tabId: session.tabId },
        "Network.getResponseBody",
        { requestId: info.requestId }
      );
      if (body && !body.base64Encoded) {
        respBody = truncate(body.body || "");
      }
    } catch (_) {
      // body already discarded by the browser; capture the pair without bodies
    }
  }

  session.queue.push({
    method: info.method,
    url: info.url,
    status: (response && response.status) || info.extraStatusCode || 0,
    requestHeaders: reqHeaders,
    requestBody: reqBody,
    responseHeaders: respHeaders,
    responseBody: respBody,
  });
  if (session.queue.length > MAX_QUEUE) {
    session.queue = session.queue.slice(session.queue.length - MAX_QUEUE);
  }
  if (session.queue.length >= FLUSH_AT) {
    await flush();
  } else {
    await saveState();
  }
}

async function flushOnce() {
  if (session.queue.length === 0) return true;
  const { serverUrl, token } = await getConfig();
  if (!serverUrl || !token) {
    session.lastError = "missing server URL or token";
    await saveState();
    return false;
  }
  const checked = validateServerUrl(serverUrl);
  if (!checked.ok) {
    session.lastError = checked.error;
    await saveState();
    return false;
  }
  const batch = session.queue.splice(0, FLUSH_AT);
  let ok = false;
  try {
    const res = await fetch(`${checked.url}/api/traffic/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ exchanges: batch }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const out = await res.json();
    session.ingested += out.ingested || 0;
    session.failed += out.failed || 0;
    session.lastError = out.failed ? `${out.failed} entries rejected by the server` : "";
    ok = true;
  } catch (e) {
    // put the batch back (oldest first) but cap the queue so a dead server
    // cannot grow memory unbounded
    session.queue = batch.concat(session.queue).slice(0, MAX_QUEUE);
    session.lastError = e.message;
    ok = false;
  }
  await saveState();
  return ok;
}

function flush() {
  if (flushInFlight) return flushInFlight;
  flushInFlight = (async () => {
    try {
      return await flushOnce();
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

async function flushAll() {
  while (session.queue.length > 0) {
    const ok = await flush();
    if (!ok) break;
  }
}

async function handleDebuggerEvent(source, method, params) {
  await ensureReady();
  if (!session.capturing || !source.tabId || source.tabId !== session.tabId) return;

  if (method === "Network.requestWillBeSent") {
    const prev = session.requests.get(params.requestId);
    if (params.redirectResponse && prev && prev.url) {
      // Queue the redirect leg before overwriting the entry with the next hop.
      const prevCopy = { ...prev };
      queueExchange(prevCopy, params.redirectResponse, false).catch((e) => {
        session.lastError = e.message;
        saveState();
      });
      session.requests.delete(params.requestId);
    }
    const info = getOrCreateTracked(params.requestId);
    info.method = params.request.method;
    info.url = params.request.url;
    info.headers = params.request.headers || {};
    info.postData = truncate(params.request.postData || "");
  } else if (method === "Network.requestWillBeSentExtraInfo") {
    const info = getOrCreateTracked(params.requestId);
    info.extraRequestHeaders = params.headers || {};
  } else if (method === "Network.responseReceived") {
    const info = session.requests.get(params.requestId);
    if (info) info.response = params.response;
  } else if (method === "Network.responseReceivedExtraInfo") {
    const info = getOrCreateTracked(params.requestId);
    info.extraResponseHeaders = params.headers || {};
    if (params.statusCode) info.extraStatusCode = params.statusCode;
  } else if (method === "Network.loadingFailed") {
    session.requests.delete(params.requestId);
  } else if (method === "Network.loadingFinished") {
    const info = session.requests.get(params.requestId);
    session.requests.delete(params.requestId);
    if (!info || !info.url || !info.response) return;
    await queueExchange(info, info.response, true);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  eventChain = eventChain
    .then(() => handleDebuggerEvent(source, method, params))
    .catch((e) => {
      session.lastError = e.message;
      saveState();
    });
});

chrome.debugger.onDetach.addListener((source) => {
  eventChain = eventChain
    .then(async () => {
      await ensureReady();
      if (session.capturing && source.tabId === session.tabId) {
        // DevTools opened, or the tab navigated somewhere undebaggable: stop
        // cleanly instead of silently dropping events.
        session.capturing = false;
        session.tabId = null;
        session.requests.clear();
        session.lastError = "debugger detached (DevTools opened?)";
        chrome.action.setBadgeText({ text: "" });
        await saveState();
      }
    })
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      await ensureReady();
      switch (msg?.type) {
        case "getState": {
          sendResponse({
            capturing: session.capturing,
            tabId: session.tabId,
            ingested: session.ingested,
            failed: session.failed,
            queued: session.queue.length,
            lastError: session.lastError,
            configured: !!(await getConfig()).serverUrl,
          });
          return;
        }
        case "start":
          sendResponse(await start());
          return;
        case "stop":
          sendResponse(await stop());
          return;
        case "flushNow":
          await flushAll();
          sendResponse(await stateSnapshot());
          return;
        default:
          sendResponse({ ok: false, error: "unknown message" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true; // async sendResponse
});

async function stateSnapshot() {
  return {
    capturing: session.capturing,
    tabId: session.tabId,
    ingested: session.ingested,
    failed: session.failed,
    queued: session.queue.length,
    lastError: session.lastError,
  };
}
