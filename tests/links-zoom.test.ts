import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ScreenZoom } from '../client/links/zoom.ts'

const centre = { x: 0, y: 0 }
const fit = { ...centre, scale: 1 }
function player() {
  const zoom = new ScreenZoom()
  zoom.resize(640, 360, 1920, 1080)
  return zoom
}
function tap(zoom: ScreenZoom, point: typeof centre, at: number) {
  zoom.begin(1, point, at)
  zoom.end(1, point, at + 40)
  zoom.cancel(1) // lostpointercapture normally follows pointerup
}

test('screen zoom: the source beneath an off-centre pinch follows its moving midpoint', () => {
  const zoom = player()
  zoom.begin(1, { x: -160, y: -40 }, 0)
  zoom.begin(2, { x: -40, y: -40 }, 10)
  assert.equal(zoom.begin(3, centre, 15), false)
  zoom.move(1, { x: -180, y: -10 })
  zoom.move(2, { x: 60, y: -10 })
  assert.deepEqual(zoom.view, { scale: 2, x: 140, y: 70 })
  assert.equal(-100 * zoom.view.scale + zoom.view.x, -60)
  assert.equal(-40 * zoom.view.scale + zoom.view.y, -10)
  zoom.end(2, { x: 60, y: -10 }, 30)
  zoom.cancel(2)
  zoom.move(1, { x: -170, y: -30 })
  assert.deepEqual(zoom.view, { scale: 2, x: 150, y: 50 })
  zoom.end(1, { x: -170, y: -30 }, 50)
  // The two lifts above are not the start of a double tap.
  tap(zoom, { x: -170, y: -30 }, 100)
  assert.equal(zoom.view.scale, 2)
})

test('screen zoom: double tap anchors at the selected point, pan is bounded, a second double tap resets', () => {
  const zoom = player()
  tap(zoom, { x: 140, y: -50 }, 0)
  tap(zoom, { x: 140, y: -50 }, 150)
  assert.deepEqual(zoom.view, { scale: 2.5, x: -210, y: 75 })
  zoom.begin(5, centre, 400)
  zoom.end(5, { x: 8000, y: -5000 }, 440)
  assert.deepEqual(zoom.view, { scale: 2.5, x: 480, y: -270 })
  tap(zoom, centre, 500)
  tap(zoom, centre, 600)
  assert.deepEqual(zoom.view, fit)
  zoom.begin(1, centre, 700)
  zoom.end(1, { x: -80, y: 20 }, 710)
  assert.deepEqual(zoom.view, fit)
})

test('screen zoom: an existing zoom can be pinched again and is clamped from 1× to 6×', () => {
  const zoom = player()
  tap(zoom, { x: -80, y: 20 }, 0)
  tap(zoom, { x: -80, y: 20 }, 100)
  zoom.begin(1, { x: 0, y: 10 }, 300)
  zoom.begin(2, { x: 100, y: 10 }, 320)
  zoom.move(1, { x: -50, y: -5 })
  zoom.move(2, { x: 100, y: -5 })
  assert.deepEqual(zoom.view, { scale: 3.75, x: 130, y: -65 })
  zoom.move(2, { x: 500, y: -5 })
  assert.equal(zoom.view.scale, 6)
  zoom.move(2, { x: -49, y: -5 })
  assert.deepEqual(zoom.view, fit)
  zoom.cancel()
  zoom.begin(1, centre, 400)
  zoom.begin(2, centre, 401)
  zoom.move(2, { x: 60, y: 0 })
  assert.deepEqual(zoom.view, fit)
  zoom.move(2, { x: 120, y: 0 })
  assert.equal(zoom.view.scale, 2)
})

test('screen zoom: cancelled and stale pointers, long taps, drags and distant taps cannot trigger a double tap', () => {
  const zoom = player()
  tap(zoom, centre, 0)
  zoom.begin(2, centre, 50)
  zoom.cancel(2)
  zoom.move(2, { x: 110, y: 140 })
  zoom.end(2, centre, 80)
  tap(zoom, centre, 120)
  tap(zoom, { x: 100, y: -20 }, 170)
  tap(zoom, { x: 100, y: -20 }, 650)
  zoom.begin(3, centre, 800)
  zoom.end(3, centre, 1201)
  zoom.begin(4, centre, 1250)
  zoom.move(4, { x: 30, y: 0 })
  zoom.end(4, centre, 1300)
  tap(zoom, centre, 1400)
  assert.deepEqual(zoom.view, fit)
  tap(zoom, centre, 1530)
  assert.equal(zoom.view.scale, 2.5)
  zoom.reset()
  assert.deepEqual(zoom.view, fit)
})

test('screen zoom: portrait letterboxes, fullscreen and rotation preserve the normalised focal point', () => {
  const zoom = player()
  zoom.resize(800, 400, 200, 400)
  tap(zoom, { x: 360, y: 100 }, 10)
  tap(zoom, { x: 360, y: 100 }, 120)
  // Tapping the side bar anchors the nearest image edge.
  assert.deepEqual(zoom.view, { scale: 2.5, x: -150, y: -150 })
  zoom.begin(1, centre, 300)
  zoom.resize(800, 400, 200, 400) // JPEG frame replaced at the same resolution
  zoom.move(1, { x: 60, y: 30 })
  assert.deepEqual(zoom.view, { scale: 2.5, x: -90, y: -120 })
  zoom.resize(400, 800, 200, 400)
  zoom.move(1, { x: -50, y: 120 }) // no stale pan after orientation change
  assert.deepEqual(zoom.view, { scale: 2.5, x: -180, y: -240 })
  zoom.resize(0, 0, 0, 0)
  assert.deepEqual(zoom.view, { scale: 2.5, x: -180, y: -240 })
  zoom.resize(400, 800, 400, 200)
  assert.deepEqual(zoom.view, { scale: 2.5, x: -180, y: -60 })
})
