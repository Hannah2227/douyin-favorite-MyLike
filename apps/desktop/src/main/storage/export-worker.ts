import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { writeMobileLibrary } from './mobile-library'
import { configureTemporaryStorage } from './sqlite-policy'
import { AppError } from '../errors'

function exportSnapshot() {
  const { file, accountId, source, fd } = workerData
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    configureTemporaryStorage(db)
    // One WAL snapshot covers works, folders and every membership.
    db.exec('PRAGMA busy_timeout=5000; BEGIN')
    return writeMobileLibrary(db, accountId, source, (chunk) => writeFileSync(fd, chunk, 'utf8'))
  } finally {
    db.close()
  }
}
try {
  parentPort!.postMessage({ data: exportSnapshot() })
} catch (error) {
  parentPort!.postMessage({
    error:
      error instanceof AppError
        ? { code: error.code, message: error.message }
        : {
            code: 'EXPORT_WRITE_FAILED',
            message: '清单未能完整导出，请检查数据文件、磁盘空间和保存位置。'
          }
  })
}
