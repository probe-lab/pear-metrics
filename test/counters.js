const { once } = require('events')
const test = require('brittle')
const PearMetrics = require('..')
const { options } = require('./helpers')

test('counters: count from 0 at enable, totals since then', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())

  const started = metrics.counter('games_started_total')
  const ended = metrics.counter('games_ended_total', { labels: { result: ['win', 'loss'] } })

  started.inc()
  await metrics.enable()
  t.alike(
    (await once(metrics, 'sample'))[0].app,
    { games_started_total: 0, games_ended_total: { result: { win: 0, loss: 0 } } },
    'each count is in the sample from the start, and counts before enable() are gone'
  )

  started.inc()
  started.inc(2)
  ended.inc({ result: 'win' })
  ended.inc({ result: 'loss' }, 3)
  const [first] = await once(metrics, 'sample')
  t.alike(first.app, {
    games_started_total: 3,
    games_ended_total: { result: { win: 1, loss: 3 } }
  })

  started.inc()
  const [second] = await once(metrics, 'sample')
  t.is(second.app.games_started_total, 4, 'a running total')
})

test('counters: a counter added after enable starts at 0', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())

  await metrics.enable()
  const later = metrics.counter('later_total')
  later.inc()
  const [sample] = await once(metrics, 'sample')
  t.alike(sample.app, { later_total: 1 })
})

test('counters: start again at 0 after a restart', async (t) => {
  const opts = await options(t)
  const metrics = new PearMetrics(opts)
  const counter = metrics.counter('games_started_total')

  await metrics.enable()
  counter.inc(5)
  await once(metrics, 'sample')
  await metrics.close()

  await metrics.enable()
  t.teardown(() => metrics.disable())
  counter.inc()
  const [sample] = await once(metrics, 'sample')
  t.is(sample.app.games_started_total, 1)
})

test('counters: more than one label, in the order of the declaration', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())

  const ended = metrics.counter('games_ended_total', {
    labels: { result: ['win', 'loss'], mode: ['solo', 'duo'] }
  })
  await metrics.enable()
  ended.inc({ mode: 'duo', result: 'win' })

  const [sample] = await once(metrics, 'sample')
  t.alike(sample.app.games_ended_total, {
    result: {
      win: { mode: { solo: 0, duo: 1 } },
      loss: { mode: { solo: 0, duo: 0 } }
    }
  })
})

test('counters: names that every object has', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())

  const counter = metrics.counter('odd_total', {
    labels: { constructor: ['toString', 'valueOf'] }
  })
  await metrics.enable()
  counter.inc({ constructor: 'toString' })

  const [sample] = await once(metrics, 'sample')
  t.alike(sample.app.odd_total, { constructor: { toString: 1, valueOf: 0 } })
})

test('counters: refuse names that are not Prometheus counter names', async (t) => {
  const metrics = new PearMetrics(await options(t))

  for (const name of [
    'games',
    'games-started_total',
    '_total',
    '1_total',
    'x'.repeat(27) + '_total'
  ]) {
    t.exception(() => metrics.counter(name), /invalid counter name/, name)
  }
  t.execution(() => metrics.counter('x'.repeat(26) + '_total'), '32 characters')

  metrics.counter('games_total')
  t.exception(() => metrics.counter('games_total'), /counter exists/)
})

test('counters: refuse labels without a fixed list of values', async (t) => {
  const metrics = new PearMetrics(await options(t))
  const counter = (labels) => () => metrics.counter('a_total', { labels })

  t.exception(counter({ 'a-b': ['x'] }), /invalid label name/)
  t.exception(counter({ version: ['x'] }), /invalid label name/, 'the collector adds it')
  t.exception(counter({ result: [] }), /needs a list of values/)
  t.exception(counter({ result: 'win' }), /needs a list of values/)
  t.exception(counter({ result: ['a/b'] }), /invalid value/)
  t.exception(counter({ result: ['win', 'win'] }), /a value twice/)
})

test('counters: inc refuses values that are not declared', async (t) => {
  const metrics = new PearMetrics(await options(t))
  const plain = metrics.counter('plain_total')
  const ended = metrics.counter('ended_total', { labels: { result: ['win', 'loss'] } })

  t.exception(() => plain.inc(-1), /invalid increment/)
  t.exception(() => plain.inc(1.5), /invalid increment/)
  t.exception(() => plain.inc({ result: 'win' }), /invalid labels/)
  t.exception(() => ended.inc(), /invalid labels/)
  t.exception(() => ended.inc({ result: 'alice' }), /invalid value of label result: alice/)
  t.exception(() => ended.inc({ result: 'win', extra: 'x' }), /invalid labels/)
  t.exception(() => ended.inc(null), /invalid labels/)
})

test('counters: refuse more counts than a sample can hold', async (t) => {
  const metrics = new PearMetrics(await options(t))
  const values = Array.from({ length: 100 }, (_, i) => 'v' + i)

  t.exception(
    () => metrics.counter('big_total', { labels: { a: values, b: values, c: values } }),
    /too many app counters/,
    'without making each count first'
  )

  let added = 0
  try {
    for (let i = 0; i < 1000; i++) {
      metrics.counter('c' + i + '_total')
      added++
    }
  } catch (err) {
    t.ok(/too many app counters/.test(err.message))
  }
  t.ok(added > 10, added + ' counters fit')

  // The largest sample still fits in an entry
  await metrics.enable()
  t.teardown(() => metrics.disable())
  const [sample] = await once(metrics, 'sample')
  t.is(Object.keys(sample.app).length, added, 'the refused counter is not in the sample')
})
