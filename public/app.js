const STATE_KEY = "autoaddon_state_v1";
const TOKEN_KEY = "autoaddon_cf_token_v1";
let appState = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return { addonName: "My Custom Streams", providers: [], manifestUrl: "" };
}

function saveState() {
  localStorage.setItem(STATE_KEY, JSON.stringify(appState));
  render();
}

const tokenInput = document.getElementById("cfApiToken");
tokenInput.value = localStorage.getItem(TOKEN_KEY) || "";
tokenInput.addEventListener("input", (e) => {
  localStorage.setItem(TOKEN_KEY, e.target.value.trim());
});

function renderDiagnostics(boxId, diagnostics, summaryHtml) {
  const box = document.getElementById(boxId);
  const rows = (diagnostics || [])
    .map((d) => {
      const badge =
        d.status === "pass"
          ? `<span style="color:#34d399;font-weight:700;">[PASS]</span>`
          : d.status === "warn"
          ? `<span style="color:#fbbf24;font-weight:700;">[WARN]</span>`
          : `<span style="color:#f87171;font-weight:700;">[FAIL]</span>`;
      return `<div style="margin-bottom:6px;">${badge} <strong>${d.step}:</strong> ${d.detail}</div>`;
    })
    .join("");
  box.innerHTML = `${rows}<div style="margin-top:8px;padding-top:8px;border-top:1px solid #243047;">${summaryHtml}</div>`;
  box.classList.remove("hidden");
}

fetch("/api/env-status")
  .then((r) => r.json())
  .then((d) => {
    const badge = document.getElementById("cfStatusBadge");
    if (d.configured) {
      badge.textContent = "CF Connected";
      document.getElementById("cfSetupBox").classList.add("hidden");
    } else if (tokenInput.value) {
      badge.textContent = "CF Ready";
    } else {
      badge.textContent = "Set CF Token";
      document.getElementById("cfSetupBox").open = true;
    }
  })
  .catch(() => {});

document.getElementById("btnDeploy").addEventListener("click", async () => {
  const addonName = document.getElementById("addonName").value.trim() || "My Custom Streams";
  const moviePageUrl = document.getElementById("moviePageUrl").value.trim();
  const episodePageUrl = document.getElementById("episodePageUrl").value.trim();
  const customApiUrl = document.getElementById("customApiUrl").value.trim();
  const cfAccountId = document.getElementById("cfAccountId").value.trim();
  const cfApiToken = document.getElementById("cfApiToken").value.trim();

  const btn = document.getElementById("btnDeploy");
  btn.disabled = true;
  btn.textContent = "Running Pre-Flight Checks...";
  renderDiagnostics("deployStatus", [], "Checking website reachability, URL pattern, and video extraction...");

  try {
    const res = await fetch("/api/auto-deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        addonName,
        moviePageUrl,
        episodePageUrl,
        customApiUrl,
        cfAccountId,
        cfApiToken,
        existingProviders: appState.providers
      })
    });

    const data = await res.json();
    if (!data.ok) {
      renderDiagnostics(
        "deployStatus",
        data.diagnostics,
        `<span style="color:#f87171;"><strong>Stopped:</strong> ${data.error}</span>`
      );
      return;
    }

    appState = {
      addonName: data.config.addonName,
      providers: data.config.providers,
      manifestUrl: data.manifestUrl
    };
    saveState();

    document.getElementById("moviePageUrl").value = "";
    document.getElementById("episodePageUrl").value = "";
    document.getElementById("customApiUrl").value = "";

    renderDiagnostics(
      "deployStatus",
      data.diagnostics,
      `<span style="color:#34d399;"><strong>Success:</strong> Live on Cloudflare Workers!</span>`
    );
  } catch (err) {
    renderDiagnostics("deployStatus", [], `<span style="color:#f87171;"><strong>Error:</strong> ${err.message}</span>`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Auto-Build & Host on Cloudflare";
  }
});

document.getElementById("repairType").addEventListener("change", (e) => {
  document.getElementById("repairEpisodeRow").classList.toggle("hidden", e.target.value !== "series");
});

document.getElementById("repairSiteSelect").addEventListener("change", (e) => {
  const site = appState.providers.find((p) => p.id === e.target.value);
  if (site) {
    document.getElementById("repairWorkerProxy").checked = Boolean(site.workerProxy);
  }
});

document.getElementById("btnRepair").addEventListener("click", async () => {
  const siteId = document.getElementById("repairSiteSelect").value;
  const testTitle = document.getElementById("repairTitle").value.trim();
  const mediaType = document.getElementById("repairType").value;
  const season = document.getElementById("repairSeason").value;
  const episode = document.getElementById("repairEpisode").value;
  const enableWorkerProxy = document.getElementById("repairWorkerProxy").checked;
  const cfAccountId = document.getElementById("cfAccountId").value.trim();
  const cfApiToken = document.getElementById("cfApiToken").value.trim();

  const btn = document.getElementById("btnRepair");
  btn.disabled = true;
  btn.textContent = "Testing & Auto-Repairing...";
  renderDiagnostics("repairStatus", [], "Testing URL patterns and checking Cloudflare edge IP...");

  try {
    const res = await fetch("/api/diagnose-fix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        addonName: appState.addonName,
        siteId,
        testTitle,
        mediaType,
        season,
        episode,
        enableWorkerProxy,
        cfAccountId,
        cfApiToken,
        existingProviders: appState.providers
      })
    });

    const data = await res.json();
    if (!data.ok) {
      renderDiagnostics(
        "repairStatus",
        data.diagnostics,
        `<span style="color:#f87171;"><strong>Could not auto-fix:</strong> ${data.error}</span>`
      );
      return;
    }

    appState = {
      addonName: data.config.addonName,
      providers: data.config.providers,
      manifestUrl: data.manifestUrl
    };
    saveState();

    renderDiagnostics(
      "repairStatus",
      data.diagnostics,
      `<span style="color:#34d399;"><strong>Updated!</strong> Your existing Stremio/Nuvio add-on link now uses the fixed rule.</span>`
    );
  } catch (err) {
    renderDiagnostics("repairStatus", [], `<span style="color:#f87171;"><strong>Error:</strong> ${err.message}</span>`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Diagnose & Auto-Fix Site";
  }
});

document.getElementById("btnCopyManifest").addEventListener("click", async () => {
  if (!appState.manifestUrl) return;
  await navigator.clipboard.writeText(appState.manifestUrl);
  const btn = document.getElementById("btnCopyManifest");
  btn.textContent = "Copied!";
  setTimeout(() => (btn.textContent = "Copy Add-on Link"), 1500);
});

document.getElementById("btnDownloadJson").addEventListener("click", () => {
  const blob = new Blob(
    [JSON.stringify({ addonName: appState.addonName, providers: appState.providers }, null, 2)],
    { type: "application/json" }
  );
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${(appState.addonName || "autoaddon").toLowerCase().replace(/\s+/g, "-")}.json`;
  a.click();
});

document.getElementById("fileUploadJson").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const imported = JSON.parse(await file.text());
    if (imported.addonName) appState.addonName = imported.addonName;
    if (Array.isArray(imported.providers)) appState.providers = imported.providers;
    saveState();
    document.getElementById("btnDeploy").click();
  } catch {
    alert("Invalid JSON file.");
  }
});

function render() {
  document.getElementById("addonName").value = appState.addonName || "My Custom Streams";
  document.getElementById("siteCount").textContent = appState.providers.length;

  const resultCard = document.getElementById("resultCard");
  if (appState.manifestUrl) {
    resultCard.classList.remove("hidden");
    document.getElementById("manifestUrlBox").textContent = appState.manifestUrl;
    document.getElementById("btnOpenStremio").href = appState.manifestUrl.replace(/^https?:\/\//, "stremio://");
  } else {
    resultCard.classList.add("hidden");
  }

  const repairCard = document.getElementById("repairCard");
  const repairSelect = document.getElementById("repairSiteSelect");
  if (appState.providers.length > 0) {
    repairCard.classList.remove("hidden");
    repairSelect.innerHTML = appState.providers
      .map((p) => `<option value="${p.id}">${p.name} (${p.mode})</option>`)
      .join("");
    document.getElementById("repairWorkerProxy").checked = Boolean(appState.providers[0].workerProxy);
  } else {
    repairCard.classList.add("hidden");
  }

  const listEl = document.getElementById("siteList");
  listEl.innerHTML = "";
  appState.providers.forEach((p, idx) => {
    const row = document.createElement("div");
    row.className = "provider-item";
    row.innerHTML = `
      <div>
        <strong>${p.name} ${p.workerProxy ? "• Proxy ON" : ""}</strong>
        <span>${p.mode} • ${p.movieUrl || p.tvUrl}</span>
      </div>
      <button class="btn small">Remove</button>
    `;
    row.querySelector("button").addEventListener("click", () => {
      appState.providers.splice(idx, 1);
      saveState();
      if (appState.providers.length > 0) document.getElementById("btnDeploy").click();
    });
    listEl.appendChild(row);
  });
}

render();
