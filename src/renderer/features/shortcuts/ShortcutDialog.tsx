import { memo, type RefObject } from 'react'
import { readerCommands } from './reader-commands'

const keyNames: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Space: '空格', PageUp: 'Page Up', PageDown: 'Page Down', Escape: 'Esc',
}

export const ShortcutDialog = memo(function ShortcutDialog({ dialogRef }: {
  dialogRef: RefObject<HTMLDialogElement | null>
}) {
  return <dialog ref={dialogRef} id="reader-shortcuts" className="shortcut-dialog" aria-labelledby="shortcut-title">
    <header>
      <h2 id="shortcut-title">阅读快捷键</h2>
      <button type="button" className="toolbar-button" aria-label="关闭快捷键说明"
        onClick={() => dialogRef.current?.close()}>×</button>
    </header>
    <p>聚焦正文后可长按移动。输入文字时暂停阅读快捷键。</p>
    <dl>
      {readerCommands.map(command => <div key={command.id}>
        <dt>{command.label}</dt>
        <dd>{command.keys.map(chord => <kbd key={chord}>
          {chord.split('+').map(key => keyNames[key] ?? key).join(' + ')}
        </kbd>)}</dd>
      </div>)}
    </dl>
  </dialog>
})
