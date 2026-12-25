import { memo, type RefObject } from 'react'
import { useLocale, useTr } from '../../i18n'
import { readerCommands, type ReaderCommand } from './reader-commands'

const commandLabelsEn: Readonly<Record<ReaderCommand['id'], string>> = {
  lineUp: 'Scroll up',
  lineDown: 'Scroll down',
  previousPage: 'Previous page',
  nextPage: 'Next page',
  search: 'Search in book',
  chapters: 'Table of contents',
  bookmarks: 'Bookmarks',
  smaller: 'Decrease font size',
  larger: 'Increase font size',
  immersive: 'Immersive reading',
  fullscreen: 'Toggle fullscreen',
  exit: 'Close panel or exit mode',
  help: 'Keyboard shortcuts',
}

export const ShortcutDialog = memo(function ShortcutDialog({ dialogRef }: {
  dialogRef: RefObject<HTMLDialogElement | null>
}) {
  const locale = useLocale()
  const tr = useTr()
  const keyNames: Record<string, string> = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Space: tr('空格', 'Space'), PageUp: 'Page Up', PageDown: 'Page Down', Escape: 'Esc',
  }
  return <dialog ref={dialogRef} id="reader-shortcuts" className="shortcut-dialog" aria-labelledby="shortcut-title">
    <header>
      <h2 id="shortcut-title">{tr('阅读快捷键', 'Keyboard Shortcuts')}</h2>
      <button type="button" className="toolbar-button" aria-label={tr('关闭快捷键说明', 'Close keyboard shortcuts')}
        onClick={() => dialogRef.current?.close()}>×</button>
    </header>
    <p>{tr('聚焦正文后可长按移动。输入文字时暂停阅读快捷键。', 'Hold keys to scroll while the reading area is focused. Shortcuts pause while typing.')}</p>
    <dl>
      {readerCommands.map(command => <div key={command.id}>
        <dt>{locale === 'en' ? commandLabelsEn[command.id] : command.label}</dt>
        <dd>{command.keys.map(chord => <kbd key={chord}>
          {chord.split('+').map(key => keyNames[key] ?? key).join(' + ')}
        </kbd>)}</dd>
      </div>)}
    </dl>
  </dialog>
})
