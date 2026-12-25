import { useRef, useState } from 'react'
import type { BackupRestoreRequest, RestorePreview } from '../../shared/ipc'
import { useTaskStatus } from '../features/tasks/useTaskStatus'
import { localizeMessage, useLocale, useTr } from '../i18n'

type Choices = Record<number, 'local' | 'incoming'>

export function BackupDialog({ disabled, onRestored }: { disabled: boolean; onRestored?: () => Promise<void> }) {
  const locale = useLocale()
  const tr = useTr()
  const kinds = locale === 'en'
    ? { new: 'New', duplicate: 'Duplicate', conflict: 'Conflict' }
    : { new: '新增', duplicate: '重复', conflict: '冲突' }
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null)
  const [preview, setPreview] = useState<RestorePreview>()
  const [choices, setChoices] = useState<Choices>({})
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const { snapshots, cancel, cancellingIds, cancelErrors } = useTaskStatus()
  const task = snapshots.find(item => item.type === busy && item.finishedAt === null)
  const total = preview ? preview.counts.new + preview.counts.duplicate + preview.counts.conflict : 0
  const remaining = preview ? preview.counts.conflict - Object.keys(choices).length : 0

  function close() {
    if (busy) return
    if (preview) void window.congRead.backup.restore({ action: 'discard', sessionId: preview.sessionId }).catch(() => {})
    setPreview(undefined)
    dialog.current?.close()
    trigger.current?.focus()
  }

  async function run(request?: BackupRestoreRequest) {
    if (busy) return
    setBusy(request ? 'restore' : 'backup')
    setMessage('')
    setError('')
    try {
      if (!request) {
        const result = await window.congRead.backup.create({ destination: 'file-dialog' })
        if (result.ok) setMessage(tr('备份已保存。', 'Backup saved.'))
        else if (result.error.code === 'CANCELLED') setMessage(tr('已取消备份。', 'Backup cancelled.'))
        else setError(localizeMessage(result.error.message, locale))
        return
      }
      const result = await window.congRead.backup.restore(request)
      if ('action' in request && request.action === 'confirm') setPreview(undefined)
      if (!result.ok) {
        if (result.error.code === 'CANCELLED') setMessage(tr('已取消恢复。', 'Restore cancelled.'))
        else setError(localizeMessage(result.error.message, locale))
      } else if ('items' in result.value) {
        if ('source' in request) setChoices({})
        setPreview(result.value)
        setMessage(tr('已验证备份并创建本机快照。请核对合并计划。', 'Backup verified and local snapshot created. Review the merge plan.'))
      } else if ('restoredBookCount' in result.value) {
        setMessage(locale === 'en'
          ? `Restore complete. Added ${result.value.restoredBookCount} books and merged related records.`
          : '恢复完成，新增 ' + result.value.restoredBookCount + ' 本。已合并关联记录。')
        try { await onRestored?.() } catch {
          setError(tr('恢复已完成，请重启应用刷新书架。', 'Restore finished. Restart the app to refresh your library.'))
        }
      }
    } catch {
      setError(request
        ? tr('无法获取恢复结果，请重启检查书库后再试。', 'Unable to read restore result. Restart to inspect your library and try again.')
        : tr('无法创建备份，请重试。', 'Unable to create backup. Please try again.'))
    } finally { setBusy(null) }
  }

  return <>
    <button ref={trigger} type="button" className="secondary-button" disabled={disabled} onClick={() => {
      setMessage('')
      setError('')
      dialog.current?.showModal()
    }}>{tr('备份书库', 'Backup')}</button>
    <dialog ref={dialog} className="theme-dialog backup-dialog" aria-labelledby="backup-title" aria-describedby="backup-warning"
      onCancel={event => { event.preventDefault(); close() }}>
      <h2 id="backup-title">{preview ? tr('确认合并书库', 'Confirm Library Merge') : tr('备份与恢复', 'Backup & Restore')}</h2>
      <p id="backup-warning">
        <strong>{tr('普通备份不加密。', 'Backups are unencrypted.')}</strong>
        {tr('文件包含书籍正文、回收站、笔记、阅读记录和设置，请保存在只有你能访问的位置。', ' Archives include book contents, Trash, notes, reading history, and settings. Store them securely.')}
      </p>
      <p role="status">{busy ? (task?.state === 'cancelling' ? tr('正在取消…', 'Cancelling…') : (task?.message ? localizeMessage(task.message, locale) :
        (busy === 'backup' ? tr('正在创建备份…', 'Creating backup…') : tr('正在准备恢复…', 'Preparing restore…')))) : message}</p>
      {busy && task && <>
        <progress aria-label={tr('任务进度', 'Task progress')} max={task.totalUnits ?? 100} value={task.completedUnits} />
        {task.canCancel ? <button type="button" className="secondary-button" disabled={cancellingIds.has(task.id)}
          onClick={() => void cancel(task.id)}>{tr('取消任务', 'Cancel task')}</button>
          : <p>{tr('正在安全写入，请勿关闭应用。', 'Saving safely. Do not close the app.')}</p>}
        {cancelErrors.has(task.id) && <p role="alert">{localizeMessage(cancelErrors.get(task.id)!, locale)}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <p>{locale === 'en'
          ? `New: ${preview.counts.new} · Duplicate: ${preview.counts.duplicate} · Conflict: ${preview.counts.conflict}`
          : `新增 ${preview.counts.new} 本 · 重复 ${preview.counts.duplicate} 本 · 冲突 ${preview.counts.conflict} 本`}</p>
        <p>{tr(
          '重复书籍保留本机进度，合并标签、批注与阅读记录。空书库会导入备份设置。进入写入阶段后无法取消。',
          'Duplicate books keep local progress while merging tags, notes, and history. Empty libraries import backup settings. Cannot cancel once writing begins.',
        )}</p>
        <div className="backup-list" key={preview.offset}>
          {preview.items.map((item, i) => {
            const index = i + preview.offset
            const title = (index + 1) + ' · ' + kinds[item.kind] + ' · ' + item.title
            return item.kind !== 'conflict' ? <p key={index}>{title}</p> :
              <fieldset key={index} disabled={!!busy}>
                <legend>{title}</legend>
                {item.differences.map(diff => <p key={diff.field}><strong>{localizeMessage(diff.field, locale)}</strong><br />
                  {tr('本机：', 'Local: ')}{localizeMessage(diff.local, locale)}<br />{tr('备份：', 'Backup: ')}{localizeMessage(diff.incoming, locale)}</p>)}
                {(['local', 'incoming'] as const).map(side => <label key={side}>
                  <input type="radio" name={'choice-' + index} checked={choices[index] === side}
                    onChange={() => setChoices(previous => ({ ...previous, [index]: side }))} />
                  {side === 'local' ? tr('保留本机', 'Keep local') : tr('采用备份', 'Use backup')}</label>)}
              </fieldset>
          })}
        </div>
        {total > 10 && <div className="theme-dialog-actions">
          {([-10, 10]).map(delta => <button type="button" className="secondary-button" key={delta}
            disabled={!!busy || preview.offset + delta < 0 || preview.offset + delta >= total}
            onClick={() => void run({ action: 'page', sessionId: preview.sessionId, offset: preview.offset + delta })}>
            {delta < 0 ? tr('上一页', 'Previous') : tr('下一页', 'Next')}</button>)}
        </div>}
      </>}
      <div className="theme-dialog-actions">
        <button type="button" className="secondary-button" disabled={!!busy} onClick={close}>
          {preview ? tr('取消恢复', 'Cancel restore') : tr('关闭', 'Close')}
        </button>
        {preview ? <button type="button" className="primary-button" disabled={!!busy || remaining > 0}
          onClick={() => void run({ action: 'confirm', sessionId: preview.sessionId,
            choices: Object.entries(choices).map(([index, prefer]) => ({ index: Number(index), prefer })) })}>
          {remaining ? (locale === 'en' ? `${remaining} choices remaining` : '还有 ' + remaining + ' 项待选择') : tr('确认合并', 'Confirm merge')}</button> : <>
          <button type="button" className="secondary-button" disabled={!!busy}
            onClick={() => void run({ source: 'file-dialog', strategy: 'merge' })}>{tr('从备份恢复', 'Restore Backup')}</button>
          <button type="button" className="primary-button" aria-disabled={!!busy} onClick={() => void run()}>
            {tr('选择保存位置', 'Save Backup')}
          </button>
        </>}
      </div>
    </dialog>
  </>
}
