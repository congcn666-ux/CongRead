import { useRef, useState, type DragEvent } from 'react'

export function useShelfDrop(busy: boolean) {
  const depth = useRef(0)
  const [hint, setHint] = useState('')
  function reset() {
    depth.current = 0
    setHint('')
  }
  function preview(event: DragEvent) {
    event.preventDefault()
    const files = event.dataTransfer.types.includes('Files')
    event.dataTransfer.dropEffect = files && !busy ? 'copy' : 'none'
    setHint(busy ? '请等待当前操作完成' : files ? '松开以导入 TXT 文件或文件夹' : '请拖入本地文件或文件夹')
  }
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
