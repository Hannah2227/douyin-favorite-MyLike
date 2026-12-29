import { app } from 'electron'
import type { DataInfo } from '../shared/contracts'
import { AppError } from './errors'
import { metadataBytes } from './storage/usage'

export class DataMaintenance {
  constructor(private readonly warning: () => string | undefined) {}

  async info(): Promise<DataInfo> {
    const folder = app.getPath('userData')
    try {
      return { folder, warning: this.warning(), metadataBytes: await metadataBytes(folder) }
    } catch {
      throw new AppError('DATA_INFO_FAILED', '无法读取数据占用信息，请检查数据目录权限。')
    }
  }
}
