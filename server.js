import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { exec } from 'child_process';
import rateLimit from 'express-rate-limit';
import ytsr from 'ytsr';

dotenv.config();

const app = express();

// ============================================
// MIDDLEWARE
// ============================================
app.use(express.json());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
  credentials: true,
}));

// Rate limiting: 30 requests/15 phút
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: 'Quá nhiều yêu cầu, vui lòng thử lại sau',
});
app.use(limiter);

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Lấy audio stream từ YouTube bằng yt-dlp
 */
const getYoutubeAudio = (videoId) => {
  return new Promise((resolve, reject) => {
    if (!videoId || videoId.length < 8) {
      return reject(new Error('Video ID không hợp lệ'));
    }

    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const cmd = `yt-dlp -f bestaudio -j "${videoUrl}"`;

    exec(cmd, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr || err.message));
      }

      try {
        const info = JSON.parse(stdout);
        const audioFormat = info.formats
          .filter(f => f.acodec !== 'none')
          .sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];

        if (!audioFormat?.url) {
          return reject(new Error('Không tìm thấy audio stream'));
        }

        resolve({
          url: audioFormat.url,
          title: info.title,
          duration: info.duration,
          thumbnail: info.thumbnail,
          author: info.uploader,
        });
      } catch (parseErr) {
        reject(new Error('Lỗi phân tích thông tin video'));
      }
    });
  });
};

/**
 * Lấy thông tin video (metadata) từ yt-dlp
 */
const getVideoInfo = (videoId) => {
  return new Promise((resolve, reject) => {
    if (!videoId || videoId.length < 8) return reject(new Error('Video ID không hợp lệ'));

    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const cmd = `yt-dlp -j "${videoUrl}"`;

    exec(cmd, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));

      try {
        const info = JSON.parse(stdout);
        resolve({
          videoId,
          title: info.title,
          duration: info.duration,
          thumbnail: info.thumbnail,
          author: info.uploader,
          viewCount: info.view_count || 0,
          isLiveContent: info.is_live || false,
        });
      } catch (parseErr) {
        reject(new Error('Lỗi phân tích thông tin video'));
      }
    });
  });
};

/**
 * Search videos bằng ytsr
 */
const searchYoutube = async (query, maxResults = 10) => {
  const searchResults = await ytsr(query, { limit: maxResults });
  return searchResults.items
    .filter(item => item.type === 'video')
    .slice(0, maxResults)
    .map(video => ({
      videoId: video.id,
      title: video.title,
      thumbnail: video.thumbnails?.[0]?.url || '',
      duration: video.duration || 0,
      author: video.author?.name || 'Unknown',
      viewCount: video.views || 0,
    }));
};

// ============================================
// API ENDPOINTS
// ============================================

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Lấy audio
app.get('/api/audio/:videoId', async (req, res) => {
  const { videoId } = req.params;
  try {
    const audioData = await getYoutubeAudio(videoId);
    res.json({ success: true, data: audioData });
  } catch (err) {
    res.status(400).json({ success: false, error: `Lỗi trích xuất audio: ${err.message}` });
  }
});

// Lấy video metadata
app.get('/api/video/:videoId', async (req, res) => {
  const { videoId } = req.params;
  try {
    const info = await getVideoInfo(videoId);
    res.json({ success: true, data: info });
  } catch (err) {
    res.status(400).json({ success: false, error: `Lỗi lấy thông tin video: ${err.message}` });
  }
});

// Batch audio
app.post('/api/audio/batch', async (req, res) => {
  const { videoIds } = req.body;
  if (!Array.isArray(videoIds) || videoIds.length === 0) {
    return res.status(400).json({ success: false, error: 'Danh sách videoIds không hợp lệ' });
  }
  if (videoIds.length > 10) {
    return res.status(400).json({ success: false, error: 'Tối đa 10 videos mỗi request' });
  }

  const results = await Promise.allSettled(videoIds.map(id => getYoutubeAudio(id)));
  const data = results.map((result, idx) => {
    if (result.status === 'fulfilled') return { videoId: videoIds[idx], ...result.value };
    return { videoId: videoIds[idx], error: result.reason?.message || 'Lỗi không xác định' };
  });

  res.json({ success: true, data });
});

// Search
app.get('/api/search/:query', async (req, res) => {
  const { query } = req.params;
  const maxResults = parseInt(req.query.maxResults) || 10;
  if (!query) return res.status(400).json({ success: false, error: 'Query không được rỗng' });
  if (maxResults > 50) return res.status(400).json({ success: false, error: 'MaxResults tối đa 50' });

  try {
    const videos = await searchYoutube(query, maxResults);
    res.json({ success: true, query, data: videos });
  } catch (err) {
    res.status(500).json({ success: false, error: `Lỗi tìm kiếm: ${err.message}` });
  }
});

// Trending (search "trending" keyword)
app.get('/api/trending', async (req, res) => {
  try {
    const videos = await searchYoutube('trending', 25);
    res.json({ success: true, data: videos });
  } catch (err) {
    res.status(500).json({ success: false, error: `Lỗi lấy trending: ${err.message}` });
  }
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, error: 'Endpoint không tồn tại' });
});

// 500 handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ success: false, error: err.message || 'Lỗi server' });
});

// ============================================
// START SERVER
// ============================================
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server chạy trên port ${PORT}`);
});

export default app;
