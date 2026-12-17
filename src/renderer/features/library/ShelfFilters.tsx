import { DEFAULT_SHELF_QUERY, type ShelfQuery, type Tag } from '../../../shared/domain'
import { statusLabels } from './OrganizeDialog'

const sorts = { lastReadAt: '最近阅读', importedAt: '导入时间', title: '书名', author: '作者', percentage: '阅读进度' }

function toggle<T>(values: readonly T[], value: T) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value]
}

interface Props {
  query: ShelfQuery
  tags: Map<string, Tag>
  onChange: (query: ShelfQuery) => void
}

export function ShelfFilters({ query, tags, onChange }: Props) {
  const { statuses, direction, sort } = query
  const untagged = query.tags === 'untagged'
  const selected = query.tags === 'untagged' ? [] : query.tags
  return <div role="group" aria-label="书架筛选" className="shelf-filters">
    <div>
      <span>状态</span>
      {(Object.keys(statusLabels) as (keyof typeof statusLabels)[]).map(status =>
        <button key={status} aria-pressed={statuses.includes(status)}
          onClick={() => onChange({ ...query, statuses: toggle(statuses, status) })}>{statusLabels[status]}</button>)}
      <select aria-label="排序依据" value={sort} onChange={event =>
        onChange({ ...query, sort: event.target.value as ShelfQuery['sort'] })}>
        {Object.entries(sorts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button onClick={() => onChange({ ...query, direction: direction === 'asc' ? 'desc' : 'asc' })}>
        {direction === 'asc' ? '升序' : '降序'}
      </button>
      <button onClick={() => onChange(DEFAULT_SHELF_QUERY)}>清除条件</button>
    </div>
    {tags.size > 0 && <div className="shelf-tag-options">
      <span>标签 · 同时包含</span>
      <button aria-pressed={untagged} onClick={() => onChange({ ...query, tags: untagged ? [] : 'untagged' })}>无标签</button>
      {[...tags.values()].map(tag => <button key={tag.id} title={tag.name} aria-pressed={selected.includes(tag.id)}
        onClick={() => onChange({ ...query, tags: toggle(selected, tag.id) })}>{tag.name}</button>)}
    </div>}
  </div>
}
