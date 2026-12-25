import { DEFAULT_SHELF_QUERY, type ShelfQuery, type Tag } from '../../../shared/domain'
import { getBookStatusLabels, useLocale, useTr } from '../../i18n'

function toggle<T>(values: readonly T[], value: T) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value]
}

interface Props {
  query: ShelfQuery
  tags: Map<string, Tag>
  onChange: (query: ShelfQuery) => void
}

export function ShelfFilters({ query, tags, onChange }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const statusLabels = getBookStatusLabels(locale)
  const sorts = locale === 'en'
    ? { lastReadAt: 'Recently read', importedAt: 'Date added', title: 'Title', author: 'Author', percentage: 'Progress' }
    : { lastReadAt: '最近阅读', importedAt: '导入时间', title: '书名', author: '作者', percentage: '阅读进度' }
  const { statuses, direction, sort } = query
  const untagged = query.tags === 'untagged'
  const selected = query.tags === 'untagged' ? [] : query.tags
  return <div role="group" aria-label={tr('书架筛选', 'Library filters')} className="shelf-filters">
    <div className="shelf-filter-bar">
      <div className="shelf-status-group">
        <span className="shelf-filter-label">{tr('状态', 'Status')}</span>
        <div className="shelf-status-segment">
          {(Object.keys(statusLabels) as (keyof typeof statusLabels)[]).map(status =>
            <button key={status} type="button" aria-pressed={statuses.includes(status)}
              onClick={() => onChange({ ...query, statuses: toggle(statuses, status) })}>{statusLabels[status]}</button>)}
        </div>
      </div>
      <div className="shelf-sort-controls">
        <select aria-label={tr('排序依据', 'Sort by')} value={sort} onChange={event =>
          onChange({ ...query, sort: event.target.value as ShelfQuery['sort'] })}>
          {Object.entries(sorts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <button type="button" onClick={() => onChange({ ...query, direction: direction === 'asc' ? 'desc' : 'asc' })}>
          {direction === 'asc' ? tr('升序', 'Asc') : tr('降序', 'Desc')}
        </button>
        <button type="button" className="shelf-filter-reset" onClick={() => onChange(DEFAULT_SHELF_QUERY)}>
          {tr('清除条件', 'Clear')}
        </button>
      </div>
    </div>
    {tags.size > 0 && <div className="shelf-tag-options">
      <span className="shelf-filter-label">{tr('标签 · 同时包含', 'Tags · Match all')}</span>
      <button type="button" aria-pressed={untagged} onClick={() => onChange({ ...query, tags: untagged ? [] : 'untagged' })}>
        {tr('无标签', 'Untagged')}
      </button>
      {[...tags.values()].map(tag => <button key={tag.id} type="button" title={tag.name} aria-pressed={selected.includes(tag.id)}
        onClick={() => onChange({ ...query, tags: toggle(selected, tag.id) })}>{tag.name}</button>)}
    </div>}
  </div>
}
