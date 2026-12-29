import type {
  BatchSelection,
  FavoritesTask,
  FavoriteFolder,
  Account,
  CollectionTask,
  Filter,
  LibraryPage,
  LibraryOverview,
  LocalFolderChange,
  LocalTransfer,
  MobileLibrarySource,
  PageResult,
  Query,
  Work,
  QueueState,
  QueueCreate,
  PlaybackScope,
  PlaybackPosition,
  PlaybackPreferences,
  Outputs,
  UnlikeTask,
  UnlikeItem
} from '../../shared/contracts'
import type { FavoritesPage } from './favorites'
import type { AppPreferences, WindowState } from '../../shared/preferences'
import type { RuntimeEvent, RuntimeEventInput } from '../../shared/runtime-events'

export interface Inputs {
  runtimeEvents: { accountId: string }
  appendRuntimeEvent: { accountId: string; event: RuntimeEventInput }
  appPreferences: { preferences?: Partial<AppPreferences> }
  windowState: { state?: WindowState; small?: boolean }
  favoritesTask: { accountId: string; mode?: 'sync' | 'update' }
  favoritesStart: { accountId: string; id: string; mode?: 'sync' | 'update' }
  favoritesDefer: {
    mode?: 'sync' | 'update'
    accountId: string
    taskId: string
    folderId: string
    requestCursor: string
    reason: string
    errorCode: string
  }
  favoritesUpdate: {
    accountId: string
    taskId: string
    status: FavoritesTask['status']
    reason: string | null
    errorCode?: string | null
    mode?: 'sync' | 'update'
  }
  favoritesSave: FavoritesPage
  favoriteFolders: { accountId: string }
  favoriteStatus: { accountId: string; workId: string }
  favoriteWriteGuard: { accountId: string; workId: string }
  likeWriteGuard: { accountId: string; workId: string }
  favoriteRememberFolder: { accountId: string; remoteId: string; folder: FavoriteFolder }
  favoriteConfirm: { accountId: string; remoteId: string; work: Work; folder?: FavoriteFolder }
  activeAccount: undefined
  appSnapshot: undefined
  accounts: undefined
  createAccount: { id: string; name: string }
  bindAccount: {
    accountId: string
    remoteId: string
    nickname: string
    avatarUrl: string | null
  }
  renameAccount: { accountId: string; name: string }
  clearAccountAuth: { accountId: string }
  removeAccount: { accountId: string }
  setting: { key: 'activeAccount' | 'theme' | 'excludeWatched'; value?: string }
  checkpoint: { accountId: string }
  collection: { accountId: string }
  startCollection: { accountId: string; id: string; mode: CollectionTask['mode'] }
  updateCollection: {
    mode?: 'update'
    accountId: string
    taskId: string
    status: CollectionTask['status']
    reason: string | null
    errorCode?: string | null
  }
  saveCollectionPage: {
    accountId: string
    taskId: string
    remoteId: string
    requestCursor: string
    checkpointCursor?: string
    traversedCursors?: string[]
    items: Work[]
    cursor: string
    hasMore: boolean
  }
  savePage: {
    accountId: string
    remoteId: string
    items: Work[]
    cursor: string
    hasMore: boolean
    preserveCheckpoint?: boolean
  }
  query: Query
  workCover: { accountId: string; workId: string; coverUrl: string }
  mobileLibraryCount: { accountId: string; source?: MobileLibrarySource }
  favoriteCount: { accountId: string }
  libraryOverview: { accountId: string }
  selectionStart: Filter & { total: number }
  selectionEnd: { accountId: string; token: string }
  matchingIds: Filter & { selection?: BatchSelection; excludeIds?: string[]; selectedIds?: string[] }
  localFolders: { accountId: string; workId?: string }
  localStatus: { accountId: string; workId: string }
  localFolderChange: LocalFolderChange
  localAdd: {
    accountId: string
    workIds: string[]
    selection?: BatchSelection
    folderIds: string[]
    newFolder?: string
    editFolders?: boolean
  }
  localTransfer: LocalTransfer
  localRemove: {
    selection?: BatchSelection
    accountId: string
    workIds: string[]
    folderId?: string | null
    folderIds?: string[]
  }
  unlikeTask: { accountId: string; taskId?: string }
  unlikeHistory: { accountId: string }
  unlikeItems: { accountId: string; taskId: string; offset: number; limit: number; issuesOnly?: boolean }
  unlikeSkip: { accountId: string; taskId: string; workId: string; reason: string }
  unlikeCreate: {
    accountId: string
    id: string
    workIds: string[]
    mode: 'single' | 'batch'
    source?: 'likes' | 'favorites'
    allowSaved?: boolean
  }
  unlikeUpdate: {
    accountId: string
    taskId: string
    status: UnlikeTask['status']
    unsentWorkId?: string
    reason: string | null
    errorCode?: string | null
  }
  unlikeNext: { accountId: string; taskId: string }
  unlikeReserve: { accountId: string; taskId: string; workId: string }
  unlikeFinish: {
    accountId: string
    taskId: string
    workId: string
    status: 'success' | 'failed' | 'unknown'
    reason: string | null
    errorCode: string | null
  }
  unlikeResolve: { accountId: string; taskId: string; workId: string; liked: boolean }
  queueState: { accountId: string }
  queueMonths: Pick<QueueCreate, 'accountId' | 'source' | 'excludeWatched'>
  queueWatched: PlaybackScope & { workId: string }
  queueCreate: QueueCreate
  queueResume: { accountId: string; queueId: string }
  queueMove: { accountId: string; queueId: string; target: 'next' | 'previous' | number }
  queueProgress: PlaybackScope & { position: PlaybackPosition; sequence: number }
  queueEnd: PlaybackScope & { position: PlaybackPosition; advance: boolean }
  queueReplay: PlaybackScope
  queueDismiss: PlaybackScope
  queueItems: { accountId: string; queueId: string; offset: number; limit: number }
  playbackPreferences: { preferences?: PlaybackPreferences }
  sqliteVersion: undefined
  close: undefined
}
export interface Replies {
  runtimeEvents: RuntimeEvent[]
  appendRuntimeEvent: null
  appPreferences: AppPreferences
  windowState: WindowState | null
  favoritesTask: FavoritesTask | null
  favoritesStart: FavoritesTask
  favoritesDefer: FavoritesTask
  favoritesUpdate: FavoritesTask
  favoritesSave: FavoritesTask
  favoriteFolders: FavoriteFolder[]
  favoriteStatus: { collected: boolean }
  favoriteWriteGuard: null
  likeWriteGuard: null
  favoriteRememberFolder: FavoriteFolder
  favoriteConfirm: null
  activeAccount: Account | null
  appSnapshot: Required<
    Pick<
      Outputs['snapshot'],
      | 'accounts'
      | 'activeAccountId'
      | 'favorites'
      | 'favoritesUpdate'
      | 'collection'
      | 'unlike'
      | 'unlikeUnknown'
      | 'playback'
      | 'resumePoints'
      | 'excludeWatched'
      | 'watchedFolderId'
      | 'watchedTitle'
      | 'playbackPreferences'
      | 'appPreferences'
    >
  > & { theme: string | null }
  accounts: Account[]
  createAccount: Account
  bindAccount: Account
  renameAccount: Account
  clearAccountAuth: null
  removeAccount: null
  setting: string | null
  checkpoint: { cursor: string; hasMore: boolean } | null
  collection: CollectionTask | null
  startCollection: CollectionTask
  updateCollection: CollectionTask
  saveCollectionPage: CollectionTask
  savePage: PageResult & { previouslyCollected: number }
  query: LibraryPage
  workCover: { url: string | null; updated: boolean }
  mobileLibraryCount: number
  favoriteCount: number
  libraryOverview: Omit<LibraryOverview, 'metadataBytes'>
  selectionStart: string
  selectionEnd: null
  matchingIds: string[]
  localFolders: Outputs['localFolders']
  localStatus: Outputs['localStatus']
  localFolderChange: null
  localAdd: Outputs['localAdd']
  localTransfer: Outputs['localTransfer']
  localRemove: Outputs['localRemove']
  unlikeTask: UnlikeTask | null
  unlikeHistory: UnlikeTask[]
  unlikeItems: { items: UnlikeItem[]; total: number }
  unlikeCreate: UnlikeTask
  unlikeUpdate: UnlikeTask
  unlikeNext: (UnlikeItem & { platformSeen: boolean }) | null
  unlikeReserve: null
  unlikeSkip: UnlikeTask
  unlikeFinish: UnlikeTask
  unlikeResolve: UnlikeTask
  queueState: QueueState | null
  queueWatched: boolean
  queueMonths: Outputs['queueMonths']
  queueCreate: QueueState
  queueResume: QueueState
  queueMove: QueueState
  queueProgress: QueueState
  queueEnd: QueueState
  queueReplay: QueueState
  queueDismiss: QueueState
  queueItems: Outputs['queueItems']
  playbackPreferences: PlaybackPreferences
  sqliteVersion: string
  close: null
}
