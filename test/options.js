const test = require('brittle')
const PearMetrics = require('..')
const { METRICS_TOKEN, fakeSwarm } = require('./helpers')

test('requires at least one swarm', (t) => {
  t.exception(() => new PearMetrics(), /swarms is required/)
  t.exception(() => new PearMetrics({ swarms: {} }), /swarms is required/)
})

test('requires a version, storage and a valid token', (t) => {
  const swarms = { app: fakeSwarm() }

  const version = '1.0.0'
  const storage = 'x'

  t.exception(
    () => new PearMetrics({ swarms, storage, token: METRICS_TOKEN }),
    /version is required/
  )
  t.exception(
    () => new PearMetrics({ swarms, version, token: METRICS_TOKEN }),
    /storage is required/
  )
  t.exception(() => new PearMetrics({ swarms, version, storage }), /token is required/)
  t.exception(() => new PearMetrics({ swarms, version, storage, token: 'abc' }), /invalid token/)
})

test('refuses names that the collector would ignore', (t) => {
  const opts = {
    swarms: { app: fakeSwarm() },
    version: '1.0.0',
    storage: 'x',
    token: METRICS_TOKEN
  }

  for (const version of ['1.0.0-rc.1+build_2', 'v1']) {
    t.execution(() => new PearMetrics({ ...opts, version }), version)
  }
  for (const version of ['1/2', '1 0', '../x', '-1', 'x'.repeat(33), 100]) {
    t.exception(() => new PearMetrics({ ...opts, version }), /invalid version/)
  }
  for (const name of ['a/b', '', '__proto__x']) {
    t.exception(() => new PearMetrics({ ...opts, swarms: { [name]: fakeSwarm() } }), /swarm name/)
  }
})
