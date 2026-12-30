import type { HealthSnapshot } from './health'
import type { PlatformId } from './platform'
import { z } from 'zod'
import type { RuntimeEvent } from './runtime-events'
import type { RecoveryState } from './recovery-state'
import {
  appPreferencesPatchSchema,
  playbackPreferencesSchema,
  themeSchema,
  type AppPreferences,
  type Theme
} from './preferences'
export { playbackPreferencesSchema, shortcutKeys } from './preferences'

export const MAX_BATCH_SIZE = 100
export const MIN_LIBRARY_YEAR = 2000
export const MAX_LIBRARY_YEAR = 2200
export const idSchema = z.string().uuid()
export const workIdSchema = z.string().regex(/^\d{1,30}$/)
export type MobileLibrarySource = 'likes' | 'favorites'
export type SortOrder = 'asc' | 'desc'
export const filterSchema = z.object({
  accountId: idSchema,
  search: z.string().max(200).default(''),
  pastPublicationBeforeYear: z.number().int().min(MIN_LIBRARY_YEAR).max(MAX_LIBRARY_YEAR).optional(),
  author: z.string().min(1).max(500).optional(),
  mediaType: z.enum(['all', 'video', 'gallery']).default('all'),
  year: z
    .union([z.number().int().min(MIN_LIBRARY_YEAR).max(MAX_LIBRARY_YEAR), z.literal('unknown')])
    .nullable()
    .default(null),
  month: z.number().int().min(1).max(12).nullable().default(null),
  sort: z
    .enum(['published', 'collected', 'liked', 'likeCount', 'commentCount', 'collectCount'])
    .default('published'),
  /** 排序方向：默认 desc（数值从大到小 / 时间从新到旧，界面显示「正序」）；asc 为相反顺序（界面显示「倒序」）。缺失计数始终排在最后 */
  order: z.enum(['asc', 'desc']).optional(),
  source: z.enum(['likes', 'favorites', 'all', 'local']).optional(),
  folderId: workIdSchema.nullable().optional()
})
export const querySchema = filterSchema.extend({
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(120).default(60)
})
export const playbackScopeSchema = z.object({
  accountId: idSchema,
  queueId: idSchema,
  revision: z.number().int().min(0)
})
export const playbackPositionSchema = z.object({
  seconds: z.number().finite().min(0).max(86400),
  slide: z.number().int().min(0).max(1000),
  musicSeconds: z.number().finite().min(0).max(86400)
})
const queueSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('filter'), filter: filterSchema.omit({ accountId: true }) }),
  z.object({
    type: z.literal('ids'),
    source: z.enum(['likes', 'favorites', 'local']).optional(),
    ids: z.array(workIdSchema).min(1).max(100000),
    sort: z
      .enum(['published', 'collected', 'liked', 'likeCount', 'commentCount', 'collectCount'])
      .default('published'),
    order: z.enum(['asc', 'desc']).optional()
  })
])
const publicationMonthSchema = z
  .number()
  .int()
  .min(MIN_LIBRARY_YEAR * 100 + 1)
  .max(MAX_LIBRARY_YEAR * 100 + 12)
  .refine((value) => value % 100 >= 1 && value % 100 <= 12)
const queueScopeSchema = z.object({ accountId: idSchema, source: queueSourceSchema })

export const commands = {
  /** 切换当前平台：抖音 / 快手（由统一主进程分发，不属于任何单一平台的数据面） */
  platformSwitch: z.object({ platform: z.enum(['douyin', 'kuaishou']) }),
  snapshot: z.object({}),
  exportMobileLibrary: z.object({ accountId: idSchema, source: z.enum(['likes', 'favorites']).optional() }),
  checkHealth: z.object({ accountId: idSchema }),
  collectionAction: z.object({
    accountId: idSchema,
    source: z.enum(['likes', 'favorites']),
    action: z.enum(['top', 'down', 'stop'])
  }),
  createAccount: z.object({ name: z.string().trim().min(1).max(40) }),
  switchAccount: z.object({ accountId: idSchema }),
  renameAccount: z.object({ accountId: idSchema, name: z.string().trim().min(1).max(40) }),
  logoutAccount: z.object({ accountId: idSchema }),
  removeAccount: z.object({ accountId: idSchema }),
  login: z.object({ accountId: idSchema }),
  probe: z.object({ accountId: idSchema }),
  releaseEngine: z.object({}),
  collectPage: z.object({ accountId: idSchema, continue: z.boolean() }),
  collectionStart: z.object({
    accountId: idSchema,
    mode: z.enum(['update', 'incremental', 'recheck', 'like-order', 'refresh', 'history'])
  }),
  runtimeEvents: z.object({ accountId: idSchema }),
  favoritesStart: z.object({ accountId: idSchema, mode: z.enum(['sync', 'update']).optional() }),
  favoritesProbe: z.object({ accountId: idSchema }),
  favoritesControl: z.object({
    accountId: idSchema,
    taskId: idSchema,
    action: z.enum(['pause', 'resume', 'stop']),
    mode: z.enum(['sync', 'update']).optional()
  }),
  favoriteFolders: z.object({ accountId: idSchema }),
  favoriteStatus: z.object({ accountId: idSchema, workId: workIdSchema }),
  likeCurrent: playbackScopeSchema.extend({ workId: workIdSchema }),
  favoriteEditor: playbackScopeSchema.extend({ workId: workIdSchema }),
  favoriteSave: z.object({
    accountId: idSchema,
    token: idSchema,
    folderIds: z
      .array(workIdSchema)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length)
  }),
  favoriteCreateFolder: z.object({
    accountId: idSchema,
    token: idSchema,
    name: z.string().trim().min(1).max(30),
    private: z.boolean()
  }),
  collectionControl: z.object({
    accountId: idSchema,
    taskId: idSchema,
    action: z.enum(['pause', 'resume', 'stop'])
  }),
  stopRequest: z.object({}),
  query: querySchema,
  libraryOverview: z.object({ accountId: idSchema }),
  matchingIds: filterSchema.extend({
    excludeIds: z.array(workIdSchema).optional(),
    selectedIds: z.array(workIdSchema).optional()
  }),
  localFolders: z.object({ accountId: idSchema, workId: workIdSchema.optional() }),
  localStatus: z.object({ accountId: idSchema, workId: workIdSchema }),
  localFolderChange: z.discriminatedUnion('action', [
    z.object({ accountId: idSchema, action: z.literal('create'), name: z.string().trim().min(1).max(40) }),
    z.object({
      accountId: idSchema,
      action: z.literal('rename'),
      folderId: workIdSchema,
      name: z.string().trim().min(1).max(40)
    }),
    z.object({ accountId: idSchema, action: z.literal('delete'), folderId: workIdSchema })
  ]),
  localAdd: z.object({
    accountId: idSchema,
    workIds: z.array(workIdSchema).min(1),
    folderIds: z.array(workIdSchema),
    newFolder: z.string().trim().max(40).optional(),
    editFolders: z.boolean().optional()
  }),
  localTransfer: z.object({
    accountId: idSchema,
    mode: z.enum(['move', 'copy']),
    fromFolderId: workIdSchema,
    toFolderId: workIdSchema,
    workIds: z.array(workIdSchema).min(1)
  }),
  localRemove: z.object({
    accountId: idSchema,
    workIds: z.array(workIdSchema).min(1),
    folderId: workIdSchema.nullable().optional()
  }),
  deleteLocal: z.object({ accountId: idSchema, workIds: z.array(workIdSchema).min(1).max(100000) }),
  unlikeStart: z.object({
    accountId: idSchema,
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE),
    source: z.enum(['likes', 'favorites']).default('likes'),
    mode: z.enum(['single', 'batch']),
    playback: playbackScopeSchema.omit({ accountId: true }).optional()
  }),
  unlikeControl: z.object({ accountId: idSchema, taskId: idSchema, action: z.enum(['resume', 'stop']) }),
  unlikeItems: z.object({
    accountId: idSchema,
    taskId: idSchema,
    offset: z.number().int().min(0).max(1000),
    limit: z.number().int().min(1).max(100).default(50),
    issuesOnly: z.boolean().optional()
  }),
  unlikeHistory: z.object({ accountId: idSchema }),
  unlikeVerify: z.object({ accountId: idSchema, taskId: idSchema, workId: workIdSchema }),
  queueMonths: queueScopeSchema,
  queueCreate: queueScopeSchema.extend({
    mode: z.enum(['sequence', 'shuffle']),
    startWorkId: workIdSchema.optional(),
    monthRange: z
      .object({ from: publicationMonthSchema, to: publicationMonthSchema })
      .refine(({ from, to }) => from <= to)
      .optional()
  }),
  queueResume: z.object({ accountId: idSchema, queueId: idSchema }),
  queueMove: z.object({
    accountId: idSchema,
    queueId: idSchema,
    target: z.union([z.enum(['next', 'previous']), z.number().int().min(0).max(99999)])
  }),
  queueProgress: playbackScopeSchema.extend({
    position: playbackPositionSchema,
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
  }),
  queueEnd: playbackScopeSchema.extend({ advance: z.boolean(), position: playbackPositionSchema }),
  queueReplay: playbackScopeSchema,
  queueDismiss: playbackScopeSchema,
  cancelMedia: playbackScopeSchema,
  queueItems: z.object({
    accountId: idSchema,
    queueId: idSchema,
    offset: z.number().int().min(0).max(100000),
    limit: z.number().int().min(1).max(100).default(50)
  }),
  playbackPreferences: z.object({ preferences: playbackPreferencesSchema }),
  appPreferences: z.object({ preferences: appPreferencesPatchSchema }),
  checkDatabase: z.object({}),
  copyDiagnostics: z.object({}),
  copyWorkLink: z.object({ workId: workIdSchema }),
  openReleases: z.object({}),
  backup: z.object({}),
  dataInfo: z.object({ accountId: idSchema.nullable() }),
  openDataFolder: z.object({ target: z.enum(['data', 'backups']) }),
  moveDataFolder: z.object({}),
  clearCache: z.object({ accountId: idSchema }),
  media: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    playback: z.object({ queueId: idSchema, revision: z.number().int().min(0) }).optional()
  }),
  comments: playbackScopeSchema.extend({
    workId: workIdSchema,
    commentId: workIdSchema.optional(),
    cursor: workIdSchema.default('0')
  }),
  theme: z.object({ theme: themeSchema }),
  windowPresentation: z.object({ player: z.boolean() }),
  openProject: z.object({}),
  diagnostics: z.object({})
}
export type Command = keyof typeof commands
export type LocalFolderChange = z.infer<typeof commands.localFolderChange>
export type LocalTransfer = z.infer<typeof commands.localTransfer>
export type Query = z.infer<typeof querySchema>
export type Filter = z.infer<typeof filterSchema>
export type PlaybackPreferences = z.infer<typeof playbackPreferencesSchema>
export type PlaybackPosition = z.infer<typeof playbackPositionSchema>
export type PlaybackScope = z.infer<typeof playbackScopeSchema>
export type QueueCreate = z.infer<typeof commands.queueCreate>
export interface QueueMonths {
  total: number
  months: { key: number; count: number }[]
}
export interface QueueState extends PlaybackScope {
  source?: 'likes' | 'favorites' | 'all' | 'local'
  mode: 'sequence' | 'shuffle'
  index: number
  total: number
  position: PlaybackPosition
  completed: boolean
  work: Work
  next: Work | null
}
export interface Account {
  id: string
  name: string
  remoteId: string | null
  nickname: string | null
  avatarUrl: string | null
  createdAt: number
  lastVerifiedAt: number | null
}
export interface Work {
  id: string
  title: string
  author: string
  publishedAt: number
  coverUrl: string | null
  mediaType: 'video' | 'gallery'
  isLive: boolean
  /** 点赞数（抖音取 statistics.digg_count；快手取 photo.likeCount）。未采集到或平台未返回时不出现 */
  likeCount?: number
  /** 评论数（抖音取 statistics.comment_count；快手点赞列表暂不返回该字段） */
  commentCount?: number
  /** 收藏数（抖音取 statistics.collect_count；快手取 photo.collectCount） */
  collectCount?: number
}
export interface Media {
  work: Work
  liked: boolean | null
  collected: boolean | null
  videos: string[]
  images: { url: string; liveUrl: string | null }[]
  music: string | null
}
export interface LibraryPage {
  items: Work[]
  total: number
  years: number[]
  yearsUnavailable?: boolean
  unrankedLikes?: number
  /** 当前筛选与排序指标下缺少该互动计数的作品总数（仅计数排序时返回） */
  missingMetrics?: number
}
export interface LibraryOverview {
  metadataBytes: number
  accountId: string
  total: number
  videos: number
  galleries: number
  live: number
  likes: number
  favorites: number
  overlap: number
  folders: number
  years: { year: number | null; count: number }[]
  months: { year: number; month: number; count: number }[]
  authors: { nickname: string; count: number }[]
  anniversary: {
    search: string
    beforeYear: number
    items: Pick<Work, 'id' | 'title' | 'publishedAt' | 'coverUrl' | 'mediaType' | 'isLive'>[]
  }
}
export type EngineStatus = 'stopped' | 'starting' | 'ready' | 'visible' | 'failed'
export interface CollectionTask {
  id: string
  accountId: string
  mode: 'update' | 'full' | 'order' | 'incremental' | 'recheck' | 'refresh' | 'history'
  phase: 'head' | 'backfill'
  status: 'running' | 'paused' | 'stopped' | 'completed'
  cursor: string
  backfillCursor: string | null
  tailCursor?: string | null
  /** order/full 任务快照附带：当前未补齐点赞顺序的作品数 */
  unrankedLikes?: number
  /** 刷新互动数据（refresh）任务快照附带：待处理总数 / 剩余未处理数 / 已跳过数 */
  refreshTotal?: number
  refreshRemaining?: number
  refreshSkipped?: number
  pages: number
  received: number
  added: number
  reason: string | null
  errorCode: string | null
  updatedAt: number
}
export interface UnlikeTask {
  id: string
  accountId: string
  source: 'likes' | 'favorites'
  mode: 'single' | 'batch'
  remoteId: string
  status: 'running' | 'paused' | 'stopped' | 'completed'
  reason: string | null
  errorCode: string | null
  createdAt: number
  updatedAt: number
  total: number
  pending: number
  inflight: number
  success: number
  failed: number
  unknown: number
}
export interface UnlikeItem {
  position: number
  workId: string
  title: string
  status: 'pending' | 'inflight' | 'success' | 'failed' | 'unknown'
  reason: string | null
  errorCode: string | null
}
export interface Snapshot {
  /** 快手：尚未尝试获取评论数的条目数量（0 表示已全部处理，隐藏获取入口） */
  metricsPending?: number
  /** 快手：最近一次获取评论数失败的原因（成功或未开始时为 null） */
  metricsError?: string | null
  /** 当前激活的平台（由统一主进程在返回前补齐） */
  platform: PlatformId
  health?: HealthSnapshot | null
  recovery?: RecoveryState[]
  accessChecks?: { accountId: string; operation: string; at: number }[]
  favorites: FavoritesTask | null
  favoritesUpdate?: FavoritesTask | null
  favoritesActivity: 'requesting' | 'waiting' | 'recycling' | 'confirming' | 'cooling' | 'probing' | null
  accounts: Account[]
  activeAccountId: string | null
  theme: Theme
  engine: { status: EngineStatus; accountId: string | null }
  authentication: {
    accountId: string
    kind: 'login' | 'verification'
    status: 'waiting' | 'checking' | 'failed'
    code?: string | null
    retryAt?: number
    message: string
  } | null
  busy: boolean
  collection: CollectionTask | null
  collectionActivity: 'requesting' | 'waiting' | 'recycling' | 'confirming' | 'cooling' | 'probing' | null
  unlike: UnlikeTask | null
  libraryRevision: number
  playback: QueueState | null
  playbackPreferences: PlaybackPreferences
  appPreferences: AppPreferences
  version: string
}
export interface PageResult {
  received: number
  added: number
  hasMore: boolean
  cursor: string
}
export interface Diagnostics {
  electron: string
  chromium: string
  node: string
  sqlite: string
  packaged: boolean
  processes: { type: string; memoryMB: number }[]
}
export interface DataInfo {
  folder: string
  warning?: string
  metadataBytes: number
  backupsBytes: number
  backupsCount: number
}
export type CommentMediaSource = { url: string; type: 'image' | 'video' }
export interface WorkComment {
  id: string
  text: string
  author: string
  avatarUrl: string | null
  attachments: CommentMediaSource[][]
  publishedAt: number | null
  likes: number
  replies: number
}
export interface CommentPage {
  items: WorkComment[]
  nextCursor: string | null
}
export interface FavoriteFolder {
  id: string
  title: string
  remoteCount: number
  localCount: number
  private?: boolean
  coverUrl?: string | null
}
export interface FavoriteEditor {
  token: string
  accountId: string
  workId: string
  collected: boolean
  localCount: number
  folders: FavoriteFolder[]
}
export interface FavoritesTask {
  id: string
  accountId: string
  stage: 'all' | 'folders' | 'folder'
  folderId: string | null
  cursor: string
  status: 'running' | 'paused' | 'stopped' | 'completed' | 'partial'
  mode?: 'sync' | 'update'
  skipped?: number
  incomplete?: number
  foldersDeferred?: number
  issues?: { folderId: string; title: string; reason: string; errorCode: string }[]
  pages: number
  received: number
  added: number
  foldersDone: number
  foldersTotal: number
  reason: string | null
  errorCode: string | null
  updatedAt: number
}
export interface Outputs {
  platformSwitch: { platform: PlatformId }
  exportMobileLibrary: { count: number; filePath: string } | null
  appPreferences: AppPreferences
  checkDatabase: { ok: boolean; checkedAt: number; issues: number }
  copyDiagnostics: null
  copyWorkLink: null
  openReleases: null
  favoritesStart: FavoritesTask
  favoritesProbe: { stage: string; count: number; skipped: number; hasMore: boolean }
  favoritesControl: FavoritesTask
  favoriteFolders: FavoriteFolder[]
  favoriteStatus: { collected: boolean }
  likeCurrent: { liked: true }
  favoriteEditor: FavoriteEditor
  favoriteSave: { collected: true; foldersAdded: number }
  favoriteCreateFolder: FavoriteFolder
  checkHealth: HealthSnapshot
  collectionAction: null
  snapshot: Snapshot
  createAccount: Account
  switchAccount: null
  renameAccount: Account
  logoutAccount: null
  removeAccount: null
  login: null
  probe: Account
  releaseEngine: null
  collectPage: PageResult
  runtimeEvents: RuntimeEvent[]
  collectionStart: CollectionTask
  collectionControl: CollectionTask
  stopRequest: null
  query: LibraryPage
  libraryOverview: LibraryOverview
  matchingIds: string[]
  localFolders: { id: string; title: string; count: number; included: boolean }[]
  localStatus: { inLibrary: boolean }
  localFolderChange: null
  localAdd: { count: number }
  localTransfer: { count: number; added: number }
  localRemove: { removed: number }
  deleteLocal: { removed: number }
  unlikeStart: UnlikeTask
  unlikeControl: UnlikeTask
  unlikeItems: { items: UnlikeItem[]; total: number }
  unlikeHistory: UnlikeTask[]
  unlikeVerify: UnlikeTask
  queueCreate: QueueState
  queueMonths: QueueMonths
  queueResume: QueueState
  queueMove: QueueState
  queueProgress: QueueState
  queueEnd: QueueState
  queueReplay: QueueState
  queueDismiss: QueueState
  cancelMedia: null
  queueItems: { items: { index: number; work: Work }[]; total: number }
  playbackPreferences: PlaybackPreferences
  backup: { fileName: string }
  dataInfo: DataInfo
  openDataFolder: null
  moveDataFolder: null
  clearCache: null
  media: Media
  comments: CommentPage
  theme: null
  windowPresentation: null
  openProject: null
  diagnostics: Diagnostics
}
export type Result<T> =
  { ok: true; data: T } | { ok: false; error: { code: string; message: string; retryAt?: number } }
export interface DesktopAPI {
  invoke<K extends Command>(command: K, input: z.input<(typeof commands)[K]>): Promise<Result<Outputs[K]>>
  onChanged(callback: () => void): () => void
  onBeforeQuit(callback: () => Promise<void>): () => void
}
