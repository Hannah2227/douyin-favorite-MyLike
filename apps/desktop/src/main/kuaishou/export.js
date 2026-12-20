// CSV / JSON 导出（纯函数，便于单测）
function csvEscape(v) {
  const s = String(v == null ? '' : v)
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

const HEADERS = [
  '作品ID',
  '标题',
  '作者',
  '作者ID',
  '发布时间',
  '时长(秒)',
  '类型',
  '点赞数',
  '观看数',
  '标签',
  '视频直链',
  '封面',
  '页面链接'
]

function toRow(i) {
  return [
    i.id,
    i.caption,
    i.authorName,
    i.authorId,
    i.publishedAt ? new Date(i.publishedAt).toISOString() : '',
    i.durationMs ? (i.durationMs / 1000).toFixed(1) : '',
    i.kind === 'album' ? '图集' : '视频',
    i.likeCount || 0,
    i.viewCount || 0,
    (i.tags || []).join(' '),
    i.videoUrl || '',
    i.coverUrl || '',
    i.id ? 'https://www.kuaishou.com/short-video/' + i.id : ''
  ]
}

function buildCsv(items) {
  const lines = [HEADERS.map(csvEscape).join(',')]
  for (const it of items) lines.push(toRow(it).map(csvEscape).join(','))
  // BOM 让 Excel 正确识别 UTF-8
  return '\ufeff' + lines.join('\r\n')
}

function buildJson(items, extra = {}) {
  return JSON.stringify(
    { exportedAt: new Date().toISOString(), count: items.length, ...extra, items },
    null,
    2
  )
}

module.exports = { buildCsv, buildJson, csvEscape, HEADERS }
