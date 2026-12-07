import assert from 'node:assert/strict'

const WAITING = '等待输入完成…'
const LOADING = '正在搜索正文…'
const IDLE = '输入搜索词，在本书正文中查找。'

// Install before typing. At key dispatch and at the two React commits, observe only
// the status node. Layout, assertions and PNG decoding belong outside the timer.
function observeRound({ keyword, finalStatus, waiting, loading }) {
  const input = document.querySelector('#book-search-input')
  const status = document.querySelector('#book-search-status')
  let inputMs, enterMs, loadingMs, clockSkew
  let finish
  const done = new Promise(resolve => { finish = resolve })
  const epoch = () => performance.timeOrigin + performance.now()
  const onInput = event => {
    if (event.isTrusted && event.target === input && input.value === keyword) inputMs = performance.now()
  }
  const onKey = event => {
    if (event.key !== 'Enter') return
    if (!event.isTrusted || event.target !== input || document.activeElement !== input ||
      input.value !== keyword || status.textContent !== waiting || enterMs !== undefined ||
      inputMs === undefined || performance.now() - inputMs >= 200) {
      end({ error: 'invalid-enter' })
      return
    }
    enterMs = performance.timeOrigin + event.timeStamp
    clockSkew = Date.now() - epoch()
  }
  const observer = new MutationObserver(() => {
    if (enterMs === undefined) return
    if (status.textContent === loading && loadingMs === undefined) loadingMs = epoch()
    else if (status.textContent === finalStatus && loadingMs !== undefined) end({ enterMs, loadingMs, readyMs: epoch(), clockSkew })
    else end({ error: 'unexpected-status' })
  })
  function end(value) {
    clearTimeout(timer)
    observer.disconnect()
    document.removeEventListener('input', onInput, true)
    document.removeEventListener('keydown', onKey, true)
    finish(value)
  }
  const timer = setTimeout(() => end({ error: 'result-timeout' }), 5000)
  document.addEventListener('input', onInput, true)
  document.addEventListener('keydown', onKey, true)
  observer.observe(status, { childList: true, characterData: true, subtree: true })
  return { done }
}

// These checks read the actual visible DOM after the result commit. Each row is
// compared to original fixture text at its own independently scanned UTF-16 offset.
function checkScreen({ status, rows }) {
  const panel = document.querySelector('#book-search')
  const message = panel.querySelector('#book-search-status')
  const list = panel.querySelector('ol')
  const buttons = Array.from(panel.querySelectorAll('ol > li > button'))
  if (message.textContent !== status || buttons.length !== rows.length ||
    (rows.length > 0 ? list?.start !== 1 || list.getAttribute('aria-busy') !== 'false' : list !== null)) {
    throw new Error('Incorrect result summary or page size')
  }
  for (const [i, button] of buttons.entries()) {
    const { number, before, match, after } = rows[i]
    const ordinal = button.querySelector('.book-search-number')
    const marks = button.querySelectorAll('mark')
    if (ordinal?.textContent !== number || marks.length !== 1 || marks[0].textContent !== match ||
      button.textContent !== number + ' ' + before + match + after ||
      button.getAttribute('aria-label') !== '第' + (i + 1) + '处匹配：' + before + match + after) {
      throw new Error('Incorrect result snippet at row ' + (i + 1))
    }
    const prefix = document.createRange()
    prefix.setStartAfter(ordinal)
    prefix.setEndBefore(marks[0])
    if (prefix.toString() !== ' ' + before) throw new Error('Incorrect highlight offset at row ' + (i + 1))
  }
  const rects = element => Array.from(element.getClientRects(), rect => {
    const { left, right, top, bottom } = rect
    if (right <= left || bottom <= top || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight ||
      !element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) {
      throw new Error('Result region is outside the visible viewport')
    }
    return { left, right, top, bottom }
  })
  const regions = [rects(message)]
  if (rows.length) regions.push(rects(buttons[0].querySelector('mark')), rects(list))
  if (regions.some(group => !group.length)) throw new Error('Missing visible result region')
  return { regions, width: innerWidth, height: innerHeight, dpr: devicePixelRatio }
}

// Execute in Chromium, outside the timed interaction. Keep only pixels from the
// result status and the first visible highlighted match. PNG comparisons are lossless.
async function createPixelMatcher({ screenshot, idleScreenshot, geometry }) {
  const { regions, width, height, dpr } = geometry
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const read = async png => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + png
    await image.decode()
    if (Math.abs(image.width - width * dpr) > 1 || Math.abs(image.height - height * dpr) > 1) {
      throw new Error('Capture and viewport dimensions differ')
    }
    const scaleX = image.width / width, scaleY = image.height / height
    return regions.map(group => group.map(({ left, right, top, bottom }) => {
      const x = Math.ceil(left * scaleX), y = Math.ceil(top * scaleY)
      canvas.width = Math.floor(right * scaleX) - x
      canvas.height = Math.floor(bottom * scaleY) - y
      if (!canvas.width || !canvas.height) throw new Error('Empty pixel region')
      context.drawImage(image, -x, -y)
      return context.getImageData(0, 0, canvas.width, canvas.height).data
    }))
  }
  const same = (a, b) => a.every((crop, i) => crop.length === b[i].length && crop.every((v, j) => v === b[i][j]))
  const reference = await read(screenshot)
  const blank = await read(idleScreenshot)
  for (const [i, group] of reference.entries()) {
    if (same(group, blank[i]) || !group.some(crop => crop.some((v, j) => v !== crop[j % 4]))) {
      throw new Error('Result pixel reference has no distinctive visible text')
    }
  }
  return { compare: async png => (await read(png)).map((group, i) => {
    let changed = 0, maxDelta = 0
    for (const [c, crop] of group.entries()) {
      const ref = reference[i][c]
      for (let j = 0; j < crop.length; j += 4) {
        const delta = Math.max(Math.abs(crop[j] - ref[j]), Math.abs(crop[j + 1] - ref[j + 1]), Math.abs(crop[j + 2] - ref[j + 2]))
        if (delta) { ++changed; maxDelta = Math.max(maxDelta, delta) }
      }
    }
    return { changed, maxDelta }
  }) }
}

async function measureRound(page, cdp, input, keyword, expected, elapsed) {
  const frames = []
  let ackFailed = false
  let captureActive = false
  const received = ({ data, metadata, sessionId }) => {
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => { ackFailed = true })
    frames.push({ data, seconds: metadata.timestamp })
  }
  const screenshot = async () => (await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data
  let observation, matcher
  assert.equal(await page.locator('#book-search-status').textContent(), IDLE)
  const idleScreenshot = await screenshot()
  cdp.on('Page.screencastFrame', received)
  try {
    await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
    captureActive = true
    observation = await page.evaluateHandle(observeRound, { keyword, finalStatus: expected.status, waiting: WAITING, loading: LOADING })
    await input.fill(keyword)
    await page.keyboard.press('Enter')
    const timing = await observation.evaluate(state => state.done)
    if (timing.error) throw new Error(timing.error)

    // Screenshot requests can force a repaint. Finish passive collection before
    // reading result geometry or requesting the reference image.
    const cutoff = await page.evaluate(async ({ enterMs, readyMs }) => {
      const epoch = () => performance.timeOrigin + performance.now()
      const target = Math.max(enterMs + 400, readyMs + 80)
      await new Promise(resolve => setTimeout(resolve, Math.max(0, target - epoch())))
      const time = epoch()
      return { time, clockSkew: Date.now() - time }
    }, timing)
    const candidates = frames.slice()
    await cdp.send('Page.stopScreencast')
    captureActive = false
    cdp.off('Page.screencastFrame', received)
    if (ackFailed) throw new Error('Invalid screencast delivery: frame acknowledgement failed')
    if (Math.abs(timing.clockSkew) > 5 || Math.abs(cutoff.clockSkew) > 5 ||
      Math.abs(cutoff.clockSkew - timing.clockSkew) > 5) throw new Error('Invalid reader frame clock drift')
    if (candidates.some(({ seconds }) => !Number.isFinite(seconds))) throw new Error('Invalid screencast delivery: missing frame timestamp')

    const geometry = await page.evaluate(checkScreen, expected)
    const reference = await screenshot()
    matcher = await page.evaluateHandle(createPixelMatcher, { screenshot: reference, idleScreenshot, geometry })
    const comparisons = []
    // PNG encoding finishes asynchronously. Compare only the frozen batch in
    // timestamp order, excluding frames before DOM result commit.
    candidates.sort((a, b) => a.seconds - b.seconds)
    for (const { seconds, data } of candidates) {
      const time = seconds * 1000
      if (time < timing.readyMs || time > cutoff.time + 1) continue
      const regions = await matcher.evaluate((ref, png) => ref.compare(png), data)
      comparisons.push({ frameMs: time - timing.enterMs, regions })
      if (regions.every(region => region.changed === 0)) {
        return { ms: elapsed(timing.enterMs, timing.loadingMs, timing.readyMs, seconds),
          loadingMs: timing.loadingMs - timing.enterMs, domMs: timing.readyMs - timing.enterMs }
      }
    }
    const relative = ms => Math.round((ms - timing.enterMs) * 100) / 100
    process.stderr.write('[reader-frame] ' + JSON.stringify({ loadingMs: relative(timing.loadingMs), domMs: relative(timing.readyMs),
      geometry, receivedMs: candidates.map(frame => relative(frame.seconds * 1000)), comparisons }) + '\n')
    throw new Error('No matching compositor frame')
  } finally {
    try {
      if (captureActive) await cdp.send('Page.stopScreencast')
    } finally {
      cdp.off('Page.screencastFrame', received)
      await observation?.dispose()
      await matcher?.dispose()
    }
  }
}

export async function measureReaderSearch(page, fixture, rounds, makeExpected, elapsed) {
  await page.getByRole('button', { name: '打开《合成性能样本》' }).click()
  const trigger = page.getByRole('button', { name: '搜索', exact: true })
  const input = page.getByLabel('搜索正文', { exact: true })
  const cdp = await page.context().newCDPSession(page)
  const measurements = []
  try {
    for (const { id, keyword, expected } of fixture.cases) {
      const oracle = makeExpected(fixture.text, keyword, expected)
      const samplesMs = []
      for (let round = 0; round < rounds; ++round) {
        try {
          await trigger.press('Enter')
          const { ms, loadingMs, domMs } = await measureRound(page, cdp, input, keyword, oracle, elapsed)
          await input.press('Escape')
          await input.waitFor({ state: 'detached' })
          samplesMs.push(ms)
          process.stderr.write('[reader] ' + id + ' ' + (round + 1) + '/' + rounds + ' ' + ms.toFixed(2) +
            ' ms (loading ' + loadingMs.toFixed(2) + ', DOM ' + domMs.toFixed(2) + ', frame lag ' + (ms - domMs).toFixed(2) + ')\n')
        } catch (error) {
          // Only a bounded diagnostic, never an Electron error with paths or page contents.
          const reason = String(error.message).split('\n')[0].replace(/^(?:page|jsHandle)\.evaluate(?:Handle)?: (?:Error: )?/, '')
          const safe = /^(?:invalid-enter|unexpected-status|result-timeout|Incorrect |Result |Missing visible|Capture and|Empty pixel|No matching|Invalid reader|Invalid screencast)/.test(reason)
          process.stderr.write('[reader] ' + id + ' ' + (round + 1) + '/' + rounds + ' FAILED ' + (safe ? reason.slice(0, 100) : 'browser assertion') + '\n')
          throw error
        }
      }
      measurements.push({ id, total: expected.total, samplesMs, correct: true })
    }
  } finally { await cdp.detach() }
  return measurements
}
