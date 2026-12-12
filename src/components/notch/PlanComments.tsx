import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { PlanReview } from '../../hooks/usePlanReview'
import { requestNotchFocus } from '../../services/islandCommands'
import './PlanComments.css'

export function PlanCommentToggle({ review }: { review: PlanReview }) {
  const { t } = useTranslation()
  if (!review.canAnnotate) return null
  const label = review.open ? t('notch.closePlanComments') : t('notch.annotatePlan')
  return (
    <button
      type="button"
      className="plan-comments__toggle"
      aria-pressed={review.open}
      aria-label={review.count ? `${label} ${review.count}` : label}
      onClick={review.toggle}
    >
      {label}
      {review.count > 0 && <span>{review.count}</span>}
    </button>
  )
}

export function PlanComments({ review }: { review: PlanReview }) {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null)

  function focusLine(line: number) {
    const focus = () => root.current?.querySelector<HTMLTextAreaElement>(`textarea[data-line="${line}"]`)?.focus()
    if (review.comments[line] === undefined) review.setComment(line, '')
    void requestNotchFocus(true).then(focus)
  }

  return (
    <div className="plan-comments" data-no-jump data-no-drag ref={root}>
      <div className="plan-comments__hint">{t('notch.planCommentHint')}</div>
      {review.lines.map((text, index) => {
        const line = index + 1
        if (!text.trim()) return null
        const value = review.comments[line]
        return (
          <div key={line} className="plan-comments__row">
            <button
              type="button"
              className="plan-comments__line"
              aria-expanded={value !== undefined}
              onClick={() => focusLine(line)}
            >
              <span className="plan-comments__number">L{line}</span>
              <span className="plan-comments__text">{text}</span>
              <span aria-hidden="true">{value !== undefined ? '✎' : '+'}</span>
            </button>
            {value !== undefined && (
              <div className="plan-comments__editor">
                <textarea
                  rows={2}
                  data-line={line}
                  data-has-draft={Boolean(value.trim())}
                  aria-label={t('notch.planCommentLine', { line })}
                  placeholder={t('notch.planCommentPlaceholder')}
                  value={value}
                  onKeyDown={(event) => event.stopPropagation()}
                  onChange={(event) => review.setComment(line, event.target.value)}
                />
                <button
                  type="button"
                  aria-label={t('notch.removePlanComment', { line })}
                  title={t('notch.removePlanComment', { line })}
                  className="plan-comments__remove"
                  onClick={(event) => {
                    event.currentTarget.closest('.plan-comments__row')?.querySelector<HTMLButtonElement>('button')?.focus()
                    review.setComment(line, undefined)
                  }}
                >×</button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
