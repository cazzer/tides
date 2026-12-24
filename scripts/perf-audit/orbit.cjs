// Orbits Earth at a few altitudes the way a visitor would (zoom, hold, drag
// out, stop, drag back) and reports what each leg cost: frame times, CPU by
// process, GPU ms, memory, and what the streamed tiles fetched against what
// they drew. See README.md.
//
//   PLAYWRIGHT_CORE=... BASE_URL=http://localhost:5391/tides/ node orbit.cjs
//   PHONE=1            390x844 @3, iPhone UA and touch (the touch tile budget)
//   MODE=profile       CPU self time per function while moving (no frame times)
//   MODE=shots         a filmstrip of each leg into OUT (no numbers)
//   KM=60,15           a subset of the altitudes
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')

const PHONE = !!process.env.PHONE
const MODE = process.env.MODE || 'measure'
const BASE = process.env.BASE_URL || 'http://localhost:5391/tides/'
const OUT = process.env.OUT || path.join(require('os').tmpdir(), 'tides-orbit')
const LAT = +(process.env.LAT ?? 36.1), LON = +(process.env.LON ?? -112.1)
const LEGS = [
  { km: 3000, tilt: 0 }, { km: 400, tilt: 0 }, { km: 150, tilt: 0 }, { km: 60, tilt: 20 }, { km: 15, tilt: 50 },
].filter((l) => !process.env.KM || process.env.KM.split(',').map(Number).includes(l.km))
// Ground swept a second, in altitudes: a steady drag.
const SWEEP = +(process.env.SWEEP ?? 0.5)
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

function chromeExe() {
  if (process.env.CHROME) return process.env.CHROME
  const root = process.env.HOME + '/Library/Caches/ms-playwright/'
  const dir = root + fs.readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort().pop() + '/'
  return dir + fs.readdirSync(dir).find((d) => d.startsWith('chrome-')) + '/chrome-headless-shell'
}

const BUFFERS = `(() => {
  const P = WebGL2RenderingContext.prototype, bound = new Map(), sizes = (window.__bufferSizes = new Map())
  let vao = null
  const bind = P.bindBuffer; P.bindBuffer = function (t, b) { bound.set(t, b); return bind.apply(this, arguments) }
  const data = P.bufferData; P.bufferData = function (t, d) { const b = bound.get(t); if (b) sizes.set(b, typeof d === 'number' ? d : d ? d.byteLength : 0); return data.apply(this, arguments) }
  const del = P.deleteBuffer; P.deleteBuffer = function (b) { sizes.delete(b); return del.apply(this, arguments) }
})()`

// In the page: a movable pose, and a per-frame recorder.
function drive() {
  const { THREE: T, store, gl, root } = window.__ppProbe
  const d = Math.PI / 180
  const O = (window.__orbit = { pose: null, move: null, frames: [], tiles: null, recording: false })
  let ground = null
  window.__mainPose = (camera) => {
    if (!O.pose) return
    if (O.move) O.move(performance.now())
    const pose = O.pose
    const earth = store.getState().earth?.current
    if (!earth) return
    if (!ground?.parent) { ground = null; earth.traverse((o) => { if (!ground && o.isMesh && o.material?.isMeshPhongMaterial) ground = o }) }
    ground.updateWorldMatrix(true, false)
    const c = new T.Vector3().setFromMatrixPosition(ground.matrixWorld)
    if (!ground.geometry.boundingSphere) ground.geometry.computeBoundingSphere()
    const R = ground.geometry.boundingSphere.radius * ground.getWorldScale(new T.Vector3()).x
    const la = pose.lat * d, lo = pose.lon * d
    const up = new T.Vector3(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo)).transformDirection(ground.matrixWorld)
    const pos = c.clone().addScaledVector(up, R + (pose.km * R) / 6371)
    const north = new T.Vector3(0, 1, 0).transformDirection(ground.matrixWorld)
    const n2 = north.clone().addScaledVector(up, -north.dot(up)).normalize()
    camera.position.copy(pos)
    camera.up.copy(north)
    camera.lookAt(pos.clone().addScaledVector(up, -Math.cos(pose.tilt * d)).addScaledVector(n2, Math.sin(pose.tilt * d)))
    camera.updateMatrixWorld()
  }
  const ease = (x) => x * x * (3 - 2 * x)
  O.go = (to, ms) => new Promise((done) => {
    const from = O.pose ?? to, t0 = performance.now()
    O.move = (now) => {
      const x = Math.min(1, (now - t0) / ms), e = ease(x)
      O.pose = { lat: from.lat + (to.lat - from.lat) * e, lon: from.lon + (to.lon - from.lon) * e, tilt: from.tilt + (to.tilt - from.tilt) * e, km: Math.exp(Math.log(from.km) + (Math.log(to.km) - Math.log(from.km)) * e) }
      if (x >= 1) { O.move = null; done() }
    }
  })
  // The tiles' lives: which were loaded, which were ever drawn, and when.
  const life = (O.life = new Map())
  const attach = () => {
    let found = null
    store.getState().earth?.current?.traverse((o) => { if (o.name === 'surface-tiles') found = o.userData.tiles })
    if (found === O.tiles) return
    O.tiles = found
    O.mounts = (O.mounts ?? 0) + (found ? 1 : 0)
    if (!found) return
    found.addEventListener('load-model', ({ tile }) => life.set(tile, { at: performance.now(), drawn: null, gone: null, level: tile.internal?.depth }))
    found.addEventListener('tile-visibility-change', ({ tile, visible }) => { const l = life.get(tile); if (l && visible && l.drawn === null && found.group.visible) l.drawn = performance.now() })
    found.addEventListener('dispose-model', ({ tile }) => { const l = life.get(tile); if (l) l.gone = performance.now() })
  }
  const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
  O.q = q
  let last = null, n = 0
  const pending = (tq) => (tq ? (tq.items?.length ?? 0) + (tq.currJobs ?? 0) : 0)
  O.busy = () => { const t = O.tiles; return t ? (t.stats?.queued ?? 0) + (t.stats?.downloading ?? 0) + (t.stats?.parsing ?? 0) : 0 }
  const tick = (now) => {
    if (n % 6 === 0) attach()
    if (O.recording && last !== null) {
      const f = { dt: now - last, dpr: gl.getPixelRatio() }
      const t = O.tiles
      if (t && n % 3 === 0) {
        const errs = []; for (const v of t.visibleTiles) if (v.traversal) errs.push(v.traversal.error)
        Object.assign(f, { visible: t.visibleTiles.size, active: t.activeTiles.size, shown: t.group.visible, cached: t.lruCache.itemSet.size, used: t.lruCache.usedSet.size, bytes: t.lruCache.cachedBytes, max: t.lruCache.maxBytesSize, busy: O.busy(), target: t.errorTarget, e50: q(errs, 0.5), e90: q(errs, 0.9) })
      }
      O.frames.push(f)
    }
    last = now; n++
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10)
  O.summary = (frames, gpu) => {
    const dts = frames.map((f) => f.dt), ts = frames.filter((f) => f.visible != null)
    const max = (k) => (ts.length ? Math.max(...ts.map((f) => f[k])) : null)
    const med = (k) => r1(q(ts.map((f) => f[k]).filter((v) => v != null), 0.5))
    return {
      fps: r1((1000 * dts.length) / dts.reduce((a, b) => a + b, 0)), p50: r1(q(dts, 0.5)), p95: r1(q(dts, 0.95)), p99: r1(q(dts, 0.99)), worst: r1(Math.max(...dts)),
      over20: dts.filter((x) => x > 20).length, over50: dts.filter((x) => x > 50).length, frames: dts.length, dpr: q(frames.map((f) => f.dpr), 0.5),
      gpu50: r1(q(gpu, 0.5)), gpu95: r1(q(gpu, 0.95)),
      tiles: ts.length ? { shown: ts.some((f) => f.shown), visible: med('visible'), active: med('active'), used: med('used'), cached: max('cached'), cacheMB: r1(max('bytes') / 1048576), capMB: r1(max('max') / 1048576), busyMax: max('busy'), target: med('target'), e50: med('e50'), e90: med('e90') } : null,
    }
  }
  O.record = async (promise) => {
    O.frames = []; const g0 = window.__pp.appGpuMs.length; O.recording = true
    await promise; O.recording = false
    return O.summary(O.frames, window.__pp.appGpuMs.slice(g0))
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  O.wait = wait
  // Until no tile has been queued, downloading or parsing for half a second.
  O.settle = async (cap) => { const t0 = performance.now(); let quiet = null; while (performance.now() - t0 < cap) { if (O.busy() === 0) { quiet ??= performance.now(); if (performance.now() - quiet > 500) return Math.round(quiet - t0) } else quiet = null; await wait(50) } return -cap }
  O.lives = () => { const a = [...life.values()]; const lag = a.filter((l) => l.drawn !== null).map((l) => l.drawn - l.at); return { loaded: a.length, drawn: a.filter((l) => l.drawn !== null).length, disposed: a.filter((l) => l.gone !== null).length, neverDrawnDisposed: a.filter((l) => l.gone !== null && l.drawn === null).length, loadToDraw50: r1(q(lag, 0.5)), loadToDraw90: r1(q(lag, 0.9)), mounts: O.mounts ?? 0 } }
  O.memory = () => { const m = window.__pp.memory(); let b = 0; for (const s of window.__bufferSizes.values()) b += s; const i = gl.info; return { glTexturesMB: m.textures, renderbuffersMB: m.renderbuffers, buffersMB: r1(b / 1048576), liveTextures: m.liveTextures, uploadedMB: m.uploaded, programs: i.programs.length, geometries: i.memory.geometries, calls: root().gl.info.render.calls, byFormat: m.byFormat } }
  return true
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const { INIT_SCRIPT, PROBE_SCRIPT } = await import(path.resolve(__dirname, '../phone-perf/inpage.mjs'))
  const browser = await chromium.launch({ executablePath: chromeExe(), args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info'] })
  try {
    const context = await browser.newContext(PHONE
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE }
      : { viewport: { width: 1512, height: 860 }, deviceScaleFactor: 2 })
    const page = await context.newPage()
    page.on('pageerror', (e) => console.error('pageerror:', String(e).slice(0, 300)))
    await page.addInitScript(INIT_SCRIPT)
    await page.addInitScript(BUFFERS)
    const cdp = await context.newCDPSession(page)
    const top = await browser.newBrowserCDPSession()
    await cdp.send('Network.enable'); await cdp.send('Performance.enable')
    // What came over the wire, by host.
    const requests = new Map(), seen = new Map(); let net = {}
    const count = (host) => (net[host] ??= { requests: 0, repeats: 0, cancelled: 0, failed: 0, MB: 0 })
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => { if (!/^http/.test(request.url)) return; const u = new URL(request.url); requests.set(requestId, u.host); const c = count(u.host); c.requests++; if (seen.has(request.url)) c.repeats++; seen.set(request.url, 1) })
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => { const h = requests.get(requestId); if (h) count(h).MB += encodedDataLength / 1048576 })
    cdp.on('Network.loadingFailed', ({ requestId, canceled }) => { const h = requests.get(requestId); if (h) canceled ? count(h).cancelled++ : count(h).failed++ })
    const takeNet = () => { const n = net; net = {}; for (const c of Object.values(n)) c.MB = +c.MB.toFixed(1); return n }
    const cpu = async () => { const { processInfo } = await top.send('SystemInfo.getProcessInfo'); return processInfo }
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
    const footprint = (pid) => { try { const m = /phys_footprint:\s+([\d.]+)\s*(KB|MB|GB)/.exec(execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' })); return m ? Math.round(+m[1] * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]]) : null } catch { return null } }
    const processes = async () => { const o = {}; for (const p of await cpu()) if (p.type === 'renderer' || p.type === 'GPU') { const k = p.type === 'GPU' ? 'gpuProcMB' : 'rendererMB'; o[k] = Math.max(o[k] ?? 0, footprint(p.id) ?? 0) } return o }
    // CPU share of each process and of the main thread over an async step.
    const costed = async (fn) => {
      const a = await cpu(), m0 = await metrics(), t0 = Date.now()
      const r = await fn()
      const secs = (Date.now() - t0) / 1000, b = await cpu(), m1 = await metrics()
      const share = (type) => +((100 * b.filter((p) => p.type === type).reduce((s, p) => s + p.cpuTime - (a.find((x) => x.id === p.id)?.cpuTime ?? 0), 0)) / secs).toFixed(0)
      const per = (k) => +((1000 * (m1[k] - m0[k])) / (r.frames || 1)).toFixed(2)
      return { ...r, cpu: { renderer: share('renderer'), gpuProc: share('GPU'), mainMsPerFrame: per('TaskDuration'), scriptMsPerFrame: per('ScriptDuration') }, heapMB: Math.round(m1.JSHeapUsedSize / 1048576) }
    }

    const params = new URLSearchParams({ t: '2026-03-20T19:00:00Z', weather: 'static', focus: 'earth' })
    for (const [k, v] of new URLSearchParams(process.env.PARAMS || '')) params.set(k, v)
    await page.goto(`${BASE}?${params}`)
    await page.waitForFunction(() => window.__ppHandles?.getState && !document.querySelector('.loading-overlay'), null, { timeout: 60000 })
    await page.evaluate(PROBE_SCRIPT)
    await page.evaluate(`(${drive.toString()})()`)
    await page.waitForTimeout(6000)

    const results = []
    const emit = (r) => { results.push(r); console.log(JSON.stringify(r)) }
    const info = await page.evaluate(() => { const i = window.__ppProbe.info(); return { quality: i.quality, dpr: i.dpr, canvas: i.canvas, renderer: i.renderer } })
    console.error(JSON.stringify(info))
    if (MODE === 'measure') emit({ leg: 'start', ...(await costed(() => page.evaluate(() => __orbit.record(__orbit.wait(4000))))), memory: await page.evaluate(() => __orbit.memory()), ...(await processes()), net: takeNet() })
    const shot = async (name) => { await page.screenshot({ path: `${OUT}/${PHONE ? 'phone' : 'desktop'}-${name}.jpg`, type: 'jpeg', quality: 80 }) }
    await page.evaluate((p) => { __orbit.pose = p }, { lat: LAT, lon: LON, km: 8000, tilt: 0 })
    await page.waitForTimeout(500)

    const profiled = async (fn) => {
      await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start')
      await fn()
      const { profile } = await cdp.send('Profiler.stop')
      const self = new Map(), byId = new Map(profile.nodes.map((n) => [n.id, n]))
      let total = 0
      profile.samples.forEach((id, i) => { const f = byId.get(id).callFrame, dt = profile.timeDeltas[i] / 1000; total += dt; const k = `${f.functionName || '(anon)'} ${f.url.split('/').pop().split('?')[0]}:${f.lineNumber + 1}`; self.set(k, (self.get(k) || 0) + dt) })
      // Inclusive time: each function once per stack.
      const kids = new Map(profile.nodes.map((n) => [n.id, n.children ?? []])), hits = new Map()
      profile.samples.forEach((id, i) => hits.set(id, (hits.get(id) || 0) + profile.timeDeltas[i] / 1000))
      const incl = new Map()
      const walk = (id, stack) => { const f = byId.get(id).callFrame, k = `${f.functionName || '(anon)'} ${f.url.split('/').pop().split('?')[0]}:${f.lineNumber + 1}`; const fresh = !stack.has(k); if (fresh) stack.add(k); let t = hits.get(id) || 0; for (const c of kids.get(id)) t += walk(c, stack); if (fresh) { stack.delete(k); incl.set(k, (incl.get(k) || 0) + t) } return t }
      walk(profile.nodes[0].id, new Set())
      const pct = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${((100 * v) / total).toFixed(1)}% ${k}`)
      return { ms: Math.round(total), self: pct(self, 28), inclusive: pct(incl, 45) }
    }

    for (const { km, tilt } of LEGS) {
      const at = { lat: LAT, lon: LON, km, tilt }
      const secs = 4, away = { ...at, lon: LON + (km * SWEEP * secs) / (111.2 * Math.cos((LAT * Math.PI) / 180)) }
      const go = (to, ms) => page.evaluate(([p, m]) => __orbit.go(p, m), [to, ms])
      if (MODE === 'shots') {
        const film = async (tag, to, ms, n) => { for (let i = 1; i <= n; i++) { const from = await page.evaluate(() => __orbit.pose); const f = 1 / (n - i + 1); await go({ lat: from.lat + (to.lat - from.lat) * f, lon: from.lon + (to.lon - from.lon) * f, tilt: from.tilt + (to.tilt - from.tilt) * f, km: from.km * (to.km / from.km) ** f }, ms / n); await shot(`${String(km).padStart(4, '0')}km-${tag}${i}`) } }
        await film('1zoom', at, 2500, 3)
        await page.waitForTimeout(1000); await shot(`${String(km).padStart(4, '0')}km-2after1s`)
        await page.evaluate(() => __orbit.settle(10000)); await page.waitForTimeout(500); await shot(`${String(km).padStart(4, '0')}km-3settled`)
        await film('4drag', away, secs * 1000, 3)
        await page.evaluate(() => __orbit.settle(10000)); await shot(`${String(km).padStart(4, '0')}km-5rest`)
        continue
      }
      if (MODE === 'profile') {
        await go(at, 2500); await page.evaluate(() => __orbit.settle(8000))
        emit({ leg: `${km}km drag`, ...(await profiled(async () => { await go(away, secs * 1000); await go(at, secs * 1000) })) })
        continue
      }
      const rec = (to, ms) => costed(() => page.evaluate(([p, m]) => __orbit.record(__orbit.go(p, m)), [to, ms]))
      const before = await page.evaluate(() => __orbit.lives())
      const zoom = await rec(at, 2500)
      const settleMs = await page.evaluate(() => __orbit.settle(10000))
      emit({ leg: `${km}km zoom-in`, ...zoom, settleMs, net: takeNet() })
      emit({ leg: `${km}km hold`, ...(await costed(() => page.evaluate(() => __orbit.record(__orbit.wait(2500))))), net: takeNet() })
      const out = await rec(away, secs * 1000)
      emit({ leg: `${km}km drag out`, ...out, settleMs: await page.evaluate(() => __orbit.settle(10000)), net: takeNet() })
      const back = await rec(at, secs * 1000)
      const lives = await page.evaluate(() => __orbit.lives())
      emit({ leg: `${km}km drag back`, ...back, settleMs: await page.evaluate(() => __orbit.settle(10000)), net: takeNet(), lives: Object.fromEntries(Object.entries(lives).map(([k, v]) => [k, /loadTo|mounts/.test(k) ? v : v - before[k]])), memory: await page.evaluate(() => __orbit.memory()), ...(await processes()) })
    }
    fs.writeFileSync(`${OUT}/${PHONE ? 'phone' : 'desktop'}-${MODE}.json`, JSON.stringify({ info, results }, null, 1))
  } finally {
    await browser.close()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
