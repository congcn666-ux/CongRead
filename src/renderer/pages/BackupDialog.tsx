import { useRef, useState } from 'react'
import type { BackupRestoreRequest, RestorePreview } from '../../shared/ipc'
import { useTaskStatus } from '../features/tasks/useTaskStatus'

type Choices = Record<number, 'local' | 'incoming'>
const kinds = { new: '新增', duplicate: '重复', conflict: '冲突' }

export function BackupDialog({ disabled, onRestored }: { disabled: boolean; onRestored?: () => Promise<void> }) {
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
        if (result.ok) setMessage('备份已保存。')
        else if (result.error.code === 'CANCELLED') setMessage('已取消备份。')
        else setError(result.error.message)
        return
      }
      const result = await window.congRead.backup.restore(request)
      if ('action' in request && request.action === 'confirm') setPreview(undefined)
      if (!result.ok) {
        if (result.error.code === 'CANCELLED') setMessage('已取消恢复。')
        else setError(result.error.message)
      } else if ('items' in result.value) {
        if ('source' in request) setChoices({})
        setPreview(result.value)
        setMessage('已验证备份并创建本机快照。请核对合并计划。')
      } else if ('restoredBookCount' in result.value) {
        setMessage('恢复完成，新增 ' + result.value.restoredBookCount + ' 本。已合并关联记录。')
        try { await onRestored?.() } catch { setError('恢复已完成，请重启应用刷新书架。') }
      }
    } catch {
      setError(request ? '无法获取恢复结果，请重启检查书库后再试。' : '无法创建备份，请重试。')
    } finally { setBusy(null) }
  }

  return <>
    <button ref={trigger} type="button" className="secondary-button" disabled={disabled} onClick={() => {
      setMessage('')
      setError('')
      dialog.current?.showModal()
    }}>备份书库</button>
    <dialog ref={dialog} className="theme-dialog backup-dialog" aria-labelledby="backup-title" aria-describedby="backup-warning"
      onCancel={event => { event.preventDefault(); close() }}>
      <h2 id="backup-title">{preview ? '确认合并书库' : '备份与恢复'}</h2>
      <p id="backup-warning"><strong>普通备份不加密。</strong>文件包含书籍正文、回收站、笔记、阅读记录和设置，请保存在只有你能访问的位置。</p>
      <p role="status">{busy ? (task?.state === 'cancelling' ? '正在取消…' : task?.message ??
        (busy === 'backup' ? '正在创建备份…' : '正在准备恢复…')) : message}</p>
      {busy && task && <>
        <progress aria-label="任务进度" max={task.totalUnits ?? 100} value={task.completedUnits} />
        {task.canCancel ? <button type="button" className="secondary-button" disabled={cancellingIds.has(task.id)}
          onClick={() => void cancel(task.id)}>取消任务</button> : <p>正在安全写入，请勿关闭应用。</p>}
        {cancelErrors.has(task.id) && <p role="alert">{cancelErrors.get(task.id)}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <p>新增 {preview.counts.new} 本 · 重复 {preview.counts.duplicate} 本 · 冲突 {preview.counts.conflict} 本</p>
        <p>重复书籍保留本机进度，合并标签、批注与阅读记录。空书库会导入备份设置。进入写入阶段后无法取消。</p>
        <div className="backup-list" key={preview.offset}>
          {preview.items.map((item, i) => {
            const index = i + preview.offset
            const title = (index + 1) + ' · ' + kinds[item.kind] + ' · ' + item.title
            return item.kind !== 'conflict' ? <p key={index}>{title}</p> :
              <fieldset key={index} disabled={!!busy}>
                <legend>{title}</legend>
                {item.differences.map(diff => <p key={diff.field}><strong>{diff.field}</strong><br />
                  本机：{diff.local}<br />备份：{diff.incoming}</p>)}
                {(['local', 'incoming'] as const).map(side => <label key={side}>
                  <input type="radio" name={'choice-' + index} checked={choices[index] === side}
                    onChange={() => setChoices(previous => ({ ...previous, [index]: side }))} />
                  {side === 'local' ? '保留本机' : '采用备份'}</label>)}
              </fieldset>
          })}
        </div>
        {total > 10 && <div className="theme-dialog-actions">
          {([-10, 10]).map(delta => <button type="button" className="secondary-button" key={delta}
            disabled={!!busy || preview.offset + delta < 0 || preview.offset + delta >= total}
            onClick={() => void run({ action: 'page', sessionId: preview.sessionId, offset: preview.offset + delta })}>
            {delta < 0 ? '上一页' : '下一页'}</button>)}
        </div>}
      </>}
      <div className="theme-dialog-actions">
        <button type="button" className="secondary-button" disabled={!!busy} onClick={close}>{preview ? '取消恢复' : '关闭'}</button>
        {preview ? <button type="button" className="primary-button" disabled={!!busy || remaining > 0}
          onClick={() => void run({ action: 'confirm', sessionId: preview.sessionId,
            choices: Object.entries(choices).map(([index, prefer]) => ({ index: Number(index), prefer })) })}>
          {remaining ? '还有 ' + remaining + ' 项待选择' : '确认合并'}</button> : <>
          <button type="button" className="secondary-button" disabled={!!busy}
            onClick={() => void run({ source: 'file-dialog', strategy: 'merge' })}>从备份恢复</button>
          <button type="button" className="primary-button" aria-disabled={!!busy} onClick={() => void run()}>选择保存位置</button>
        </>}
      </div>
    </dialog>
  </>
}
