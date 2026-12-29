import type { BrowserWindow } from 'electron'
import type { z } from 'zod'
import type { commands, QueueState } from '../shared/contracts'
import { COVER_CHANGED } from '../shared/channels'
import type { Database } from './storage/client'
import type { DouyinEngine } from './douyin/engine'
import { parseCommentPage, parseMedia } from './douyin/parse'
import { AppError } from './errors'

export class PlaybackRequests {
  private mediaEpoch = 0
  private activeComments: { queueId: string; revision: number; cancelled: boolean } | null = null
  private activeMedia: {
    accountId: string
    workId: string
    queueId: string | null
    cancelled: boolean
  } | null = null

  constructor(
    private readonly database: Database,
    private readonly engine: DouyinEngine,
    private readonly run: <T>(accountId: string, operation: (check: () => void) => Promise<T>) => Promise<T>,
    private readonly identity: (accountId: string, check: () => void) => Promise<unknown>,
    private readonly parent: () => BrowserWindow | null
  ) {}
  queueChanged(command: string, result: QueueState) {
    if (['queueCreate', 'queueDismiss'].includes(command)) this.mediaEpoch++
    const comments = this.activeComments
    if (
      comments &&
      (comments.queueId !== result.queueId ||
        comments.revision !== result.revision ||
        command === 'queueDismiss')
    ) {
      comments.cancelled = true
      this.engine.cancel()
    }
    const active = this.activeMedia
    // A prefetched next item becomes the current item when advancing.
    // Keep that read alive; unrelated targets still cancel immediately.
    if (
      active &&
      !(
        active.accountId === result.accountId &&
        active.queueId === result.queueId &&
        active.workId === result.work.id &&
        !result.completed
      )
    ) {
      active.cancelled = true
      this.engine.cancel()
    }
  }
  cancel() {
    this.mediaEpoch++
    if (this.activeComments) this.activeComments.cancelled = true
    if (this.activeMedia || this.activeComments) this.engine.cancel()
  }
  media(input: z.infer<typeof commands.media>) {
    const epoch = this.mediaEpoch
    const request = {
      accountId: input.accountId,
      workId: input.workId,
      queueId: input.playback?.queueId ?? null,
      cancelled: false
    }
    return this.run(input.accountId, async (check) => {
      const guard = () => {
        check()
        if (epoch !== this.mediaEpoch || request.cancelled)
          throw new AppError('CANCELLED', '已切换播放目标，旧取链已取消。')
      }
      guard()
      const validateQueue = async () => {
        if (!input.playback) return
        const queue = await this.database.call('queueState', { accountId: input.accountId })
        if (
          !queue ||
          queue.queueId !== input.playback.queueId ||
          !(
            (queue.revision === input.playback.revision &&
              [queue.work.id, queue.next?.id].includes(input.workId)) ||
            (queue.revision > input.playback.revision && queue.work.id === input.workId && !queue.completed)
          )
        )
          throw new AppError('QUEUE_CHANGED', '播放目标已变化，旧取链已丢弃。')
      }
      await validateQueue()
      guard()
      this.activeMedia = request
      try {
        await this.identity(input.accountId, guard)
        guard()
        const media = parseMedia(
          await this.engine.request(input.accountId, 'detail', {
            aweme_id: input.workId,
            publish_video_strategy_type: '2',
            pc_client_type: '1'
          })
        )
        guard()
        if (media.work.id !== input.workId)
          throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
        await validateQueue()
        guard()
        if (media.work.coverUrl) {
          try {
            const cover = await this.database.call('workCover', {
              accountId: input.accountId,
              workId: input.workId,
              coverUrl: media.work.coverUrl
            })
            if (cover.updated && cover.url) {
              const win = this.parent()
              if (win && !win.isDestroyed())
                win.webContents.send(COVER_CHANGED, {
                  accountId: input.accountId,
                  workId: input.workId,
                  coverUrl: cover.url
                })
            }
          } catch {
            console.error('[MyLike] Cover metadata could not be updated.')
          }
          guard()
        }
        return media
      } finally {
        this.activeMedia = null
      }
    })
  }

  comments(input: z.infer<typeof commands.comments>) {
    const { accountId, workId, queueId, revision, commentId, cursor } = input
    const operation = commentId ? 'commentReplies' : 'comments'
    return this.run(accountId, async (check) => {
      const request = { queueId, revision, cancelled: false }
      const assertScope = async () => {
        const queue = await this.database.call('queueState', { accountId })
        check()
        if (
          request.cancelled ||
          !queue ||
          queue.queueId !== queueId ||
          queue.revision !== revision ||
          queue.work.id !== workId
        )
          throw new AppError('QUEUE_CHANGED', '作品已切换，请重新打开评论。')
      }
      await assertScope()
      this.engine.assertAvailable(accountId, operation)
      this.activeComments = request
      try {
        await this.identity(accountId, check)
        await assertScope()
        const parameters: Record<string, string> = { cursor, count: '20', item_type: '0' }
        if (commentId) {
          parameters.item_id = workId
          parameters.comment_id = commentId
        } else
          Object.assign(parameters, {
            aweme_id: workId,
            insert_ids: '',
            whale_cut_token: '',
            cut_version: '1',
            rcFT: ''
          })
        const data = await this.engine.request(accountId, operation, parameters)
        await assertScope()
        return parseCommentPage(data, workId, cursor)
      } finally {
        this.activeComments = null
      }
    })
  }
}
