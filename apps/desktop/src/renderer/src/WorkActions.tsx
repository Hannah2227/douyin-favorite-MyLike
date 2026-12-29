import { FolderOpen, Heart, Star } from 'lucide-react'
import type { QueueState } from '../../shared/contracts'
import type { ShortcutAction } from '../../shared/preferences'

export function WorkActions({
  inLocalLibrary,
  openLocal,
  openLink,
  showDouyinActions,
  source,
  collected,
  liked,
  unlikeBusy,
  hint,
  confirmUnlike,
  confirmUnfavorite,
  openFavorite,
  cancelLike,
  like
}: {
  inLocalLibrary: boolean
  openLocal: () => void
  openLink: () => void
  showDouyinActions: boolean
  source: QueueState['source']
  collected: boolean
  liked: boolean | null
  unlikeBusy: boolean
  hint: (action: ShortcutAction, text: string) => string
  confirmUnlike: boolean
  confirmUnfavorite: boolean
  openFavorite: () => void
  cancelLike: () => void
  like: () => void
}) {
  return (
    <>
      {' '}
      <button
        type="button"
        className={inLocalLibrary ? 'local-library-control is-saved' : 'local-library-control'}
        aria-label={inLocalLibrary ? '管理本地归类' : '加入本地库'}
        aria-haspopup="dialog"
        title={inLocalLibrary ? '已在本地库，管理文件夹' : '加入本地库'}
        onClick={openLocal}
      >
        <FolderOpen size={19} />
      </button>
      <button
        type="button"
        aria-label="抖音作品链接"
        aria-haspopup="dialog"
        title="抖音作品链接"
        onClick={openLink}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M13 4.5a1 1 0 0 1 1.7-.7l7.1 7.1a1 1 0 0 1 0 1.4l-7.1 7.1a1 1 0 0 1-1.7-.7v-3.2c-4.7.1-7.7 1.4-10.5 4.1-.5.5-1.3.1-1.2-.6C2.5 13 6.2 8.6 13 8.1V4.5Z" />
        </svg>
      </button>
      {showDouyinActions && (
        <>
          <button
            className={`favorite-control${collected ? ' is-collected' : ''}`}
            aria-label={source === 'favorites' ? '取消当前收藏' : '收藏当前作品'}
            aria-pressed={collected}
            title={hint(
              'favorite',
              source === 'favorites'
                ? collected
                  ? confirmUnfavorite
                    ? '取消当前收藏（需确认）'
                    : '取消当前收藏'
                  : '已取消收藏'
                : collected
                  ? '已收藏，添加至收藏夹'
                  : '收藏 / 选择收藏夹'
            )}
            disabled={unlikeBusy || (source === 'favorites' && !collected)}
            onClick={openFavorite}
          >
            <Star size={19} fill="currentColor" />
          </button>
          <button
            type="button"
            className={`like-control${liked === null ? ' is-unknown' : liked ? ' is-liked' : ''}`}
            aria-label={liked === null ? '点赞状态未取得' : liked ? '取消当前点赞' : '点赞当前作品'}
            aria-pressed={liked ?? undefined}
            title={
              liked === null
                ? '抖音没有返回点赞状态'
                : liked
                  ? hint('unlike', confirmUnlike ? '取消当前点赞（需确认）' : '取消当前点赞')
                  : '点赞当前作品'
            }
            disabled={unlikeBusy || liked === null}
            onClick={liked ? cancelLike : like}
          >
            <Heart size={19} fill="currentColor" />
          </button>
        </>
      )}
    </>
  )
}
