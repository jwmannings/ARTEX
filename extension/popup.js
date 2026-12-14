const $ = (id) => document.getElementById(id);

function isLoopbackHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function validateServerUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: true, url: "", origin: "", loopback: true };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: "Invalid ARTEX URL." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback)) {
    return { ok: true, url: trimmed, origin: parsed.origin, loopback };
  }
  return {
    ok: false,
    error: "Remote ARTEX URL must use https:// (plain http:// is only allowed for localhost/127.0.0.1/[::1]).",
  };
}

async function refreshState() {
  const st = await chrome.runtime.sendMessage({ type: "getState" });
  const lines = [];
  lines.push(st.capturing
    ? `● Recording tab ${st.tabId}`
    : "○ Not recording");
  lines.push(`ingested: ${st.ingested} · queued: ${st.queued} · failed: ${st.failed}`);
  if (st.lastError) lines.push(st.lastError);
  $("status").textContent = lines.join("\n");
  $("error").textContent = st.capturing ? "" : (st.lastError || "");
}

$("save").addEventListener("click", async () => {
  const rawUrl = $("serverUrl").value.trim();
  const checked = validateServerUrl(rawUrl);
  if (!checked.ok) {
    $("error").textContent = checked.error;
    return;
  }
  if (checked.origin && !checked.loopback && chrome.permissions?.request) {
    const granted = await chrome.permissions.request({ origins: [`${checked.origin}/*`] });
    if (!granted) {
      $("error").textContent = `Host permission denied for ${checked.origin}.`;
      return;
    }
  }
  $("error").textContent = "";
  await chrome.storage.local.set({
    serverUrl: checked.url,
    token: $("token").value.trim(),
  });
  $("save").textContent = "Saved ✓";
  setTimeout(() => ($("save").textContent = "Save settings"), 1200);
});

$("start").addEventListener("click", async () => {
  const out = await chrome.runtime.sendMessage({ type: "start" });
  if (out && out.ok === false) $("error").textContent = out.error || "failed to start";
  refreshState();
});

$("stop").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "stop" });
  refreshState();
});

$("flush").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "flushNow" });
  refreshState();
});

(async () => {
  const { serverUrl = "", token = "" } = await chrome.storage.local.get(["serverUrl", "token"]);
  $("serverUrl").value = serverUrl;
  $("token").value = token;
  refreshState();
  setInterval(refreshState, 1500);
})();
