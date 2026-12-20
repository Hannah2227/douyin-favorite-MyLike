// 运行记录：把引擎的原始事件翻译成抖音版 RuntimeEvent 形状
// 渲染层（RuntimeHistory）会做 new Date(event.time).toISOString()，
// time 缺失或不是数字会直接抛 RangeError，React 没有错误边界，
// 整棵树会被卸载——表现就是「点连接与任务整窗空白」。所以这里的形状必须严格。
const { randomUUID } = require('node:crypto')

const MESSAGE_MAX = 600
const DEFAULT_LIMIT = 300
// 同样的异常会连续刷屏（风控、签名过期），短时间内重复的直接丢弃
const DUPLICATE_WINDOW_MS = 10000

function clip(text, max = MESSAGE_MAX) {
  const value = String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
  return value.length > max ? value.slice(0, max - 1) + '…' : value
}

function feedOf(event) {
  const feed = event && event.feed === 'favorites' ? 'favorites' : 'likes'
  return { feed, label: feed === 'favorites' ? '收藏' : '喜欢' }
}

// 返回 null 表示这条事件不进运行记录（纯进度噪音或未知类型）
function translate(event) {
  if (!event || typeof event.type !== 'string') return null
  const { feed, label } = feedOf(event)
  switch (event.type) {
    case 'login-required':
      return {
        kind: 'auth',
        code: 'LOGIN_PENDING',
        message: '需要登录：请在弹出的快手窗口扫码，登录后自动继续'
      }
    case 'login-ok':
      return { kind: 'auth', code: 'LOGIN_OK', message: '登录成功，可以继续采集' }
    case 'signature-ready':
      return {
        kind: 'request',
        operation: 'self',
        responseType: 'json',
        message: `已取得接口签名：${event.apiPath || '快手接口'}`
      }
    case 'signature-retry':
      return {
        kind: 'request',
        operation: 'self',
        responseType: 'api-error',
        code: 'SIGNATURE_RETRY',
        message: `签名失效，正在第 ${Number(event.attempt) || 1} 次重试`
      }
    case 'signature-expired':
      return {
        kind: 'request',
        operation: 'self',
        responseType: 'api-error',
        code: 'SIGNATURE_EXPIRED',
        message: `签名已过期，第 ${Number(event.refresh) || 1} 次刷新后重试同一断点`
      }
    case 'collect-start':
      return { kind: 'task', operation: feed, message: `开始采集${label}：${event.profile || ''}` }
    case 'collect-progress':
      return {
        kind: 'request',
        operation: feed,
        responseType: 'list',
        count: Number(event.got) || 0,
        durationMs: Math.max(0, Math.round((Number(event.elapsedSec) || 0) * 1000)),
        message: `第 ${Number(event.pageNo) || 0} 页返回 ${Number(event.got) || 0} 条，累计 ${Number(event.total) || 0} 条`
      }
    case 'collect-done': {
      const total = Number(event.total) || 0
      const pages = Number(event.pageNo) || 0
      const added = Number(event.added) || 0
      if (event.reason === 'end-of-list') {
        return {
          kind: 'task',
          operation: feed,
          code: 'END_CONFIRMED',
          count: total,
          message: `正常完成，已到${label}列表末尾：${total} 条 / ${pages} 页`
        }
      }
      if (event.reason === 'incremental-complete') {
        return {
          kind: 'task',
          operation: feed,
          count: added,
          message: `增量更新完成，已追上上次位置：新增 ${added} 条，共 ${total} 条`
        }
      }
      return { kind: 'task', operation: feed, count: total, message: `采集结束：${total} 条 / ${pages} 页` }
    }
    case 'collect-stopped':
      return {
        kind: 'task',
        operation: feed,
        code: 'CANCELLED',
        message: `已停止采集：第 ${Number(event.pageNo) || 0} 页，累计 ${Number(event.total) || 0} 条`
      }
    case 'collect-error':
      return {
        kind: 'request',
        operation: feed,
        responseType: 'api-error',
        code: 'COLLECT_FAILED',
        message:
          event.reason === 'parse-failed'
            ? `返回内容无法解析为 JSON：${event.raw || '（空）'}`
            : `接口返回异常结果码：${event.result}`
      }
    case 'risk-control':
      return {
        kind: 'engine',
        responseType: 'api-error',
        code: 'RISK_CONTROL',
        message: `触发平台风控，暂停 30 秒后重试第 ${Number(event.pageNo) || 0} 页`
      }
    case 'session-expired':
      return {
        kind: 'auth',
        code: 'SESSION_EXPIRED',
        message: `登录状态失效，正在重新登录后重试第 ${Number(event.pageNo) || 0} 页`
      }
    case 'unlike-prefetch':
      return {
        kind: 'request',
        operation: 'unlike',
        message:
          event.step === 'toggle'
            ? `预取取消点赞接口：已打开详情并记录请求${event.captured ? '（成功）' : '（未捕获）'}`
            : `预取取消点赞接口：打开作品详情${event.opened ? '成功' : '失败'}`
      }
    default:
      return null
  }
}

class RuntimeLog {
  constructor(limit = DEFAULT_LIMIT) {
    this.limit = limit
    this.items = []
  }

  // 引擎事件 { type, ...payload, at } → RuntimeEvent，返回写入的记录（被丢弃时返回 null）
  push(event) {
    const fields = translate(event)
    if (!fields) return null
    const at = Number(event && event.at)
    const time = Number.isFinite(at) && at > 0 ? Math.floor(at) : Date.now()
    const message = clip(fields.message)
    const previous = this.items[this.items.length - 1]
    if (
      previous &&
      previous.message === message &&
      previous.code === fields.code &&
      time - previous.time >= 0 &&
      time - previous.time < DUPLICATE_WINDOW_MS
    ) {
      previous.time = time
      return null
    }
    const record = { id: randomUUID(), time, kind: fields.kind, message }
    if (fields.operation) record.operation = clip(fields.operation, 40)
    if (fields.responseType) record.responseType = clip(fields.responseType, 40)
    if (Number.isInteger(fields.status)) record.status = fields.status
    if (fields.code) record.code = clip(fields.code, 60)
    if (Number.isFinite(fields.durationMs)) record.durationMs = Math.max(0, Math.round(fields.durationMs))
    if (Number.isFinite(fields.count)) record.count = Math.max(0, Math.round(fields.count))
    this.items.push(record)
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit)
    return record
  }

  list() {
    return this.items.slice()
  }

  clear() {
    this.items = []
  }
}

module.exports = { RuntimeLog, translate, clip, DUPLICATE_WINDOW_MS, DEFAULT_LIMIT, MESSAGE_MAX }
