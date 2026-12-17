import type { AnnotationKind } from '../../../shared/ipc'

export const kinds: Record<AnnotationKind, string> = {
  bookmark: '书签', highlight: '高亮', underline: '下划线', note: '笔记',
}

export const singleLine = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ')
export const splitLines = (value: string) => value.split(/\r\n|[\n\r\u2028\u2029]/)
