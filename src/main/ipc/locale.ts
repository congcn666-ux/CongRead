import { app } from 'electron'
import { DEFAULT_LANGUAGE_MODE, resolveLocale, type ResolvedLocale } from '../../shared/models'
import type { SettingsRepositoryContract } from '../services/repository-contracts'

export type MainLocaleResolver = () => Promise<ResolvedLocale>

export function resolveSystemLocaleTag(): string {
  if (process.env.CONGREAD_E2E_MODE === '1' && process.env.CONGREAD_SYSTEM_LOCALE?.trim()) {
    return process.env.CONGREAD_SYSTEM_LOCALE.trim()
  }
  try {
    const electronLocale = app?.getLocale?.()
    if (electronLocale?.trim()) return electronLocale.trim()
  } catch { /* Fall back to Intl locale. */ }
  return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US'
}

export async function resolveMainLocale(settings?: SettingsRepositoryContract): Promise<ResolvedLocale> {
  if (!settings) return 'zh-CN'
  let current: Awaited<ReturnType<SettingsRepositoryContract['get']>> | null = null
  try {
    current = await Promise.resolve(settings.get())
  } catch {
    current = null
  }
  return resolveLocale(current?.language ?? DEFAULT_LANGUAGE_MODE, resolveSystemLocaleTag())
}
