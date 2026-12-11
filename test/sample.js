const { once } = require('events')
const test = require('brittle')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const PearMetrics = require('..')
const { fakeSwarm, options, sleep } = require('./helpers')

test('is off until enabled, and off again after disable', async (t) => {
  const metrics = new PearMetrics(await options(t))
  let samples = 0
  metrics.on('sample', () => samples++)

  await sleep(50)
  t.is(samples, 0, 'no samples before enable')

  await metrics.enable()
  await once(metrics, 'sample')
  await metrics.disable()

  const before = samples
  await sleep(50)
  t.is(samples, before, 'no samples after disable')
})

test('samples at once on opt-in, without waiting for the interval', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  t.teardown(() => metrics.disable())
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()

  t.is(samples.length, 1, 'one sample before enable() returns')
  t.is(samples[0].swarms.app.connects.client.attempted, 0, 'no counts yet')
})

test('counts only what happens after the opt-in', async (t) => {
  const swarm = fakeSwarm()
  const metrics = new PearMetrics(await options(t, { swarms: { app: swarm } }))
  t.teardown(() => metrics.disable())

  swarm.stats.connects.client.attempted = 5
  swarm.dht.stats.requests.timeouts = 7
  await metrics.enable()
  swarm.stats.connects.client.attempted += 2
  swarm.dht.stats.punches.random += 1

  const [sample] = await once(metrics, 'sample')

  t.is(sample.swarms.app.connects.client.attempted, 2)
  t.is(sample.dht.app.requests.timeouts, 0)
  t.is(sample.dht.app.punches.random, 1)
})

test('counters are totals since start', async (t) => {
  const swarm = fakeSwarm()
  const opts = await options(t, { swarms: { app: swarm } })
  const metrics = new PearMetrics(opts)

  const before = Date.now()
  await metrics.enable()
  swarm.stats.connects.client.opened += 2
  const [first] = await once(metrics, 'sample')
  swarm.stats.connects.client.opened += 1
  const [second] = await once(metrics, 'sample')
  await metrics.close()

  t.is(first.swarms.app.connects.client.opened, 2)
  t.is(second.swarms.app.connects.client.opened, 3)
  t.ok(first.start >= before && first.start <= first.time, 'time of the opt-in')
  t.is(second.start, first.start)

  await sleep(5)
  const restarted = new PearMetrics(opts)
  t.teardown(() => restarted.disable())
  await restarted.enable()
  swarm.stats.connects.client.opened += 4
  const [third] = await once(restarted, 'sample')

  t.is(third.swarms.app.connects.client.opened, 4, 'from 0 after a restart')
  t.ok(third.start > second.start, 'with a new start')
})

test('measures each named swarm, and a shared DHT node once', async (t) => {
  const game = fakeSwarm()
  const updater = fakeSwarm()
  const chat = fakeSwarm({ dht: game.dht }) // shares the game swarm's node
  const swarms = { game, updater, chat }
  const metrics = new PearMetrics(await options(t, { swarms }))
  t.teardown(() => metrics.disable())

  await metrics.enable()
  game.stats.connects.client.attempted += 1
  chat.stats.connects.client.attempted += 3
  game.dht.stats.requests.responses += 4
  updater.dht.stats.requests.responses += 5
  updater.dht.firewalled = false

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample.swarms), ['game', 'updater', 'chat'])
  t.is(sample.swarms.game.connects.client.attempted, 1)
  t.is(sample.swarms.chat.connects.client.attempted, 3)
  t.alike(Object.keys(sample.dht), ['game', 'updater'], 'one entry per DHT node')
  t.is(sample.dht.game.requests.responses, 4)
  t.is(sample.dht.updater.requests.responses, 5)
  t.is(sample.dht.updater.natType, 'open')
  t.is(sample.dht.game.natType, 'consistent')
})

test('has only the listed fields', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample).sort(), [
    'app',
    'dht',
    'loopLag',
    'platform',
    'process',
    'start',
    'swarms',
    'time',
    'version'
  ])
  t.alike(Object.keys(sample.swarms.app), ['connects'])
  t.alike(Object.keys(sample.dht.app).sort(), [
    'firewalled',
    'natType',
    'punches',
    'requests',
    'sends'
  ])
  t.absent(JSON.stringify(sample).includes('203.0.113.7'), 'no IP address')
})

test('derives the NAT type', async (t) => {
  const cases = [
    [{ firewalled: false }, 'open'],
    [{ firewalled: true, randomized: true, port: 0 }, 'random'],
    [{ firewalled: true }, 'consistent'],
    [{ firewalled: true, host: null, port: 0 }, 'unknown']
  ]

  for (const [state, expected] of cases) {
    const swarm = fakeSwarm()
    Object.assign(swarm.dht, state)
    const metrics = new PearMetrics(await options(t, { swarms: { app: swarm } }))
    await metrics.enable()
    const [sample] = await once(metrics, 'sample')
    await metrics.disable()
    t.is(sample.dht.app.natType, expected)
  }
})

test('measures a blocked event loop', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 300 }))
  t.teardown(() => metrics.disable())
  await metrics.enable()
  const sample = once(metrics, 'sample')

  await sleep(30)
  const end = Date.now() + 150
  while (Date.now() < end);

  const [{ loopLag }] = await sample

  t.ok(loopLag.p99 >= 100, `p99 ${loopLag.p99} ms shows the block`)
  t.ok(loopLag.p50 < 100, `p50 ${loopLag.p50} ms does not`)
})

test('counts real connections between two swarms', async (t) => {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  const server = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const client = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const serverMetrics = new PearMetrics(
    await options(t, { swarms: { app: server }, interval: 100 })
  )
  const clientMetrics = new PearMetrics(
    await options(t, { swarms: { app: client }, interval: 100 })
  )

  t.teardown(
    async () => {
      await serverMetrics.disable()
      await clientMetrics.disable()
      await client.destroy()
      await server.destroy()
    },
    { order: -1 }
  )

  server.on('connection', (conn) => conn.on('error', () => {}))
  client.on('connection', (conn) => conn.on('error', () => {}))

  await serverMetrics.enable()
  await clientMetrics.enable()

  const topic = Buffer.alloc(32, 1)
  const connected = once(client, 'connection')
  await server.join(topic, { server: true, client: false }).flushed()
  client.join(topic, { server: false, client: true })
  await connected

  const [clientSample] = await once(clientMetrics, 'sample')
  const [serverSample] = await once(serverMetrics, 'sample')

  t.ok(clientSample.swarms.app.connects.client.attempted >= 1)
  t.ok(clientSample.swarms.app.connects.client.opened >= 1)
  t.ok(serverSample.swarms.app.connects.server.opened >= 1)
  t.ok(clientSample.dht.app.requests.responses > 0)
  t.comment(JSON.stringify(clientSample))
})

test('samples carry the app version and the platform', async (t) => {
  const metrics = new PearMetrics(await options(t, { version: '1.4.2' }))
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.is(sample.version, '1.4.2')
  t.ok(['darwin', 'linux', 'win32', 'ios', 'android'].includes(sample.platform), sample.platform)
})
