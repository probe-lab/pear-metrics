const { once } = require('events')
const fs = require('fs')
const test = require('brittle')
const b4a = require('b4a')
const PearMetrics = require('..')
const entry = require('../lib/entry')
const {
  APP_COLLECTOR,
  PUBLIC_TOKEN,
  localEntries,
  options,
  range,
  readLog,
  sleep
} = require('./helpers')

test('log: starts with a join entry, then sealed samples', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.is(metrics.key, null, 'no log before enable')
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await once(metrics, 'sample')
  await metrics.close()
  const [sample] = samples // the one at the opt-in

  const blocks = await readLog(metrics.storage, key)
  const [join, first] = blocks.map((block) => entry.unseal(block, key, APP_COLLECTOR))

  t.alike(join, { type: 'join' })
  t.alike(first, { type: 'sample', ...sample })
  t.absent(
    blocks.some((block) => b4a.toString(block).includes('natType')),
    'no readable content'
  )
})

test('log: with a public token, the entries are plain', async (t) => {
  const metrics = new PearMetrics(await options(t, { token: PUBLIC_TOKEN }))
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await once(metrics, 'sample')
  await metrics.close()
  const [sample] = samples // the one at the opt-in

  const blocks = await readLog(metrics.storage, key)
  const [join, first] = blocks.map((block) => JSON.parse(b4a.toString(block)))

  t.alike(join, { type: 'join', log: b4a.toString(key, 'hex') })
  t.alike(first, { type: 'sample', ...sample, log: b4a.toString(key, 'hex') })
})

test('log: an install keeps its log after a restart', async (t) => {
  const opts = await options(t)

  const before = new PearMetrics(opts)
  await before.enable()
  const first = before.key
  await once(before, 'sample')
  await before.close()

  const after = new PearMetrics(opts)
  await after.enable()
  const second = after.key
  await once(after, 'sample')
  await after.close()

  t.alike(second, first, 'same log')

  const blocks = await readLog(opts.storage, second)
  const types = blocks.map((block) => entry.unseal(block, second, APP_COLLECTOR).type)
  t.is(types.filter((type) => type === 'join').length, 1, 'one join entry')
  t.is(types[0], 'join', 'join entry first')
})

test('log: opt-out deletes the log, a new opt-in starts a new one', async (t) => {
  const metrics = new PearMetrics(await options(t))

  await metrics.enable()
  const first = metrics.key
  await once(metrics, 'sample')
  await metrics.disable()

  t.absent(fs.existsSync(metrics.storage), 'storage deleted')
  t.is(metrics.key, null)

  await metrics.enable()
  t.teardown(() => metrics.disable())
  t.unlike(metrics.key, first, 'new log key')
})

test('log: opt-out deletes a log from an earlier run', async (t) => {
  const opts = await options(t)

  const before = new PearMetrics(opts)
  await before.enable()
  await before.close()
  t.ok(fs.existsSync(opts.storage))

  const after = new PearMetrics(opts)
  await after.disable()

  t.absent(fs.existsSync(opts.storage), 'storage deleted')
})

test('log: a second enable at the same time waits for the first', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.close())

  const first = metrics.enable()
  await metrics.enable()

  t.ok(metrics.enabled, 'enabled after the second call')
  t.ok(metrics.key)
  await first
})

test('log: close during enable stops what enable started', async (t) => {
  const metrics = new PearMetrics(await options(t))

  const enabling = metrics.enable()
  await metrics.close()
  await enabling

  t.absent(metrics.enabled, 'not enabled')
  t.is(metrics.key, null, 'log closed')
})

test('log: enable after close does nothing', async (t) => {
  const metrics = new PearMetrics(await options(t))

  await metrics.close()
  await metrics.enable()

  t.absent(metrics.enabled, 'not enabled')
  t.absent(fs.existsSync(metrics.storage), 'no log created')
})

test('log: close writes a last sample', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await metrics.close()

  t.is(
    samples.length,
    2,
    'the sample at the opt-in and the last one, before the first interval ends'
  )

  const blocks = await readLog(metrics.storage, key)
  t.is(blocks.length, 3, 'join entry, the sample at the opt-in and the last sample')
  t.alike(entry.unseal(blocks[2], key, APP_COLLECTOR), { type: 'sample', ...samples[1] })
})

test('log: opt-out writes no last sample', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  let samples = 0
  metrics.on('sample', () => samples++)

  await metrics.enable()
  t.is(samples, 1, 'the sample at the opt-in')
  await metrics.disable()

  t.is(samples, 1, 'no sample at the opt-out')
})

test('log: keeps entries for 7 days by default', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.is(metrics.retention, 7 * 24 * 60 * 60_000)
})

test('log: drops the entries that are older than the retention, but not the join entry and the newest one', async (t) => {
  const metrics = new PearMetrics(await options(t, { retention: 300 }))

  await metrics.enable()
  const key = metrics.key
  await sleep(1500)
  await metrics.close()

  const kept = await localEntries(metrics.storage, key)
  const length = kept.at(-1) + 1
  t.is(kept[0], 0, 'the join entry stays')
  t.absent(kept.includes(1), 'the first sample is dropped')
  t.ok(kept.length > 2, `the newest samples stay (${kept.length - 1} of ${length - 1})`)
  t.alike(kept.slice(1), range(kept[1], length), 'only old entries are dropped')
})

test('log: drops entries from before a restart', async (t) => {
  const opts = await options(t, { retention: 600 })

  const before = new PearMetrics(opts)
  await before.enable()
  const key = before.key
  await sleep(400)
  await before.close()
  const length = (await localEntries(opts.storage, key)).length

  await sleep(700)
  const after = new PearMetrics(opts)
  await after.enable()
  await once(after, 'sample')
  await after.close()

  const kept = await localEntries(opts.storage, key)
  t.is(kept[0], 0, 'the join entry stays')
  t.absent(kept.includes(1), 'the first sample is dropped')
  t.ok(kept.at(-1) >= length, 'the new samples stay')
})
