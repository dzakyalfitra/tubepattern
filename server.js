/**
 * TubePattern Local Companion Server (Zero Dependencies · Node 20+)
 * Serves tubepattern.html and extracts YouTube video metadata + public captions/transcripts.
 * Run: node server.js
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3456;
const HTML_PATH = path.join(__dirname, 'tubepattern.html');
const MAX_BODY_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 15000;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+678'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function extractVideoId(inputUrl) {
  if (!inputUrl || typeof inputUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(inputUrl.trim());
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);
  if (!allowedHosts.has(host)) return null;

  let id = null;
  if (host === 'youtu.be') {
    id = parsed.pathname.split('/').filter(Boolean)[0] || null;
  } else if (parsed.pathname === '/watch') {
    id = parsed.searchParams.get('v');
  } else {
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 2 && (segs[0] === 'shorts' || segs[0] === 'embed' || segs[0] === 'live')) {
      id = segs[1];
    }
  }

  if (!id || !/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
  return id;
}

function extractBalancedJson(source, marker) {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const start = source.indexOf('{', idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function formatDuration(secInput) {
  const total = Number(secInput);
  if (!Number.isFinite(total) || total <= 0) return null;
  const s = Math.round(total);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatViews(viewCountInput) {
  const n = Number(viewCountInput);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B views`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M views`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K views`;
  return `${n} views`;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBestCaptionTrack(tracks, preferredLang = 'auto') {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const isManual = (t) => t.kind !== 'asr';
  const lang = String(preferredLang || 'auto').trim().toLowerCase();
  const matchesLang = (t, target) => {
    const code = String(t.languageCode || '').toLowerCase();
    return code === target || code.startsWith(`${target}-`);
  };

  if (lang !== 'auto') {
    const direct =
      tracks.find((t) => matchesLang(t, lang) && isManual(t)) ||
      tracks.find((t) => matchesLang(t, lang));
    if (direct) return { track: direct, translateTo: null };

    // Fall back to YouTube's built-in caption translation if available
    const asr = tracks.find((t) => t.kind === 'asr');
    const baseTrack =
      (asr && tracks.find((t) => matchesLang(t, String(asr.languageCode || '').toLowerCase()) && isManual(t))) ||
      asr ||
      tracks.find((t) => isManual(t)) ||
      tracks[0];
    return {
      track: baseTrack,
      translateTo: baseTrack?.isTranslatable ? lang : null
    };
  }

  // Auto mode: prefer the video's spoken language (detected via ASR track) over foreign translations
  const asr = tracks.find((t) => t.kind === 'asr');
  if (asr && asr.languageCode) {
    const spokenLang = String(asr.languageCode).toLowerCase();
    const manualNative = tracks.find((t) => matchesLang(t, spokenLang) && isManual(t));
    return { track: manualNative || asr, translateTo: null };
  }

  return { track: tracks.find((t) => isManual(t)) || tracks[0], translateTo: null };
}

function parseJson3Transcript(jsonObj) {
  const events = jsonObj?.events;
  if (!Array.isArray(events)) return '';
  const lines = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs)) continue;
    const text = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const sec = Math.floor((ev.tStartMs || 0) / 1000);
    const ts = formatDuration(sec) || '0:00';
    lines.push(`${ts} ${text}`);
  }
  return lines.join('\n');
}

function parseXmlTranscript(xml) {
  const lines = [];
  // Handles <text start="1.23" dur="2.1">...</text> and <p t="1230" d="2100">...</p>
  const textMatches = [...xml.matchAll(/<text\b[^>]*start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/gi)];
  if (textMatches.length > 0) {
    for (const m of textMatches) {
      const ts = formatDuration(parseFloat(m[1])) || '0:00';
      const cleaned = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
      if (cleaned) lines.push(`${ts} ${cleaned}`);
    }
    return lines.join('\n');
  }

  const pMatches = [...xml.matchAll(/<p\b[^>]*t="(\d+)"[^>]*>([\s\S]*?)<\/p>/gi)];
  for (const m of pMatches) {
    const ts = formatDuration(parseInt(m[1], 10) / 1000) || '0:00';
    const cleaned = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
    if (cleaned) lines.push(`${ts} ${cleaned}`);
  }
  return lines.join('\n');
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCaptionTextFromUrl(baseUrl) {
  if (!baseUrl) return '';
  // Try json3 first, then raw XML
  const jsonUrl = baseUrl.includes('fmt=') ? baseUrl : `${baseUrl}&fmt=json3`;
  try {
    const res = await fetchWithTimeout(jsonUrl, { headers: BROWSER_HEADERS });
    if (res.ok) {
      const raw = await res.text();
      if (raw.trim().startsWith('{')) {
        const parsed = parseJson3Transcript(JSON.parse(raw));
        if (parsed) return parsed;
      } else if (raw.includes('<')) {
        const parsed = parseXmlTranscript(raw);
        if (parsed) return parsed;
      }
    }
  } catch {
    // Fall through to XML attempt
  }

  try {
    const xmlRes = await fetchWithTimeout(baseUrl, { headers: BROWSER_HEADERS });
    if (xmlRes.ok) {
      const xml = await xmlRes.text();
      return parseXmlTranscript(xml);
    }
  } catch {
    return '';
  }
  return '';
}

async function fetchInnertubePlayer(videoId, innertubeKey) {
  if (!innertubeKey) return null;
  try {
    const res = await fetchWithTimeout(
      `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(innertubeKey)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip'
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              hl: 'en',
              gl: 'US'
            }
          },
          videoId
        })
      }
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchYouTubeVideo(inputUrl, includeTranscript = true, preferredLang = 'auto') {
  const videoId = extractVideoId(inputUrl);
  if (!videoId) {
    throw new Error(`Invalid YouTube video URL: ${inputUrl}`);
  }

  const watchRes = await fetchWithTimeout(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    headers: BROWSER_HEADERS
  });
  if (!watchRes.ok) {
    throw new Error(`YouTube returned HTTP ${watchRes.status}`);
  }
  const html = await watchRes.text();

  const playerResp =
    extractBalancedJson(html, 'var ytInitialPlayerResponse =') ||
    extractBalancedJson(html, 'ytInitialPlayerResponse =');

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
  const innertubeKey = apiKeyMatch ? apiKeyMatch[1] : null;

  let activePlayer = playerResp;
  if (!activePlayer || !activePlayer.videoDetails) {
    activePlayer = await fetchInnertubePlayer(videoId, innertubeKey);
  }

  const details = activePlayer?.videoDetails;
  if (!details || !details.title) {
    throw new Error('Could not extract video details (video may be private, age-gated, or blocked).');
  }

  const durationSec = Number(details.lengthSeconds) || null;
  const durationText = formatDuration(durationSec);
  const viewsText = formatViews(details.viewCount);
  const description = details.shortDescription || '';

  let transcript = '';
  let transcriptSource = 'none';
  let captionLanguage = null;
  let availableCaptions = [];

  async function tryFetchFromTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return false;
    availableCaptions = tracks.map((t) => ({
      code: t.languageCode || '',
      name: t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || '',
      kind: t.kind === 'asr' ? 'auto' : 'manual'
    }));
    const selection = pickBestCaptionTrack(tracks, preferredLang);
    if (!selection || !selection.track) return false;
    const { track, translateTo } = selection;
    const trackUrl = translateTo
      ? `${track.baseUrl}&tlang=${encodeURIComponent(translateTo)}`
      : track.baseUrl;
    const text = await fetchCaptionTextFromUrl(trackUrl);
    if (!text) return false;
    transcript = text;
    transcriptSource = translateTo
      ? 'auto-translated'
      : track.kind === 'asr' ? 'auto-captions' : 'manual-captions';
    captionLanguage = translateTo || track.languageCode || null;
    return true;
  }

  if (includeTranscript) {
    const tracks = activePlayer?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    const ok = await tryFetchFromTracks(tracks);

    // Fallback via Android InnerTube player if watch page caption URL returned empty
    if (!ok && innertubeKey) {
      const androidPlayer = await fetchInnertubePlayer(videoId, innertubeKey);
      const androidTracks = androidPlayer?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      await tryFetchFromTracks(androidTracks);
    }
  }

  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: details.title,
    author: details.author || '',
    durationSec,
    durationText,
    viewCount: details.viewCount ? Number(details.viewCount) : null,
    viewsText,
    description,
    transcript,
    transcriptSource,
    captionLanguage,
    availableCaptions
  };
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        results[idx] = { ok: true, data: await worker(items[idx]) };
      } catch (err) {
        results[idx] = { ok: false, url: items[idx], error: err.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  const reqPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (reqPath === '/' || reqPath === '/tubepattern.html')) {
    fs.readFile(HTML_PATH, 'utf8', (err, html) => {
      if (err) {
        sendJson(res, 500, { error: 'Could not read tubepattern.html' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && reqPath === '/api/health') {
    sendJson(res, 200, { ok: true, service: 'tubepattern-local-scraper' });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/youtube/video') {
    try {
      const body = await readJsonBody(req);
      const data = await fetchYouTubeVideo(body.url, true, body.lang || 'auto');
      sendJson(res, 200, { ok: true, video: data });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/youtube/batch') {
    try {
      const body = await readJsonBody(req);
      const urls = Array.isArray(body.urls) ? body.urls.slice(0, 15) : [];
      if (urls.length === 0) {
        sendJson(res, 400, { ok: false, error: 'No YouTube URLs provided' });
        return;
      }
      const results = await mapWithConcurrency(urls, 4, (u) => fetchYouTubeVideo(u, false));
      sendJson(res, 200, { ok: true, results });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`TubePattern local server running at http://${HOST}:${PORT}`);
});
