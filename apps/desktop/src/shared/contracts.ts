import type { HealthSnapshot } from './health'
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

import {
  MAX_BATCH_SIZE,
  MIN_LIBRARY_YEAR,
  MAX_LIBRARY_YEAR,
  idSchema,
  workIdSchema,
  filterSchema
} from './library-schema'
export { MAX_BATCH_SIZE, MIN_LIBRARY_YEAR, MAX_LIBRARY_YEAR, idSchema, workIdSchema, filterSchema }
export type MobileLibrarySource = 'likes' | 'favorites'
const batchSchema = z.object({
  token: idSchema,
  excludeIds: z.array(workIdSchema),
  count: z.number().int().positive()
})
export type BatchSelection = z.infer<typeof batchSchema>
const targets = { workIds: z.array(workIdSchema), selection: batchSchema.optional() }
const validTargets = ({ workIds, selection }: { workIds: string[]; selection?: BatchSelection }) =>
  selection ? workIds.length === 0 : workIds.length > 0
export const querySchema = filterSchema.extend({
  selectionToken: idSchema.optional(),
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
  z.object({
    type: z.literal('selection'),
    source: z.enum(['likes', 'favorites', 'local']),
    selection: batchSchema
  }),
  z.object({ type: z.literal('filter'), filter: filterSchema.omit({ accountId: true }) }),
  z.object({
    type: z.literal('ids'),
    source: z.enum(['likes', 'favorites', 'local']).optional(),
    ids: z.array(workIdSchema).min(1),
    sort: z.enum(['published', 'collected', 'liked', 'watched']).default('published')
  })
])
const publicationMonthSchema = z
  .number()
  .int()
  .min(MIN_LIBRARY_YEAR * 100 + 1)
  .max(MAX_LIBRARY_YEAR * 100 + 12)
  .refine((value) => value % 100 >= 1 && value % 100 <= 12)
const queueScopeSchema = z.object({
  accountId: idSchema,
  source: queueSourceSchema,
  excludeWatched: z.boolean().optional()
})

export const commands = {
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
  collectionStart: z.object({
    accountId: idSchema,
    mode: z.enum(['update', 'incremental', 'recheck', 'like-order'])
  }),
  runtimeEvents: z.object({ accountId: idSchema }),
  favoritesStart: z.object({ accountId: idSchema, mode: z.enum(['sync', 'update']).optional() }),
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
  selectionStart: filterSchema.extend({ total: z.number().int().nonnegative() }),
  selectionEnd: z.object({ accountId: idSchema, token: idSchema }),
  matchingIds: filterSchema.extend(targets).refine(validTargets),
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
  localAdd: z
    .object({
      accountId: idSchema,
      ...targets,
      folderIds: z.array(workIdSchema),
      newFolder: z.string().trim().max(40).optional(),
      editFolders: z.boolean().optional()
    })
    .refine(validTargets),
  localTransfer: z
    .object({
      accountId: idSchema,
      mode: z.enum(['move', 'copy']),
      fromFolderId: workIdSchema,
      toFolderId: workIdSchema,
      ...targets
    })
    .refine(validTargets),
  localRemove: z
    .object({
      accountId: idSchema,
      ...targets,
      folderId: workIdSchema.nullable().optional(),
      folderIds: z.array(workIdSchema).min(1).optional()
    })
    .refine(validTargets)
    .refine((v) => !v.folderIds || (!v.folderId && !v.selection && v.workIds.length === 1)),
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
    replace: z
      .object({
        queueId: idSchema,
        revision: z.number().int().nonnegative(),
        updatedAt: z.number().int().nonnegative()
      })
      .optional(),
    mode: z.enum(['sequence', 'shuffle']),
    startWorkId: workIdSchema.optional(),
    startIndex: z.number().int().min(0).optional(),
    monthRange: z
      .object({ from: publicationMonthSchema, to: publicationMonthSchema })
      .refine(({ from, to }) => from <= to)
      .optional()
  }),
  queueResume: z.object({ accountId: idSchema, queueId: idSchema }),
  queueMove: z.object({
    accountId: idSchema,
    queueId: idSchema,
    target: z.union([z.enum(['next', 'previous']), z.number().int().min(0)])
  }),
  queueProgress: playbackScopeSchema.extend({
    position: playbackPositionSchema,
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
  }),
  queueEnd: playbackScopeSchema.extend({ advance: z.boolean(), position: playbackPositionSchema }),
  queueWatched: playbackScopeSchema.extend({ workId: workIdSchema }),
  queueReplay: playbackScopeSchema,
  queueDismiss: playbackScopeSchema,
  cancelMedia: playbackScopeSchema,
  queueItems: z.object({
    accountId: idSchema,
    queueId: idSchema,
    offset: z.number().int().min(0),
    limit: z.number().int().min(1).max(100).default(50)
  }),
  playbackPreferences: z.object({ preferences: playbackPreferencesSchema }),
  appPreferences: z.object({ preferences: appPreferencesPatchSchema }),
  copyDiagnostics: z.object({}),
  openWorkLink: z.object({ workId: workIdSchema }),
  copyWorkLink: z.object({ workId: workIdSchema }),
  openReleases: z.object({}),
  dataInfo: z.object({ accountId: idSchema.nullable() }),
  moveDataFolder: z.object({}),
  clearCache: z.strictObject({}),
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
  condition: string
  total: number
  months: { key: number; count: number }[]
}
export interface QueueState extends PlaybackScope {
  source?: 'likes' | 'favorites' | 'all' | 'local'
  trackWatched?: boolean
  mode: 'sequence' | 'shuffle'
  index: number
  total: number
  position: PlaybackPosition
  completed: boolean
  work: Work
  next: Work | null
}
export type ResumePoint = PlaybackScope & {
  mode: QueueState['mode']
  slot: number | null
  condition: string | null
  updatedAt: number
  slide: number
  mediaType: Work['mediaType']
  title: string
  author: string
  coverUrl: string | null
  index: number
  total: number
  seconds: number
}
export type ResumePoints = Partial<Record<NonNullable<QueueState['source']>, ResumePoint[]>>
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
  mode: 'update' | 'full' | 'incremental' | 'recheck'
  phase: 'head' | 'backfill'
  status: 'running' | 'paused' | 'stopped' | 'completed'
  cursor: string
  backfillCursor: string | null
  tailCursor?: string | null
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
  unlikeUnknown: number
  libraryRevision: number
  playback: QueueState | null
  resumePoints: ResumePoints
  watchedRevision: number
  excludeWatched: boolean
  watchedFolderId: string | null
  watchedTitle: string | null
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
  exportMobileLibrary: { count: number; filePath: string; bytes: number } | null
  appPreferences: AppPreferences
  copyDiagnostics: null
  openWorkLink: null
  copyWorkLink: null
  openReleases: null
  favoritesStart: FavoritesTask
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
  runtimeEvents: RuntimeEvent[]
  collectionStart: CollectionTask
  collectionControl: CollectionTask
  stopRequest: null
  query: LibraryPage
  libraryOverview: LibraryOverview
  selectionStart: string
  selectionEnd: null
  matchingIds: string[]
  localFolders: { id: string; title: string; count: number; included: boolean; watched?: boolean }[]
  localStatus: { inLibrary: boolean }
  localFolderChange: null
  localAdd: { count: number }
  localTransfer: { count: number; added: number }
  localRemove: { removed: number; inLibrary?: boolean }
  unlikeStart: UnlikeTask
  unlikeControl: UnlikeTask
  unlikeItems: { items: UnlikeItem[]; total: number }
  unlikeHistory: UnlikeTask[]
  unlikeVerify: UnlikeTask
  queueWatched: boolean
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
  dataInfo: DataInfo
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
export type SmallAction =
  'dragStart' | 'dragMove' | 'dragEnd' | 'showControls' | 'hideControls' | 'enter' | 'leave' | 'pin' | 'unpin'
export type SmallState = { active: boolean; pinned: boolean }
export interface DesktopAPI {
  smallWindow(action: SmallAction): Promise<Result<SmallState>>
  onSmallChanged(callback: (value: SmallState) => void): () => void
  invoke<K extends Command>(command: K, input: z.input<(typeof commands)[K]>): Promise<Result<Outputs[K]>>
  onCoverChanged(
    callback: (cover: { accountId: string; workId: string; coverUrl: string }) => void
  ): () => void
  onChanged(callback: () => void): () => void
  onBeforeQuit(callback: () => Promise<void>): () => void
}
