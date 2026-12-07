import path from 'node:path'
import type { ReaderSettings, ReaderSettingsUpdate, SettingsData } from '../../shared/models'
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_THEME_MODE,
  SETTINGS_SCHEMA_VERSION,
  clampFontSize,
  parseSettingsData,
} from '../../shared/models'
import { AppError } from './errors'
import { readJsonFile, writeJsonAtomically } from './atomic-json'
import type { SettingsRepositoryContract } from './repository-contracts'

export class SettingsRepository implements SettingsRepositoryContract {
  private readonly filePath: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(userDataPath: string) {
    this.filePath = path.join(userDataPath, 'settings.json')
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private async read(): Promise<ReaderSettings> {
    const raw = await readJsonFile(this.filePath)
    if (raw === null) return { fontSize: DEFAULT_FONT_SIZE, themeMode: DEFAULT_THEME_MODE }
    const parsed = parseSettingsData(raw)
    if (!parsed) throw new AppError('STORAGE_FAILED', '阅读设置已损坏，暂时无法读取。')
    return parsed.reader
  }

  get(): Promise<ReaderSettings> {
    return this.enqueue(() => this.read())
  }

  update(settings: ReaderSettingsUpdate): Promise<ReaderSettings> {
    return this.enqueue(async () => {
      const current = await this.read()
      const reader = {
        fontSize: settings.fontSize === undefined ? current.fontSize : clampFontSize(settings.fontSize),
        themeMode: settings.themeMode ?? current.themeMode,
      }
      const data: SettingsData = { schemaVersion: SETTINGS_SCHEMA_VERSION, reader }
      await writeJsonAtomically(this.filePath, data)
      return reader
    })
  }
}
