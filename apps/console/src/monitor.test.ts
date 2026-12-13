import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Budget, RecentStats } from './monitor'

it('uses the daily write thresholds inclusively', () => {
  const render = (writes: number) => renderToStaticMarkup(createElement(Budget, { writes }))
  expect(render(69999)).toBe('')
  expect(render(70000)).toContain('Daily write warning')
  expect(render(84999)).toContain('Daily write warning')
  expect(render(85000)).toContain('Concurrency reduced')
  expect(render(94999)).toContain('Concurrency reduced')
  expect(render(95000)).toContain('New calls stopped')
})
it('counts unknown outcomes but omits missing durations, using only the latest 100 calls', () => {
  const events = [
    { ms: null, outcome: 'unknown' },
    ...Array.from({ length: 99 }, (_, i) => ({ ms: 99 - i, outcome: 'ok' })),
    { ms: 0, outcome: 'past_window' },
  ]
  const html = renderToStaticMarkup(createElement(RecentStats, { events }))
  expect(html).toContain('50 ms')
  expect(html).toContain('95 ms')
  expect(html).toContain('Timed calls</dt><dd>99')
  expect(html).toContain('Unknown outcomes</dt><dd>1')
  expect(html).not.toContain('past_window')
})
it('shows unavailable percentiles when there are no timings', () => {
  const html = renderToStaticMarkup(
    createElement(RecentStats, { events: [{ ms: null, outcome: 'started' }] }),
  )
  expect(html.match(/<dd>—<\/dd>/g)).toHaveLength(2)
})
