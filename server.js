const express = require('express');
const cors = require('cors');
const { execFile } = require('child_process');

const app = express();
app.use(cors());

app.get('/', (_req, res) => {
  res.json({ status: 'GRB Music Server Live' });
});

app.get('/search', (req, res) => {
  const q = String(req.query.q || 'Bhojpuri new song 2026').trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 10), 80);

  execFile(
    'yt-dlp',
    ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch${limit}:${q}`],
    { timeout: 25000, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout) => {
      if (err || !stdout) {
        return res.status(500).json({ error: 'Search failed', videos: [] });
      }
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
        res.json({ videos });
      } catch {
        res.status(500).json({ error: 'Parse error', videos: [] });
      }
    }
  );
});

app.get('/stream/:id', (req, res) => {
  const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid ID' });

  const ytUrl = `https://www.youtube.com/watch?v=${id}`;
  execFile(
    'yt-dlp',
    ['-j', '--no-playlist', '--no-warnings', ytUrl],
    { timeout: 20000, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout) => {
      if (err || !stdout) {
        return res.status(500).json({ error: 'Failed to extract' });
      }
      try {
        const info = JSON.parse(stdout);
        const formats = Array.isArray(info.formats) ? info.formats : [];
        const audioOnly = formats
          .filter((f) => f.vcodec === 'none' && f.acodec !== 'none' && f.url)
          .sort((a, b) => (b.abr || 0) - (a.abr || 0));
        const videoWithAudio = formats
          .filter((f) => f.vcodec !== 'none' && f.acodec !== 'none' && f.url && f.ext === 'mp4')
          .sort((a, b) => (b.height || 0) - (a.height || 0));

        res.json({
          id,
          title: info.title || '',
          channel: info.uploader || info.channel || '',
          duration: info.duration || 0,
          audioUrl: audioOnly[0]?.url || videoWithAudio[0]?.url || null,
          videoUrl: videoWithAudio[0]?.url || null,
        });
      } catch {
        res.status(500).json({ error: 'Parse error' });
      }
    }
  );
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`Running on ${PORT}`));
