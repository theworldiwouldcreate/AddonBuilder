const CONFIG = /*__EMBEDDED_CONFIG__*/null;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range"
};

const DEFAULT_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (!CONFIG) {
      return jsonResponse({ error: "No config embedded" }, 500);
    }

    if (url.pathname === "/" || url.pathname === "/config.json") {
      return jsonResponse(CONFIG);
    }

    if (url.pathname === "/manifest.json") {
      return jsonResponse(buildManifest(CONFIG));
    }

    if (url.pathname === "/debug") {
      const type = url.searchParams.get("type") || "movie";
      const id = url.searchParams.get("id") || "tt1375666";
      const siteId = url.searchParams.get("site") || "";
      const report = await debugProviders(CONFIG, type, id, siteId);
      return jsonResponse(report);
    }

    if (url.pathname === "/proxy") {
      return handleProxy(request, url);
    }

    const streamMatch = url.pathname.match(/^\/stream\/(movie|series)\/([^/]+)\.json$/i);
    if (streamMatch) {
      const type = streamMatch[1].toLowerCase();
      const rawId = decodeURIComponent(streamMatch[2]);
      const streams = await resolveAllProviders(CONFIG, type, rawId, url.origin);
      return jsonResponse({ streams });
    }

    return jsonResponse({ error: "Not Found" }, 404);
  }
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
}

function buildManifest(cfg) {
  const name = (cfg.addonName || "My Auto Add-on").trim();
  const safeId =
    "community.autoaddon." +
    name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");

  const providers = (cfg.providers || []).filter((p) => p && p.enabled !== false);

  return {
    id: safeId || "community.autoaddon.custom",
    version: "1.0.1",
    name,
    description: `Auto-hosted HTTP add-on (${providers.length} source${providers.length === 1 ? "" : "s"})`,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    catalogs: []
  };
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
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/${metaType}/${imdb}.json`);
    if (res.ok) {
      const data = await res.json();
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

async function debugProviders(cfg, type, rawId, siteId) {
  const tokens = await getMetaTokens(type, rawId);
  const list = (cfg.providers || []).filter((p) => !siteId || p.id === siteId);
  const results = [];

  for (const p of list) {
    const template = type === "series" ? p.tvUrl : p.movieUrl;
    const builtUrl = applyTokens(template, tokens);
    if (!builtUrl) {
      results.push({ id: p.id, name: p.name, status: "no_template", builtUrl: "" });
      continue;
    }
    try {
      const res = await fetch(builtUrl, {
        headers: {
          "User-Agent": DEFAULT_UA,
          Referer: new URL(builtUrl).origin + "/",
          ...(p.headers || {})
        }
      });
      const streams = res.ok ? await runSingleProvider(p, type, rawId, tokens, "") : [];
      results.push({
        id: p.id,
        name: p.name,
        builtUrl,
        httpStatus: res.status,
        streamsFound: streams.length
      });
    } catch (err) {
      results.push({ id: p.id, name: p.name, builtUrl, error: err.message });
    }
  }
  return { tokens, results };
}

async function resolveAllProviders(cfg, type, rawId, origin) {
  const providers = (cfg.providers || []).filter((p) => p && p.enabled !== false);
  if (!providers.length) return [];

  const tokens = await getMetaTokens(type, rawId);
  const results = await Promise.allSettled(
    providers.map((p) => runSingleProvider(p, type, rawId, tokens, origin))
  );

  const merged = [];
  for (const r of results) {
    if (r.status === "fulfilled" && Array.isArray(r.value)) {
      merged.push(...r.value);
    }
  }
  return merged;
}

async function runSingleProvider(provider, type, rawId, tokens, origin) {
  const rawTemplate = type === "series" ? provider.tvUrl : provider.movieUrl;
  const targetUrl = applyTokens(rawTemplate, tokens);
  if (!targetUrl) return [];

  const originHeader = new URL(targetUrl).origin + "/";
  const reqHeaders = {
    "User-Agent": DEFAULT_UA,
    Referer: originHeader,
    ...(provider.headers || {})
  };

  const res = await fetch(targetUrl, { headers: reqHeaders });
  if (!res.ok) return [];

  const mode = provider.mode || "regex";
  let extracted = [];
  let playbackReferer =
    (provider.headers && (provider.headers.Referer || provider.headers.referer)) || originHeader;

  if (mode === "json") {
    const data = await res.json();
    const urls = extractByPath(data, provider.streamPath || "sources[].file");
    extracted = urls.map((u) => ({
      url: resolveRelativeUrl(u, targetUrl),
      quality: inferQuality(u)
    }));
  } else if (mode === "iframe-hop") {
    const html = await res.text();
    const iframeMatch = html.match(
      new RegExp(provider.iframePattern || `<iframe[^>]+src=["']([^"']+)["']`, "i")
    );
    if (iframeMatch && iframeMatch[1]) {
      const iframeUrl = resolveRelativeUrl(iframeMatch[1], targetUrl);
      try {
        playbackReferer = new URL(iframeUrl).origin + "/";
      } catch (_) {}

      const iframeRes = await fetch(iframeUrl, {
        headers: { "User-Agent": DEFAULT_UA, Referer: targetUrl }
      });
      if (iframeRes.ok) {
        extracted = extractMatchesFromText(
          await iframeRes.text(),
          provider.pattern || `(https?:\\/\\/[^"'\\s<>]+\\.(?:m3u8|mp4)[^"'\\s<>]*)`,
          iframeUrl
        );
      }
    }
  } else {
    const html = await res.text();
    extracted = extractMatchesFromText(
      html,
      provider.pattern || `(https?:\\/\\/[^"'\\s<>]+\\.(?:m3u8|mp4)[^"'\\s<>]*)`,
      targetUrl
    );
  }

  const seen = new Set();
  const streams = [];

  for (const item of extracted) {
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);

    const quality = item.quality || inferQuality(item.url);
    const titleLabel = tokens.title
      ? `${tokens.title}${tokens.year ? ` (${tokens.year})` : ""}`
      : rawId;

    const finalUrl =
      provider.workerProxy && origin
        ? `${origin}/proxy?url=${encodeURIComponent(item.url)}&ref=${encodeURIComponent(
            playbackReferer
          )}`
        : item.url;

    const streamObj = {
      name: `${provider.name || "Stream"}${quality ? ` • ${quality}` : ""}`,
      title: `${titleLabel}\n${item.url.includes(".m3u8") ? "HLS" : "MP4"}`,
      url: finalUrl
    };

    if (!provider.workerProxy) {
      streamObj.behaviorHints = {
        notWebReady: true,
        proxyHeaders: {
          request: {
            Referer: playbackReferer,
            "User-Agent": DEFAULT_UA
          }
        }
      };
    }

    streams.push(streamObj);
  }

  return streams;
}

function extractMatchesFromText(text, patternStr, baseUrl) {
  const results = [];
  const regex = new RegExp(patternStr, "gi");
  let match;
  while ((match = regex.exec(text)) !== null) {
    const rawUrl = (match[1] || match[0]).replace(/\\\//g, "/");
    if (!rawUrl || rawUrl.startsWith("data:")) continue;
    if (/trailer|teaser|promo|preroll|advert/i.test(rawUrl)) continue;
    results.push({
      url: resolveRelativeUrl(rawUrl, baseUrl),
      quality: inferQuality(rawUrl)
    });
    if (results.length >= 8) break;
  }
  return results;
}

function extractByPath(obj, pathStr) {
  const parts = pathStr.split(".");
  let current = [obj];
  for (const part of parts) {
    const next = [];
    const key = part.endsWith("[]") ? part.slice(0, -2) : part;
    for (const item of current) {
      if (item == null) continue;
      const val = key ? item[key] : item;
      if (Array.isArray(val)) next.push(...val);
      else if (val !== undefined) next.push(val);
    }
    current = next;
  }
  return current.filter((v) => typeof v === "string" || typeof v === "number").map(String);
}

function resolveRelativeUrl(candidate, baseUrl) {
  try {
    return new URL(candidate, baseUrl).href;
  } catch {
    return candidate;
  }
}

function inferQuality(str) {
  const s = String(str).toLowerCase();
  if (s.includes("2160") || s.includes("4k")) return "4K";
  if (s.includes("1080")) return "1080p";
  if (s.includes("720")) return "720p";
  if (s.includes("480")) return "480p";
  return "";
}

async function handleProxy(request, url) {
  const target = url.searchParams.get("url");
  const ref = url.searchParams.get("ref") || "";
  if (!target) return new Response("Missing url", { status: 400, headers: CORS_HEADERS });

  const headers = { "User-Agent": DEFAULT_UA };
  if (ref) headers.Referer = ref;
  const range = request.headers.get("Range");
  if (range) headers.Range = range;

  const upstream = await fetch(target, { headers });
  const ct = upstream.headers.get("content-type") || "";

  if (target.includes(".m3u8") || ct.includes("mpegurl")) {
    const text = await upstream.text();
    const rewritten = text
      .split("\n")
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) return line;
        const abs = resolveRelativeUrl(trimmed, target);
        return `${url.origin}/proxy?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(ref)}`;
      })
      .join("\n");

    return new Response(rewritten, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        ...CORS_HEADERS
      }
    });
  }

  const respHeaders = new Headers(upstream.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => respHeaders.set(k, v));
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}
