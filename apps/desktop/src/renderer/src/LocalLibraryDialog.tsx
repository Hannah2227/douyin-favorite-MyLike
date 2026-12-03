import { useEffect, useRef, useState } from 'react'
import { FolderOpen, PlusCircle, X } from 'lucide-react'
import type { LocalTransfer, Outputs } from '../../shared/contracts'
import { call } from './api'
import './favorite-dialog.css'

export function LocalLibraryDialog({
  accountId,
  workIds,
  editFolders = false,
  transfer,
  confirmRemoval = true,
  close,
  saved,
  removed
}: {
  accountId: string
  workIds: string[]
  editFolders?: boolean
  transfer?: Pick<LocalTransfer, 'mode' | 'fromFolderId'>
  confirmRemoval?: boolean
  close: () => void
  saved: (count: number, alreadyIncluded?: number) => void
  removed?: (skipConfirmation: boolean) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [folders, setFolders] = useState<Outputs['localFolders'] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [inLibrary, setInLibrary] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [skipConfirmation, setSkipConfirmation] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const workId = editFolders ? workIds[0] : undefined
  const fromFolderId = transfer?.fromFolderId
  const action = transfer?.mode === 'move' ? '移动' : '复制'
  const title = transfer ? `${action}到文件夹` : '加入本地库'
  const hasDestination = creating ? !!name.trim() : selected.length > 0

  useEffect(() => {
    ref.current?.showModal()
  }, [])
  useEffect(() => {
    let current = true
    void Promise.all([
      call(window.mylike.invoke('localFolders', { accountId, workId })),
      workId ? call(window.mylike.invoke('localStatus', { accountId, workId })) : null
    ])
      .then(([value, status]) => {
        if (!current) return
        setFolders(value.filter(({ id }) => id !== fromFolderId))
        setSelected(value.filter((folder) => folder.included).map((folder) => folder.id))
        setInLibrary(status?.inLibrary ?? false)
      })
      .catch((error) => {
        if (current) setError(error.message)
      })
    return () => {
      current = false
    }
  }, [accountId, workId, fromFolderId, retry])

  async function save() {
    if (!folders || !hasDestination || saving) return
    setSaving(true)
    setError('')
    try {
      if (transfer) {
        const { count, added } = await call(
          window.mylike.invoke('localTransfer', { accountId, workIds, ...transfer, toFolderId: selected[0]! })
        )
        saved(count, count - added)
        return
      }
      const result = await call(
        window.mylike.invoke('localAdd', {
          accountId,
          workIds,
          folderIds: selected,
          newFolder: creating ? name.trim() : undefined,
          editFolders
        })
      )
      saved(result.count)
    } catch (error) {
      setError((error as Error).message)
      setSaving(false)
    }
  }

  async function remove() {
    if (!workId || !removed || saving) return
    setSaving(true)
    setError('')
    try {
      await call(window.mylike.invoke('localRemove', { accountId, workIds: [workId] }))
      removed(skipConfirmation)
    } catch (error) {
      setError((error as Error).message)
      setSaving(false)
    }
  }

  function cancelRemoval() {
    setRemoving(false)
    setSkipConfirmation(false)
    setError('')
  }

  return (
    <dialog
      ref={ref}
      className={`favorite-dialog local-library-dialog${editFolders ? '' : ' local-library-batch'}`}
      aria-label={removing ? '从本地库移除' : title}
      onCancel={(event) => {
        event.preventDefault()
        if (saving) return
        if (removing) cancelRemoval()
        else close()
      }}
    >
      {removing ? (
        <>
          <header className="favorite-dialog-heading">
            <h2>从本地库移除</h2>
          </header>
          <p className="local-folder-message">将从本地库及相关文件夹移除此作品。此操作仅在本机生效。</p>
          <label className="confirmation-option">
            <input
              type="checkbox"
              checked={skipConfirmation}
              disabled={saving}
              onChange={(event) => setSkipConfirmation(event.target.checked)}
            />
            下次不再提示
          </label>
          {error && (
            <p className="favorite-error" role="alert">
              {error}
            </p>
          )}
          <div className="panel-actions">
            <button type="button" disabled={saving} onClick={cancelRemoval}>
              取消
            </button>
            <button type="button" className="danger-button" disabled={saving} onClick={() => void remove()}>
              {saving ? '正在移除…' : '确认移除'}
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <header className="favorite-dialog-heading">
            <h2>{editFolders ? title : `${title} · ${workIds.length} 条`}</h2>
            {!transfer && (
              <button
                type="button"
                className="favorite-create-trigger"
                disabled={!folders || saving}
                onClick={() => setCreating((value) => !value)}
              >
                <PlusCircle size={16} />
                新建
              </button>
            )}
            <button
              type="button"
              className="favorite-close"
              aria-label="关闭本地库选择"
              disabled={saving}
              onClick={close}
              autoFocus
            >
              <X size={18} />
            </button>
          </header>
          {creating && (
            <div className="favorite-create-form">
              <input
                aria-label="本地文件夹名称"
                placeholder="本地文件夹名称"
                maxLength={40}
                value={name}
                disabled={saving}
                onChange={(event) => setName(event.target.value)}
                autoFocus
              />
            </div>
          )}
          {folders ? (
            <div className="favorite-folder-list" aria-label="本地文件夹">
              {folders.length === 0 && !creating && (
                <p className="local-folder-message">
                  {transfer ? '请先在本地库新建另一个文件夹。' : '请先新建一个文件夹。'}
                </p>
              )}
              {folders.map((folder) => (
                <label className="favorite-folder-row" key={folder.id}>
                  <span className="favorite-folder-cover">
                    <FolderOpen size={22} />
                  </span>
                  <span className="favorite-folder-name">
                    <span title={folder.title}>{folder.title}</span>
                    <small className="local-folder-count">{folder.count} 条</small>
                  </span>
                  <input
                    type={transfer ? 'radio' : 'checkbox'}
                    name={transfer ? 'destination' : undefined}
                    aria-label={folder.title}
                    aria-description={`${folder.count} 条作品`}
                    checked={selected.includes(folder.id)}
                    disabled={saving}
                    onChange={(event) => {
                      if (transfer) {
                        setSelected([folder.id])
                        return
                      }
                      const checked = event.target.checked
                      setSelected((ids) =>
                        checked ? [...ids, folder.id] : ids.filter((id) => id !== folder.id)
                      )
                    }}
                  />
                </label>
              ))}
            </div>
          ) : (
            !error && <p role="status">正在读取本地文件夹…</p>
          )}
          {error && (
            <p className="favorite-error" role="alert">
              {error}
            </p>
          )}
          <div className="panel-actions">
            {inLibrary && removed && (
              <button
                className="danger-button local-remove-work"
                type="button"
                disabled={saving}
                onClick={() => {
                  if (confirmRemoval) {
                    setError('')
                    setRemoving(true)
                  } else void remove()
                }}
              >
                从本地库移除
              </button>
            )}
            {error && (!folders || transfer) && (
              <button
                type="button"
                onClick={() => {
                  setError('')
                  setFolders(null)
                  setRetry((value) => value + 1)
                }}
              >
                重新读取
              </button>
            )}
            <button className="primary" type="submit" disabled={!folders || saving || !hasDestination}>
              {transfer ? (saving ? `正在${action}…` : `确认${action}`) : saving ? '正在保存…' : '保存'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}
