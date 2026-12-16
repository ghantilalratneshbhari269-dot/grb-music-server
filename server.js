const express = require('express');
const cors = require('cors');
const { execFile, spawn, exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

// =========================================================
// 1. GRB SERVER MEMORY SYSTEM (RAM + DISK PERSISTENT CACHE)
// =========================================================
const MEMORY_FILE = path.join('/tmp', 'grb-server-memory.json');
const searchCache = new Map();
const streamCache = new Map();
const inFlight = new Map();

const SEARCH_TTL_MS = 30 * 60 * 1000; // 30 minutes
const STREAM_TTL_MS = 45 * 60 * 1000; // 45 minutes
const MAX_CACHE_ENTRIES = 1500;

function loadMemory() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    const now = Date.now();
    if (Array.isArray(raw.searches)) {
      for (const [k, v] of raw.searches) {
        if (v && v.expiresAt > now) searchCache.set(k, v);
      }
    }
    if (Array.isArray(raw.streams)) {
      for (const [k, v] of raw.streams) {
        if (v && v.expiresAt > now) streamCache.set(k, v);
      }
    }
    console.log(`[GRB Memory] Restored ${streamCache.size} streams & ${searchCache.size} searches`);
  } catch (err) {
    console.error('[GRB Memory] Load skipped:', err.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(
        MEMORY_FILE,
        JSON.stringify({
          savedAt: Date.now(),
          searches: Array.from(searchCache.entries()).slice(-MAX_CACHE_ENTRIES),
          streams: Array.from(streamCache.entries()).slice(-MAX_CACHE_ENTRIES),
        })
      );
    } catch {}
  }, 4000);
}

function getCache(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) {
    map.delete(key);
    return null;
  }
  return item.data;
}

function setCache(map, key, data, ttlMs) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey) map.delete(firstKey);
  }
  map.set(key, { data, expiresAt: Date.now() + ttlMs });
  scheduleSave();
}

loadMemory();

// Keep yt-dlp updated automatically on server start
exec('yt-dlp -U', (err, stdout) => {
  if (!err && stdout) console.log('[yt-dlp]', stdout.trim().split('\n')[0]);
});

// =========================================================
// 2. FAST EXTRACTION HELPERS (WITH REQUEST COALESCING)
// =========================================================
function fetchSearchVideos(q, limit) {
  const cacheKey = `search:${q.toLowerCase()}:${limit}`;
  const cached = getCache(searchCache, cacheKey);
  if (cached) return Promise.resolve(cached);

  if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

  const job = new Promise((resolve, reject) => {
    execFile(
      'yt-dlp',
      ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch${limit}:${q}`],
      { timeout: 22000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return reject(new Error('Search failed'));
        try {
          const data = JSON.parse(stdout);
          const entries = Array.isArray(data.entries) ? data.entries : [];
          const videos = entries
            .filter((item) => item && typeof item.id === 'string' && item.id.length >= 6)
            .map((item) => ({
              id: item.id,
              title: item.title || 'GRB Song',
              channel: item.uploader || item.channel || 'GRB Music',
              thumbnail: `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
              duration: typeof item.duration === 'number' ? item.duration : 0,
              views: typeof item.view_count === 'number' ? item.view_count : 0,
              uploaded: 0,
            }));
          setCache(searchCache, cacheKey, videos, SEARCH_TTL_MS);
          resolve(videos);
        } catch {
          reject(new Error('Parse error'));
        }
      }
    );
  }).finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, job);
  return job;
}

function fetchStreamInfo(id, hostBase) {
  const cacheKey = `stream:${id}`;
  const cached = getCache(streamCache, cacheKey);
  if (cached) return Promise.resolve(cached);

  if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

  const ytUrl = `https://www.youtube.com/watch?v=${id}`;
  const job = new Promise((resolve, reject) => {
    execFile(
      'yt-dlp',
      ['-J', '--no-playlist', '--no-warnings', '--geo-bypass', ytUrl],
      { timeout: 22000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return reject(new Error('Failed to extract'));
        try {
          const info = JSON.parse(stdout);
          const formats = Array.isArray(info.formats) ? info.formats : [];
          const audioOnly = formats
            .filter((f) => f.vcodec === 'none' && f.acodec !== 'none' && f.url)
            .sort((a, b) => (b.abr || 0) - (a.abr || 0));
          const videoWithAudio = formats
            .filter((f) => f.vcodec !== 'none' && f.acodec !== 'none' && f.url && f.ext === 'mp4')
            .sort((a, b) => (b.height || 0) - (a.height || 0));

          const payload = {
            id,
            title: info.title || '',
            channel: info.uploader || info.channel || '',
            duration: info.duration || 0,
            audioUrl: audioOnly[0]?.url || videoWithAudio[0]?.url || null,
            videoUrl: `${hostBase}/video/${id}`,
          };

          if (payload.audioUrl) {
            setCache(streamCache, cacheKey, payload, STREAM_TTL_MS);
          }
          resolve(payload);
        } catch {
          reject(new Error('Parse error'));
        }
      }
    );
  }).finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, job);
  return job;
}

// =========================================================
// 3. ROUTES (100% COMPATIBLE WITH GRB TUBE APP)
// =========================================================
app.get('/', (_req, res) => {
  res.json({
    status: 'GRB Music Server Live!',
    engine: 'GRB Turbo Memory Server v2.0',
    memory: {
      cachedStreams: streamCache.size,
      cachedSearches: searchCache.size,
      ramUsedMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
    uptimeSec: Math.round(process.uptime()),
  });
});

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, time: Date.now() });
});

app.get('/search', async (req, res) => {
  const q = String(req.query.q || 'Bhojpuri new song 2026').trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 10), 80);

  try {
    const videos = await fetchSearchVideos(q, limit);
    res.setHeader('Cache-Control', 'public, max-age=900');
    res.json({ videos });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Search failed', videos: [] });
  }
});

app.get('/stream/:id', async (req, res) => {
  const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid ID' });

  const hostBase = `${req.protocol}://${req.get('host')}`;
  try {
    const payload = await fetchStreamInfo(id, hostBase);
    res.setHeader('Cache-Control', 'public, max-age=1800');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to extract' });
  }
});

// Background Prefetch: warms up audio links before user switches to background/home
app.post('/prefetch', (req, res) => {
  const ids = Array.isArray(req.body?.videoIds) ? req.body.videoIds.slice(0, 6) : [];
  const hostBase = `${req.protocol}://${req.get('host')}`;
  res.json({ accepted: ids.length });

  for (const rawId of ids) {
    const id = String(rawId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (id.length >= 6) {
      fetchStreamInfo(id, hostBase).catch(() => {});
    }
  }
});

// Direct MP4 Video Stream Proxy through GRB Server (bypasses all YouTube embed/IP blocks)
app.get('/video/:id', (req, res) => {
  const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return res.status(400).end();

  const ytUrl = `https://www.youtube.com/watch?v=${id}`;
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-cache');

  const ytdlp = spawn('yt-dlp', [
    '-f',
    'best[ext=mp4][height<=480]/best[ext=mp4]/best',
    '--no-playlist',
    '--no-warnings',
    '-o',
    '-',
    ytUrl,
  ]);

  ytdlp.stdout.pipe(res);

  req.on('close', () => {
    try {
      ytdlp.kill('SIGKILL');
    } catch {}
  });

  ytdlp.on('error', () => {
    if (!res.headersSent) res.status(500).end();
  });
});

// =========================================================
// 4. GRB AI "CHHOTA BHAI" ENDPOINT (VOICE, LYRICS & COMMANDS)
// =========================================================
app.post('/ai-chat', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];
  const apiKey = process.env.GEMINI_API_KEY;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  const playMatch = message.match(/(?:चलाओ|बजाओ|सुनना है|play|sunao|lagao)\s+(.+)/i);
  if (!apiKey) {
    if (playMatch) {
      const songQuery = playMatch[1].trim();
      return res.json({
        reply: `ठीक है भाई! अभी "${songQuery}" ढूँढकर चला रहा हूँ।`,
        action: { type: 'PLAY_SEARCH', query: songQuery },
      });
    }
    return res.json({
      reply: 'नमस्ते भाई! मैं GRB AI हूँ। Render पर GEMINI_API_KEY जोड़ते ही मैं तुम्हारे लिए गाने लिखने, हर सवाल का जवाब देने और बोलकर गाने चलाने के लिए पूरी तरह तैयार हो जाऊँगा।',
      action: null,
    });
  }

  try {
    const systemPrompt =
      'You are GRB AI (जीआरबी एआई), the smart, loyal younger-brother AI assistant inside the GRB Tube & GRB Music app created by Ghanti Lal Ratnesh Bihari (घंटी लाल रत्नेश बिहारी). ' +
      'Reply naturally in the user language (Hindi, Bhojpuri, or Hinglish) in a helpful, concise, friendly tone. ' +
      'If the user asks to play or search a song/video, include at the very end of your response a single line: [PLAY: <song search query>]. ' +
      'If the user asks for Bhojpuri/Hindi song lyrics, write original, catchy mukhda and antara without altering any lines the user gave.';

    const contents = [
      ...history.map((h) => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(h.text || '') }],
      })),
      { role: 'user', parts: [{ text: message }] },
    ];

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.7, maxOutputTokens: 700 },
        }),
      }
    );

    const data = await response.json();
    let reply =
      data?.candidates?.[0]?.content?.parts?.[0]?.text ||
      'भाई, अभी जवाब निकालने में हल्की देरी हुई—एक बार फिर से बोलो!';

    let action = null;
    const tagMatch = reply.match(/\[PLAY:\s*(.+?)\]/i);
    if (tagMatch) {
      action = { type: 'PLAY_SEARCH', query: tagMatch[1].trim() };
      reply = reply.replace(tagMatch[0], '').trim();
    }

    res.json({ reply, action });
  } catch (err) {
    res.status(500).json({
      reply: 'अभी AI नेटवर्क थोड़ा व्यस्त है भाई, थोड़ी देर में फिर कोशिश करो।',
      error: err.message,
    });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => console.log(`GRB Turbo Server Running on ${PORT}`));
