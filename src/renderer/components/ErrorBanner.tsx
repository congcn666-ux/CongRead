import { localizeMessage, useLocale, useTr } from '../i18n'

interface ErrorBannerProps {
  message: string | null
  onDismiss(): void
}

export function ErrorBanner({ message, onDismiss }: ErrorBannerProps) {
  const locale = useLocale()
  const tr = useTr()
  if (!message) return null
  return (
    <div className="error-banner" role="alert">
      <span>{localizeMessage(message, locale)}</span>
      <button type="button" onClick={onDismiss} aria-label={tr('关闭错误提示', 'Dismiss error')}>×</button>
    </div>
  )
}
