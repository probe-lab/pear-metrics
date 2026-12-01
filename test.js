const { once } = require('events')
const test = require('brittle')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const PearMetrics = require('.')

test('requires a swarm', (t) => {
  t.exception(() => new PearMetrics(), /swarm is required/)
})

test('is off until enabled, and off again after disable', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 10 })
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

test('counts only what happens after the opt-in', async (t) => {
  const swarm = fakeSwarm()
  const metrics = new PearMetrics({ swarm, interval: 10 })
  t.teardown(() => metrics.disable())

  swarm.stats.connects.client.attempted = 5
  swarm.dht.stats.requests.timeouts = 7
  await metrics.enable()
  swarm.stats.connects.client.attempted += 2
  swarm.dht.stats.punches.random += 1

  const [sample] = await once(metrics, 'sample')

  t.is(sample.connects.client.attempted, 2)
  t.is(sample.requests.timeouts, 0)
  t.is(sample.punches.random, 1)
})

test('has only the listed fields', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 10 })
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample).sort(), [
    'connects',
    'firewalled',
    'loopLag',
    'natType',
    'process',
    'punches',
    'requests',
    'time'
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
    const metrics = new PearMetrics({ swarm, interval: 10 })
    await metrics.enable()
    const [sample] = await once(metrics, 'sample')
    await metrics.disable()
    t.is(sample.natType, expected)
  }
})

test('measures a blocked event loop', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 300 })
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
  const serverMetrics = new PearMetrics({ swarm: server, interval: 100 })
  const clientMetrics = new PearMetrics({ swarm: client, interval: 100 })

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

  t.ok(clientSample.connects.client.attempted >= 1)
  t.ok(clientSample.connects.client.opened >= 1)
  t.ok(serverSample.connects.server.opened >= 1)
  t.ok(clientSample.requests.responses > 0)
  t.comment(JSON.stringify(clientSample))
})

function fakeSwarm() {
  return {
    connections: new Set(),
    on() {},
    stats: { connects: { client: { attempted: 0, opened: 0 }, server: { opened: 0 } } },
    dht: {
      firewalled: true,
      randomized: false,
      host: '203.0.113.7',
      port: 49737,
      stats: {
        punches: { consistent: 0, random: 0, open: 0 },
        requests: { responses: 0, timeouts: 0 }
      }
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
