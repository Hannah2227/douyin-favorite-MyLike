import { dialog } from 'electron'
import { AppError } from './errors'
import { Database } from './storage/client'
import type { StorageLocation, StorageUnavailableError } from './storage-location'

export async function openProfileDatabase(file: string) {
  const db = new Database(file)
  try {
    const preferences = await db.call('appPreferences', {})
    return { db, preferences }
  } catch (error) {
    await db.close().catch(() => undefined)
    throw error
  }
}

export async function recoverStorage(
  storage: StorageLocation,
  error: StorageUnavailableError
): Promise<boolean> {
  let reason = error.message
  for (;;) {
    const choice = await dialog.showMessageBox({
      type: 'warning',
      title: 'MyLike',
      message: '数据目录不可用',
      detail: `原位置：${error.directory}\n\n${reason}`,
      buttons: ['选择其他数据目录', '新建空目录', '退出'],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    })
    if (choice.response !== 0 && choice.response !== 1) return false
    const create = choice.response === 1
    let directory = create ? storage.defaultRecoveryDirectory() : undefined
    if (!directory) {
      const selected = await dialog.showOpenDialog({
        title: create ? '选择或新建一个空文件夹' : '选择已有的 MyLike 数据目录',
        buttonLabel: '选择文件夹',
        properties: create ? ['openDirectory', 'createDirectory'] : ['openDirectory']
      })
      if (selected.canceled || !selected.filePaths[0]) continue
      directory = selected.filePaths[0]
    }
    if (create) {
      const confirmation = await dialog.showMessageBox({
        type: 'warning',
        title: 'MyLike',
        message: '要从空白开始使用 MyLike 吗？',
        detail: `新位置：${directory}\n\n新目录没有已采集的内容，需要重新登录。此操作会保留原位置的现有文件。`,
        buttons: ['取消', '创建并打开'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (confirmation.response !== 1) continue
    }
    try {
      await storage.recover(error.directory, directory, create, async (file) => {
        const { db } = await openProfileDatabase(file)
        await db.close()
      })
      return true
    } catch (failure) {
      reason = failure instanceof AppError ? failure.message : '未能使用所选目录。请检查磁盘空间和文件权限。'
    }
  }
}
