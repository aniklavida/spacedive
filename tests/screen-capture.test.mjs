import assert from 'node:assert/strict'
import test from 'node:test'
import { captureScreen } from '../desktop/screen-capture.mjs'
import { planFromText } from '../desktop/text-planner.mjs'

const MASK = 239
const FILL = 17

// A desktop with one 800x600 screen (id 5) and a second source (id 9) we must ignore.
function stage({ areaBounds, hudRects }) {
  const display = {
    id: 5,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    size: { width: 800, height: 600 },
  }
  const hud = { getBounds: () => hudRects.shift() }
  const cropped = []
  const wholeScreen = {
    isEmpty: () => false,
    getSize: () => display.size,
    crop(rect) {
      cropped.push(rect)
      return { toBitmap: () => Buffer.alloc(rect.width * rect.height * 4, FILL) }
    },
  }
  const painted = []
  const platform = {
    desktopCapturer: {
      getSources: async () => [
        { display_id: '9', thumbnail: null },
        { display_id: '5', thumbnail: wholeScreen },
      ],
    },
    nativeImage: {
      createFromBitmap(bitmap, { width, height }) {
        painted.push({ bitmap, width, height })
        return { toJPEG: () => Buffer.from('jpeg-bytes') }
      },
    },
    screen: { getAllDisplays: () => [display, {}] },
  }
  const session = { display, requireSameDisplay() {} }
  const grab = () => captureScreen(platform, session, hud, areaBounds, new AbortController().signal)
  return { platform, grab, cropped, painted, wholeScreen }
}

test('capture crops the selected area and whites out the control bar at both of its positions', async () => {
  const area = { x: 100, y: 60, width: 160, height: 110 }
  const { grab, cropped, painted } = stage({
    areaBounds: area,
    hudRects: [
      { x: 100, y: 60, width: 24, height: 24 },
      { x: 230, y: 150, width: 18, height: 18 },
    ],
  })
  const result = await grab()
  assert.equal(result, `data:image/jpeg;base64,${Buffer.from('jpeg-bytes').toString('base64')}`)
  assert.deepEqual(cropped, [area])
  const [{ bitmap, width, height }] = painted
  assert.deepEqual([width, height], [160, 110])
  const at = (x, y) => bitmap[4 * (y * width + x)]
  assert.equal(at(5, 5), MASK) // first position, top-left corner of the area
  assert.equal(at(135, 95), MASK) // second position, near the bottom-right
  assert.equal(at(60, 50), FILL) // untouched middle
})

test('capture fails with a main-screen message if the display source is missing or has no image', async () => {
  const area = { x: 100, y: 60, width: 160, height: 110 }
  const { platform, grab, wholeScreen } = stage({
    areaBounds: area,
    hudRects: Array.from({ length: 4 }, () => ({ x: 100, y: 60, width: 24, height: 24 })),
  })
  platform.desktopCapturer.getSources = async () => [{ display_id: '9', thumbnail: wholeScreen }]
  await assert.rejects(grab(), /main screen/)
  platform.desktopCapturer.getSources = async () => [{ display_id: '5', thumbnail: null }]
  await assert.rejects(grab(), /main screen/)
})

test('area layout helpers refuse a malformed selection or unusable video size', async () => {
  const { areaLayout, cropToArea } = await import('../core/area-view.mjs')
  const display = { x: 0, y: 0, width: 1920, height: 1080 }
  const bar = { x: 0, y: 0, width: 120, height: 60 }
  assert.throws(() => cropToArea(display, [0, 0, 300, 300]), /Select a screen area/)
  assert.throws(
    () => areaLayout({ display, areaBounds: null, panel: bar }, Infinity, Infinity),
    /proportions/,
  )
  assert.throws(
    () => areaLayout({ display: { ...display, width: 0 }, areaBounds: null, panel: bar }, 1920, 1080),
    /proportions/,
  )
})

test('only OCR labels from the selected area reach the text model, never pixels or settings', async () => {
  let seenBody
  await planFromText(
    {
      model: 'deepseek-v4.1-flash',
      responses: 'https://example.invalid/v1/responses',
      token: 'throwaway-credential',
    },
    {
      history: [],
      memory: [],
      goal: 'read',
      config: { areaBounds: { displayId: 'second-monitor' }, readText: true },
    },
    [{ text: 'hello', x: 40, y: 75, width: 30, height: 18 }],
    new AbortController().signal,
    async (_url, init) => {
      seenBody = init.body
      return Response.json({
        choices: [{ message: { content: '{"actions":[{"name":"done","text":"fine"}]}' } }],
      })
    },
  )
  assert.doesNotMatch(seenBody, /second-monitor|throwaway-credential|data:image|image_url/)
  const user = JSON.parse(JSON.parse(seenBody).messages[1].content)
  assert.deepEqual(user.screenText, [[['t0', 'hello', 40, 75]]])
})
