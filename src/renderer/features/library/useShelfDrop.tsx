import { useRef, useState, type DragEvent } from 'react'
import { useTr } from '../../i18n'

type HintKind = '' | 'busy' | 'files' | 'invalid'

export function useShelfDrop(busy: boolean) {
  const tr = useTr()
  const depth = useRef(0)
  const [kind, setKind] = useState<HintKind>('')
  function reset() {
    depth.current = 0
    setKind('')
  }
  function preview(event: DragEvent) {
    event.preventDefault()
    const files = event.dataTransfer.types.includes('Files')
    event.dataTransfer.dropEffect = files && !busy ? 'copy' : 'none'
    setKind(busy ? 'busy' : files ? 'files' : 'invalid')
  }
  const hint = kind === 'busy'
    ? tr('请等待当前操作完成', 'Please wait for the current operation to finish')
    : kind === 'files'
      ? tr('松开以导入电子书或文件夹', 'Drop to import ebooks or folders')
      : kind === 'invalid'
        ? tr('请拖入本地文件或文件夹', 'Please drop local files or folders')
        : ''
  return {
    handlers: {
      onDragEnter(event: DragEvent) { depth.current++; preview(event) },
      onDragOver: preview,
      onDragLeave() { if (--depth.current <= 0) reset() },
      onDragEnd: reset,
      onDrop(event: DragEvent) {
        event.preventDefault()
        reset()
      },
    },
    overlay: hint && <div className="shelf-drop" role="status"><strong>{hint}</strong></div>,
  }
}
