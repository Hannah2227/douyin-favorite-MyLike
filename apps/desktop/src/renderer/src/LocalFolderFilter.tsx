import { ActionLabel } from './ActionLabel'
import { useEffect, useRef, useState } from 'react'
import { Select } from './Select'
import { FolderOpen, Pencil, Plus, PlusCircle, SlidersHorizontal, Trash2, X } from 'lucide-react'
import type { LocalFolderChange, Outputs } from '../../shared/contracts'
import { call } from './api'
import './favorite-dialog.css'

type Folder = Outputs['localFolders'][number]
type FolderEdit = { action: 'create' } | { action: 'rename' | 'delete'; folder: Folder }

export function LocalFolderFilter({
  accountId,
  revision,
  visible,
  folderId,
  select
}: {
  accountId: string
  revision: number
  visible: boolean
  folderId?: string | null
  select: (id: string | null) => void
}) {
  const [folders, setFolders] = useState<Folder[] | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [managerMode, setManagerMode] = useState<'list' | 'create' | null>(null)

  useEffect(() => {
    // Watching a queue can change counts on every track. Refresh once on return.
    if (!visible) return
    let current = true
    void call(window.mylike.invoke('localFolders', { accountId }))
      .then((value) => {
        if (!current) return
        setFolders(value)
        setError('')
      })
      .catch((error) => {
        if (current) setError(error.message)
      })
    return () => {
      current = false
    }
  }, [accountId, revision, retry, visible])

  useEffect(() => {
    if (!folders || error || folders.some(({ id }) => id === folderId)) return
    const next = folders[0]?.id ?? null
    if (next !== (folderId ?? null)) select(next)
  }, [folders, error, folderId, select])

  return (
    <div className="local-folder-filter">
      {!!folders?.length && (
        <Select
          label="本地文件夹"
          value={folderId ?? ''}
          options={folders.map(({ id, title, count }) => ({ value: id, label: title + ' · ' + count }))}
          onChange={select}
        />
      )}
      <div className="local-folder-actions">
        <button disabled={!folders} onClick={() => setManagerMode('create')}>
          <Plus size={16} />
          新建文件夹
        </button>
        {!!folders?.length && (
          <button aria-label="管理文件夹" title="管理文件夹" onClick={() => setManagerMode('list')}>
            <SlidersHorizontal size={16} />
          </button>
        )}
      </div>
      {error && (
        <button title={error} onClick={() => setRetry((value) => value + 1)}>
          重新读取文件夹
        </button>
      )}
      {managerMode && folders && (
        <LocalFolderManager
          accountId={accountId}
          folders={folders}
          startCreating={managerMode === 'create'}
          close={() => setManagerMode(null)}
          changed={(deletedId) => {
            if (deletedId) setFolders((current) => current?.filter(({ id }) => id !== deletedId) ?? null)
            setRetry((value) => value + 1)
          }}
        />
      )}
    </div>
  )
}

function LocalFolderManager({
  accountId,
  folders,
  startCreating,
  close,
  changed
}: {
  accountId: string
  folders: Folder[]
  startCreating: boolean
  close: () => void
  changed: (deletedId?: string) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [edit, setEdit] = useState<FolderEdit | null>(startCreating ? { action: 'create' } : null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    ref.current?.showModal()
  }, [])

  function open(target: FolderEdit | null) {
    setEdit(target)
    setName(target?.action === 'rename' ? target.folder.title : '')
    setError('')
  }

  async function save() {
    if (!edit || (edit.action !== 'delete' && !name.trim()) || busy) return
    setBusy(true)
    setError('')
    const input: LocalFolderChange =
      edit.action === 'create'
        ? { accountId, action: 'create', name }
        : edit.action === 'rename'
          ? { accountId, action: 'rename', folderId: edit.folder.id, name }
          : { accountId, action: 'delete', folderId: edit.folder.id }
    try {
      await call(window.mylike.invoke('localFolderChange', input))
      changed(input.action === 'delete' ? input.folderId : undefined)
      open(null)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      className="favorite-dialog local-library-dialog local-library-batch"
      aria-label="管理本地文件夹"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault()
        if (busy) return
        if (edit) open(null)
        else close()
      }}
    >
      <header className="favorite-dialog-heading">
        <h2>管理本地文件夹</h2>
        <button
          type="button"
          className="favorite-create-trigger"
          disabled={busy}
          onClick={() => open({ action: 'create' })}
        >
          <PlusCircle size={16} />
          新建文件夹
        </button>
        <button
          type="button"
          className="favorite-close"
          aria-label="关闭文件夹管理"
          onClick={close}
          disabled={busy}
          autoFocus
        >
          <X size={18} />
        </button>
      </header>
      {edit ? (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          {edit.action === 'delete' ? (
            <p className="local-folder-message">
              删除「{edit.folder.title}」？只在此夹的作品会从本地库移除。
            </p>
          ) : (
            <div className="favorite-create-form">
              <input
                aria-label="本地文件夹名称"
                maxLength={40}
                value={name}
                placeholder="本地文件夹名称"
                onChange={(event) => setName(event.target.value)}
                disabled={busy}
                autoFocus
              />
            </div>
          )}
          {error && (
            <p className="favorite-error" role="alert">
              {error}
            </p>
          )}
          <div className="panel-actions">
            <button type="button" disabled={busy} onClick={() => open(null)}>
              取消
            </button>
            <button
              type="submit"
              className={edit.action === 'delete' ? 'danger-button' : 'primary'}
              disabled={busy || (edit.action !== 'delete' && !name.trim())}
            >
              <ActionLabel>
                {busy ? '正在处理…' : edit.action === 'delete' ? '确认删除文件夹' : '保存'}
              </ActionLabel>
            </button>
          </div>
        </form>
      ) : (
        <div className="favorite-folder-list">
          {folders.length === 0 && <p className="local-folder-message">还没有文件夹。</p>}
          {folders.map((folder) => (
            <div className="favorite-folder-row local-managed-folder" key={folder.id}>
              <span className="favorite-folder-cover">
                <FolderOpen size={20} />
              </span>
              <span className="favorite-folder-name">
                <span title={folder.title}>{folder.title}</span>
                <small className="local-folder-count">{folder.count} 条</small>
              </span>
              {folder.watched ? (
                <small className="local-folder-count">系统文件夹</small>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label={`重命名 ${folder.title}`}
                    title="重命名"
                    onClick={() => open({ action: 'rename', folder })}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    type="button"
                    aria-label={`删除 ${folder.title}`}
                    title="删除文件夹"
                    onClick={() => open({ action: 'delete', folder })}
                  >
                    <Trash2 size={15} />
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </dialog>
  )
}
