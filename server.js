import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const WORKER_TEMPLATE = fs.readFileSync(path.join(__dirname, "worker-template.js"), "utf8");
const PORT = process.env.PORT || 3000;

const DEFAULT_CF_ACCOUNT_ID = "338ae6c4da920f755c1846a2faa0805b";

const DEFAULT_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (url.pathname === "/api/env-status" && req.method === "GET") {
      return sendJson(res, {
        configured: Boolean(
          (process.env.CF_ACCOUNT_ID || DEFAULT_CF_ACCOUNT_ID) && process.env.CF_API_TOKEN
        )
      });
    }

    if (url.pathname === "/api/auto-deploy" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await handleAutoDeploy(body);
      return sendJson(res, result);
    }

    if (url.pathname === "/api/diagnose-fix" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await handleDiagnoseAndFix(body);
      return sendJson(res, result);
    }

    let filePath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, "");
    const fullPath = path.join(PUBLIC_DIR, safePath);

    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      const ext = path.extname(fullPath);
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      return fs.createReadStream(fullPath).pipe(res);
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  } catch (err) {
    sendJson(res, { ok: false, error: err.message || "Unexpected server error" }, 500);
  }
});

function sendJson(res, data, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON request"));
      }
    });
    req.on("error", reject);
  });
}

async function handleAutoDeploy(body) {
  const accountId = (
    body.cfAccountId ||
    process.env.CF_ACCOUNT_ID ||
    DEFAULT_CF_ACCOUNT_ID
  ).trim();
  const apiToken = (body.cfApiToken || process.env.CF_API_TOKEN || "").trim();

  if (!accountId || !apiToken) {
    return {
      ok: false,
      error:
        "Missing Cloudflare API Token. Add CF_API_TOKEN in Render Environment Variables or expand Cloudflare API Setup above.",
      diagnostics: []
    };
  }

  const addonName = (body.addonName || "My Auto Add-on").trim();
  const providers = Array.isArray(body.existingProviders) ? [...body.existingProviders] : [];
  let detectedProvider = null;
  let diagnostics = [];

  if (body.moviePageUrl || body.episodePageUrl) {
    const analysis = await analyzeAndValidateSite({
      moviePageUrl: (body.moviePageUrl || "").trim(),
      episodePageUrl: (body.episodePageUrl || "").trim(),
      customApiUrl: (body.customApiUrl || "").trim()
    });

    diagnostics = analysis.diagnostics;

    if (!analysis.passed) {
      return {
        ok: false,
        error: analysis.failureReason,
        diagnostics
      };
    }

    detectedProvider = analysis.provider;
    const idx = providers.findIndex((p) => p.id === detectedProvider.id);
    if (idx >= 0) providers[idx] = detectedProvider;
    else providers.push(detectedProvider);
  }

  if (providers.length === 0) {
    return {
      ok: false,
      error: "Paste at least one Movie or Episode URL (or upload a JSON config) first.",
      diagnostics
    };
  }

  const fullConfig = {
    addonName,
    updatedAt: new Date().toISOString(),
    providers
  };

  const deployment = await deployWorkerToCloudflare({
    accountId,
    apiToken,
    addonName,
    config: fullConfig
  });

  return {
    ok: true,
    manifestUrl: deployment.manifestUrl,
    configUrl: deployment.configUrl,
    detectedProvider,
    diagnostics,
    config: fullConfig
  };
}

async function handleDiagnoseAndFix(body) {
  const accountId = (
    body.cfAccountId ||
    process.env.CF_ACCOUNT_ID ||
    DEFAULT_CF_ACCOUNT_ID
  ).trim();
  const apiToken = (body.cfApiToken || process.env.CF_API_TOKEN || "").trim();
  const addonName = (body.addonName || "My Auto Add-on").trim();
  const providers = Array.isArray(body.existingProviders) ? [...body.existingProviders] : [];
  const siteId = body.siteId;
  const rawQuery = (body.testTitle || "").trim();
  const mediaType = body.mediaType === "series" ? "series" : "movie";
  const season = String(body.season || "1").trim();
  const episode = String(body.episode || "1").trim();
  const enableWorkerProxy = Boolean(body.enableWorkerProxy);

  if (!apiToken) {
    return { ok: false, error: "Missing Cloudflare API Token.", diagnostics: [] };
  }

  const idx = providers.findIndex((p) => p.id === siteId);
  if (idx < 0) {
    return { ok: false, error: "Select a hosted site first.", diagnostics: [] };
  }

  const provider = { ...providers[idx] };
  const diagnostics = [];

  const resolvedId = await resolveInputToStremioId(rawQuery, mediaType, season, episode);
  if (!resolvedId) {
    return {
      ok: false,
      error: `Could not find "${rawQuery}" on Cinemeta. Try typing the exact title or IMDb ID (e.g. tt0816692).`,
      diagnostics
    };
  }

  const tokens = await getMetaTokens(mediaType, resolvedId);
  diagnostics.push({
    step: "1. Title Lookup",
    status: "pass",
    detail: `Resolved "${rawQuery}" → ${tokens.title || resolvedId} (${tokens.imdb})`
  });

  let currentStreams = await dryRunProvider(provider, mediaType, tokens);
  const currentTemplate = mediaType === "series" ? provider.tvUrl : provider.movieUrl;
  const currentBuiltUrl = applyTokens(currentTemplate, tokens);

  if (currentStreams.length > 0) {
    diagnostics.push({
      step: "2. Render Extraction Check",
      status: "pass",
      detail: `Current rule worked on Render (${currentStreams.length} stream(s) from ${currentBuiltUrl}).`
    });
  } else {
    diagnostics.push({
      step: "2. Render Extraction Check",
      status: "warn",
      detail: `Current template (${currentBuiltUrl || "empty"}) returned 0 streams. Testing alternate URL patterns...`
    });

    const baseOrigin = getSafeOrigin(currentTemplate || provider.movieUrl || provider.tvUrl);
    if (baseOrigin) {
      const candidates = buildCandidateTemplates(baseOrigin, mediaType);
      let repaired = false;

      for (const candidateTpl of candidates) {
        if (candidateTpl === currentTemplate) continue;
        const trialProvider = {
          ...provider,
          ...(mediaType === "series" ? { tvUrl: candidateTpl } : { movieUrl: candidateTpl })
        };

        for (const mode of ["regex", "iframe-hop"]) {
          trialProvider.mode = mode;
          const found = await dryRunProvider(trialProvider, mediaType, tokens);
          if (found.length > 0) {
            if (mediaType === "series") provider.tvUrl = candidateTpl;
            else provider.movieUrl = candidateTpl;
            provider.mode = mode;
            currentStreams = found;
            repaired = true;
            diagnostics.push({
              step: "3. Pattern Auto-Repair",
              status: "pass",
              detail: `Fixed! Found ${found.length} stream(s) using template "${candidateTpl}" (${mode} mode).`
            });
            break;
          }
        }
        if (repaired) break;
      }

      if (!repaired) {
        diagnostics.push({
          step: "3. Pattern Auto-Repair",
          status: "fail",
          detail: `Tried 6 standard URL patterns on ${baseOrigin} for "${tokens.title}" and none returned streams.`
        });
        return {
          ok: false,
          error: "Could not auto-repair URL pattern for this title.",
          diagnostics
        };
      }
    }
  }

  if (enableWorkerProxy !== Boolean(provider.workerProxy)) {
    provider.workerProxy = enableWorkerProxy;
    diagnostics.push({
      step: "4. Playback Proxy Setting",
      status: "pass",
      detail: enableWorkerProxy
        ? "Enabled Cloudflare /proxy wrapper for HLS/MP4 playback."
        : "Disabled Cloudflare /proxy wrapper (using direct stream URLs)."
    });
  }

  providers[idx] = provider;
  const fullConfig = {
    addonName,
    updatedAt: new Date().toISOString(),
    providers
  };

  const deployment = await deployWorkerToCloudflare({
    accountId,
    apiToken,
    addonName,
    config: fullConfig
  });

  try {
    const debugUrl = `${deployment.baseUrl}/debug?type=${mediaType}&id=${encodeURIComponent(
      resolvedId
    )}&site=${encodeURIComponent(provider.id)}`;
    const cfRes = await fetch(debugUrl);
    if (cfRes.ok) {
      const cfData = await cfRes.json();
      const siteDiag = cfData.results?.[0];
      if (siteDiag && siteDiag.streamsFound === 0) {
        diagnostics.push({
          step: "5. Cloudflare Edge IP Check",
          status: "warn",
          detail: `Warning: Render found streams, but Cloudflare Worker got HTTP ${siteDiag.httpStatus || "?"} with 0 streams. The website is blocking Cloudflare's server IP.`
        });
      } else if (siteDiag) {
        diagnostics.push({
          step: "5. Cloudflare Edge IP Check",
          status: "pass",
          detail: `Verified from Cloudflare edge: ${siteDiag.streamsFound} stream(s) ready in Stremio & Nuvio.`
        });
      }
    }
  } catch (_) {}

  return {
    ok: true,
    manifestUrl: deployment.manifestUrl,
    diagnostics,
    config: fullConfig
  };
}

function getSafeOrigin(templateUrl) {
  try {
    return new URL(templateUrl).origin;
  } catch {
    return "";
  }
}

function buildCandidateTemplates(origin, mediaType) {
  if (mediaType === "series") {
    return [
      `${origin}/tv/{slug}/{season}/{episode}`,
      `${origin}/series/{slug}/season-{season}/episode-{episode}`,
      `${origin}/watch/{slug}-season-{season}-episode-{episode}`,
      `${origin}/watch/{slug}-s{season_pad}e{episode_pad}`,
      `${origin}/tv/{imdb}/{season}/{episode}`,
      `${origin}/embed/tv/{imdb}/{season}/{episode}`
    ];
  }
  return [
    `${origin}/movie/{slug}`,
    `${origin}/movie/{slug}-{year}`,
    `${origin}/watch/{slug}`,
    `${origin}/watch/{slug}-{year}`,
    `${origin}/movie/{imdb}`,
    `${origin}/embed/movie/{imdb}`
  ];
}

async function resolveInputToStremioId(input, mediaType, season, episode) {
  if (!input) return mediaType === "series" ? "tt0903747:1:1" : "tt1375666";
  if (/^tt\d{6,9}(:\d+:\d+)?$/i.test(input)) {
    if (mediaType === "series" && !input.includes(":")) {
      return `${input}:${season}:${episode}`;
    }
    return input;
  }
  try {
    const res = await fetch(
      `https://v3-cinemeta.strem.io/catalog/${mediaType}/top/search=${encodeURIComponent(input)}.json`
    );
    if (res.ok) {
      const data = await res.json();
      const first = data?.metas?.[0];
      if (first?.id) {
        return mediaType === "series" ? `${first.id}:${season}:${episode}` : first.id;
      }
    }
  } catch (_) {}
  return "";
}

async function analyzeAndValidateSite({ moviePageUrl, episodePageUrl, customApiUrl }) {
  const diagnostics = [];
  const sampleUrl = moviePageUrl || episodePageUrl;
  const parsed = new URL(sampleUrl);
  const host = parsed.hostname.replace(/^www\./, "");
  const siteName = host.split(".")[0].replace(/^\w/, (c) => c.toUpperCase());
  const siteId = host.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

  let inspectTarget = customApiUrl || sampleUrl;
  let inspectReferer = parsed.origin + "/";

  let bodyText = "";
  let contentType = "";
  try {
    const res = await fetch(inspectTarget, {
      headers: { "User-Agent": DEFAULT_UA, Referer: inspectReferer }
    });
    contentType = res.headers.get("content-type") || "";
    bodyText = await res.text();

    const isBotBlocked =
      res.status === 403 ||
      res.status === 503 ||
      /just a moment\.\.\.|cf-browser-verification|captcha/i.test(bodyText);

    if (!res.ok || isBotBlocked) {
      diagnostics.push({
        step: "1. Fetch Webpage",
        status: "fail",
        detail: `Blocked or unavailable (HTTP ${res.status}). Site has bot protection or requires login.`
      });
      return {
        passed: false,
        failureReason: `Site blocked Render (HTTP ${res.status}). No Cloudflare Worker was created.`,
        diagnostics
      };
    }

    diagnostics.push({
      step: "1. Fetch Webpage",
      status: "pass",
      detail: `Loaded ${host} (HTTP ${res.status}, ${Math.round(bodyText.length / 1024)} KB)`
    });
  } catch (err) {
    diagnostics.push({
      step: "1. Fetch Webpage",
      status: "fail",
      detail: `Network error: ${err.message}`
    });
    return {
      passed: false,
      failureReason: `Could not connect to ${host}: ${err.message}`,
      diagnostics
    };
  }

  let movieUrlTemplate = "";
  let tvUrlTemplate = "";

  if (moviePageUrl) {
    movieUrlTemplate = (await inferUrlTemplate(moviePageUrl, "movie")).template;
  }
  if (episodePageUrl) {
    tvUrlTemplate = (await inferUrlTemplate(episodePageUrl, "series")).template;
  }

  const combinedTemplates = `${movieUrlTemplate} ${tvUrlTemplate}`;
  const hasLookupToken = /\{(imdb|imdb_num|slug|query)\}/i.test(combinedTemplates);
  const hasEpisodeTokens =
    !episodePageUrl ||
    (/\{season/i.test(tvUrlTemplate) && /\{episode/i.test(tvUrlTemplate));

  if (!hasLookupToken) {
    diagnostics.push({
      step: "2. URL Pattern Detection",
      status: "fail",
      detail: `No replaceable title slug or IMDb ID found in "${sampleUrl}".`
    });
    return {
      passed: false,
      failureReason: "URL has no title slug or IMDb ID. Stopped before deploying Worker.",
      diagnostics
    };
  }

  diagnostics.push({
    step: "2. URL Pattern Detection",
    status: hasEpisodeTokens ? "pass" : "warn",
    detail: `Movie: ${movieUrlTemplate || "none"} | TV: ${tvUrlTemplate || "none"}`
  });

  const directPattern = `(https?:\\/\\/[^"'\\s<>]+\\.(?:m3u8|mp4)[^"'\\s<>]*)`;
  let mode = "regex";
  let streamPath = "";
  let sampleStreams = [];

  if (contentType.includes("application/json") || bodyText.trim().startsWith("{")) {
    mode = "json";
    streamPath = "sources[].file";
    sampleStreams = extractCleanStreams(bodyText, directPattern, inspectTarget);
  } else {
    sampleStreams = extractCleanStreams(bodyText, directPattern, inspectTarget);

    if (sampleStreams.length === 0) {
      const iframeMatch = bodyText.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (iframeMatch && iframeMatch[1]) {
        const iframeUrl = resolveRelativeUrl(iframeMatch[1], inspectTarget);
        try {
          const iframeRes = await fetch(iframeUrl, {
            headers: { "User-Agent": DEFAULT_UA, Referer: inspectTarget }
          });
          if (iframeRes.ok) {
            const hopped = extractCleanStreams(await iframeRes.text(), directPattern, iframeUrl);
            if (hopped.length > 0) {
              mode = "iframe-hop";
              sampleStreams = hopped;
            }
          }
        } catch (_) {}
      }
    }
  }

  if (sampleStreams.length === 0) {
    diagnostics.push({
      step: "3. Stream Extraction",
      status: "fail",
      detail: "No .m3u8 or .mp4 links found in page HTML or embedded iframe."
    });
    return {
      passed: false,
      failureReason: "No playable video links found on that page. Try pasting the XHR/API URL from mobile Eruda.",
      diagnostics
    };
  }

  diagnostics.push({
    step: "3. Stream Extraction",
    status: "pass",
    detail: `Found ${sampleStreams.length} stream(s) using "${mode}" mode`
  });

  const provider = {
    id: siteId,
    name: siteName,
    enabled: true,
    movieUrl: movieUrlTemplate,
    tvUrl: tvUrlTemplate,
    mode,
    workerProxy: false,
    ...(mode === "json" ? { streamPath } : { pattern: directPattern }),
    headers: { Referer: inspectReferer }
  };

  return { passed: true, provider, diagnostics };
}

function extractCleanStreams(text, patternStr, baseUrl) {
  const results = [];
  const regex = new RegExp(patternStr, "gi");
  let match;
  while ((match = regex.exec(text)) !== null) {
    const rawUrl = (match[1] || match[0]).replace(/\\\//g, "/");
    if (!rawUrl || rawUrl.startsWith("data:")) continue;
    if (/trailer|teaser|promo|preroll|advert/i.test(rawUrl)) continue;
    results.push(resolveRelativeUrl(rawUrl, baseUrl));
    if (results.length >= 8) break;
  }
  return [...new Set(results)];
}

async function dryRunProvider(provider, type, tokens) {
  try {
    const targetUrl = applyTokens(type === "series" ? provider.tvUrl : provider.movieUrl, tokens);
    if (!targetUrl) return [];

    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent": DEFAULT_UA,
        Referer: new URL(targetUrl).origin + "/",
        ...(provider.headers || {})
      }
    });
    if (!res.ok) return [];

    const html = await res.text();
    const pattern = `(https?:\\/\\/[^"'\\s<>]+\\.(?:m3u8|mp4)[^"'\\s<>]*)`;
    if (provider.mode === "iframe-hop") {
      const m = html.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (!m || !m[1]) return [];
      const iframeUrl = resolveRelativeUrl(m[1], targetUrl);
      const iRes = await fetch(iframeUrl, {
        headers: { "User-Agent": DEFAULT_UA, Referer: targetUrl }
      });
      if (!iRes.ok) return [];
      return extractCleanStreams(await iRes.text(), pattern, iframeUrl);
    }
    return extractCleanStreams(html, pattern, targetUrl);
  } catch {
    return [];
  }
}

async function getMetaTokens(type, rawId) {
  const [imdb, seasonRaw, episodeRaw] = rawId.split(":");
  const season = seasonRaw || "1";
  const episode = episodeRaw || "1";
  const tokens = {
    imdb,
    imdb_num: imdb.replace(/^tt/i, ""),
    season,
    season_pad: season.padStart(2, "0"),
    episode,
    episode_pad: episode.padStart(2, "0"),
    title: "",
    query: "",
    slug: "",
    year: ""
  };

  try {
    const metaType = type === "series" ? "series" : "movie";
    const r = await fetch(`https://v3-cinemeta.strem.io/meta/${metaType}/${imdb}.json`);
    if (r.ok) {
      const data = await r.json();
      const meta = data?.meta || {};
      const title = meta.name || "";
      const year = String(meta.releaseInfo || meta.year || "").slice(0, 4);
      const slug = title
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      tokens.title = title;
      tokens.query = encodeURIComponent(title);
      tokens.slug = slug;
      tokens.year = year;
    }
  } catch (_) {}

  return tokens;
}

function applyTokens(template, tokens) {
  if (!template) return "";
  return template.replace(/\{([a-z_]+)\}/gi, (_, key) => {
    const k = key.toLowerCase();
    return tokens[k] !== undefined ? tokens[k] : `{${key}}`;
  });
}

async function inferUrlTemplate(rawPageUrl, mediaType) {
  let template = rawPageUrl;

  const imdbMatch = template.match(/tt\d{7,9}/i);
  if (imdbMatch) {
    template = template.replace(new RegExp(imdbMatch[0], "gi"), "{imdb}");
  }

  try {
    const pageRes = await fetch(rawPageUrl, { headers: { "User-Agent": DEFAULT_UA } });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const titleMatch =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<title[^>]*>([^<]+)<\/title>/i);

      if (titleMatch && titleMatch[1]) {
        const cleanedTitle = titleMatch[1]
          .replace(/\(\d{4}\).*$/, "")
          .replace(/[-|–].*$/, "")
          .replace(/watch|full movie|online|free|hd|season\s*\d+.*|episode\s*\d+.*/gi, "")
          .trim();

        if (cleanedTitle.length >= 2) {
          const searchRes = await fetch(
            `https://v3-cinemeta.strem.io/catalog/${mediaType}/top/search=${encodeURIComponent(
              cleanedTitle
            )}.json`
          );
          if (searchRes.ok) {
            const searchData = await searchRes.json();
            const topMeta = searchData?.metas?.[0];
            if (topMeta) {
              const metaSlug = (topMeta.name || "")
                .toLowerCase()
                .replace(/['’]/g, "")
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "");
              const metaYear = String(topMeta.releaseInfo || "").slice(0, 4);
              const metaImdb = topMeta.id || "";

              if (metaImdb && !template.includes("{imdb}")) {
                template = template.replace(metaImdb.replace(/^tt/i, ""), "{imdb_num}");
              }
              if (metaSlug && metaSlug.length > 2) {
                template = template.replace(new RegExp(metaSlug, "gi"), "{slug}");
              }
              if (metaYear) {
                template = template.replace(new RegExp(`-${metaYear}\\b`), "-{year}");
              }
            }
          }
        }
      }
    }
  } catch (_) {}

  if (mediaType === "series") {
    template = template
      .replace(/s(\d{2})e(\d{2})/i, "s{season_pad}e{episode_pad}")
      .replace(/season-(\d+)-episode-(\d+)/i, "season-{season}-episode-{episode}")
      .replace(/\/(\d+)\/(\d+)(\/?)$/, "/{season}/{episode}$3")
      .replace(/([?&](?:s|season)=)\d+/i, "$1{season}")
      .replace(/([?&](?:e|ep|episode)=)\d+/i, "$1{episode}");
  }

  return { template };
}

function resolveRelativeUrl(candidate, baseUrl) {
  try {
    return new URL(candidate, baseUrl).href;
  } catch {
    return candidate;
  }
}

async function deployWorkerToCloudflare({ accountId, apiToken, addonName, config }) {
  const authHeaders = { Authorization: `Bearer ${apiToken}` };
  const scriptName =
    "stremio-" +
    (addonName || "custom")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);

  const subRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/subdomain`,
    { headers: authHeaders }
  );
  const subData = await subRes.json();
  if (!subData.success || !subData.result?.subdomain) {
    throw new Error(
      `Cloudflare subdomain error: ${subData.errors?.[0]?.message || "Enable workers.dev in Cloudflare Dashboard first."}`
    );
  }
  const subdomain = subData.result.subdomain;

  const finalWorkerCode = WORKER_TEMPLATE.replace(
    "/*__EMBEDDED_CONFIG__*/null",
    JSON.stringify(config, null, 2)
  );

  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify({ main_module: "worker.js", compatibility_date: "2026-01-01" })], {
      type: "application/json"
    })
  );
  form.append(
    "worker.js",
    new Blob([finalWorkerCode], { type: "application/javascript+module" }),
    "worker.js"
  );

  const uploadRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${scriptName}`,
    { method: "PUT", headers: authHeaders, body: form }
  );
  const uploadData = await uploadRes.json();
  if (!uploadData.success) {
    throw new Error(`Cloudflare deploy failed: ${uploadData.errors?.[0]?.message || "Unknown error"}`);
  }

  await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`,
    {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true })
    }
  );

  const baseUrl = `https://${scriptName}.${subdomain}.workers.dev`;
  const manifestUrl = `${baseUrl}/manifest.json`;

  for (let i = 0; i < 3; i++) {
    try {
      const check = await fetch(manifestUrl);
      if (check.ok) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1200));
  }

  return {
    baseUrl,
    manifestUrl,
    configUrl: `${baseUrl}/config.json`
  };
}

server.listen(PORT, () => {
  console.log(`Auto-Addon Deployer listening on port ${PORT}`);
});
