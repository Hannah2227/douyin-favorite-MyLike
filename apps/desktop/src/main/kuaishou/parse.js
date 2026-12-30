// 纯解析层，不依赖 electron，方便离线导入脚本复用
function pickVideoUrl(photo) {
  const out = []
  for (const m of [photo.manifest, photo.manifestH265]) {
    if (!m) continue
    for (const as of m.adaptationSet || []) {
      for (const r of as.representation || []) {
        if (r.url) out.push({ url: r.url, h265: m === photo.manifestH265 })
      }
    }
  }
  if (!out.length) return ''
  const h264 = out.find((o) => !o.h265)
  return (h264 || out[0]).url
}

function parseFeed(feed) {
  const p = feed.photo || {}
  const a = feed.author || {}
  const videoUrl = pickVideoUrl(p)
  const imgs = Array.isArray(p.photoUrls)
    ? p.photoUrls.map((u) => (typeof u === 'string' ? u : u && u.url)).filter(Boolean)
    : []
  const isAlbum = !videoUrl && imgs.length > 0
  return {
    id: p.id,
    caption: (p.caption || '').replace(/\s+/g, ' ').trim(),
    authorId: a.id || '',
    authorName: a.name || '',
    authorAvatar: a.headerUrl || '',
    durationMs: p.duration || 0,
    publishedAt: p.timestamp || 0,
    coverUrl: p.coverUrl || imgs[0] || '',
    videoUrl,
    images: isAlbum ? imgs : [],
    kind: isAlbum ? 'album' : 'video',
    tags: (feed.tags || []).map((t) => t.name).filter(Boolean),
    likeCount: p.likeCount || 0,
    viewCount: p.viewCount || 0,
    collectCount: p.collectCount || 0,
    ...(typeof p.commentCount === 'number' && Number.isFinite(p.commentCount) && p.commentCount >= 0
      ? { commentCount: Math.trunc(p.commentCount) }
      : {}),
    expTag: p.expTag || '',
    liked: p.liked !== false,
    collectedAt: Date.now()
  }
}

module.exports = { parseFeed, pickVideoUrl }
