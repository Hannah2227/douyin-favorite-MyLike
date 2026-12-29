import { appendFile, mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Operation } from './douyin/page-request'

const names = { likes: '喜欢', favorites: '全部收藏', folders: '收藏夹列表', folderItems: '夹内作品' }

// The engine serializes collection requests. Keep at most one active file per
// source and never put the task id, account, cursor or response in the file.
export class PageCounts {
  private files = new Map<Operation, { taskId: string; path: string }>()
  constructor(private readonly directory: string) {}

  async record(taskId: string, operation: Operation, count: number) {
    if (!Object.hasOwn(names, operation) || !Number.isSafeInteger(count) || count < 0) return
    try {
      let file = this.files.get(operation)
      if (file?.taskId !== taskId) {
        await mkdir(this.directory, { recursive: true })
        file = {
          taskId,
          path: join(this.directory, names[operation as keyof typeof names] + '-' + randomUUID() + '.txt')
        }
        this.files.set(operation, file)
      }
      await appendFile(file.path, count + '\n')
    } catch {
      // A diagnostic failure must not interrupt or retry a platform request.
      this.files.delete(operation)
      console.warn('[MyLike] Could not save the page count.')
    }
  }
}
