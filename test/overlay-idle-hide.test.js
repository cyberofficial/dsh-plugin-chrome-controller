import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

const overlaySource = await readFile(new URL('../extension/overlay.js', import.meta.url), 'utf8')
const idleMatch = /const CURSOR_IDLE_HIDE_MS = ([\d_]+)/u.exec(overlaySource)
assert.ok(idleMatch, 'CURSOR_IDLE_HIDE_MS is present in overlay.js')
const CURSOR_IDLE_HIDE_MS = Number(idleMatch[1].replaceAll('_', ''))

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(')
  assert.ok(start >= 0, name + ' is present in overlay.js')
  let index = source.indexOf('{', start)
  let depth = 0
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error('could not extract ' + name)
}

function loadIdleHideModel() {
  const timers = new Map()
  let nextTimerId = 0
  const model = new Function(
    'setTimeout', 'clearTimeout', 'CURSOR_IDLE_HIDE_MS', 'timers',
    `
      let idleHideTimer
      let visible = false
      const states = []
      function setVisible(next) { visible = next; states.push(next) }
      ${extractFunction(overlaySource, 'clearIdleHide')}
      ${extractFunction(overlaySource, 'scheduleIdleHide')}
      ${extractFunction(overlaySource, 'wakeCursor')}
      return {
        wake: wakeCursor,
        clear: clearIdleHide,
        visible: () => visible,
        states,
      }
    `,
  )(
    (callback, ms) => {
      const id = ++nextTimerId
      timers.set(id, { callback, ms })
      return id
    },
    id => timers.delete(id),
    CURSOR_IDLE_HIDE_MS,
    timers,
  )
  return { ...model, timers }
}

describe('virtual cursor idle hide', () => {
  it('waits 5 seconds and then hides the cursor', () => {
    assert.equal(CURSOR_IDLE_HIDE_MS, 5_000)
    const model = loadIdleHideModel()
    model.wake()
    assert.equal(model.visible(), true)
    assert.deepEqual([...model.timers.values()].map(timer => timer.ms), [5_000])
    const [{ callback }] = [...model.timers.values()]
    callback()
    assert.equal(model.visible(), false)
    assert.deepEqual(model.states, [true, false])
  })

  it('restarts the countdown on new activity and clears it on explicit hide', () => {
    const model = loadIdleHideModel()
    model.wake()
    model.wake()
    assert.equal(model.timers.size, 1, 'the first timer was cleared')
    model.clear()
    assert.equal(model.timers.size, 0)
    assert.equal(model.visible(), true, 'clearing the timer does not emit a state change')
  })

  it('wires wake into movement and show, and clear into explicit hide', () => {
    assert.match(overlaySource, /wakeCursor\(\)\s*\n\s*if \(!animate \|\| !visible\)/u)
    assert.match(overlaySource, /message\?\.type === 'DSH_CURSOR_SHOW'\) \{\s*\n\s*wakeCursor\(\)/u)
    assert.match(overlaySource, /message\?\.type === 'DSH_CURSOR_HIDE'\) \{\s*\n\s*clearIdleHide\(\)\s*\n\s*setVisible\(false\)/u)
  })
})
