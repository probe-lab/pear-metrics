// Makes the samples: counts since start() for each swarm, each DHT node and
// each app counter, and the loop lag since the previous sample.
const HyperswarmStats = require('hyperswarm-stats')
const { platform } = require('which-runtime')
const LoopLag = require('./loop-lag')

module.exports = class Sampler {
  /**
   * @param {Object<string, Hyperswarm>} swarms - The swarms to measure, by name.
   * @param {string} version - Of the app.
   * @param {Counters} counters - The app counters.
   */
  constructor(swarms, version, counters) {
    this.swarms = swarms
    this.version = version
    this.counters = counters

    this._stats = null

    // One entry per DHT node, under the name of the first swarm that uses it,
    // so a node shared by two swarms is counted once
    this._nodes = new Map()
    for (const [name, swarm] of Object.entries(swarms)) {
      if (!this._nodes.has(swarm.dht)) this._nodes.set(swarm.dht, name)
    }

    this._baseline = null
    this._start = 0
    this._loopLag = new LoopLag()
  }

  start() {
    // Created on the first start and kept, because it adds a listener to the swarm
    if (this._stats === null) {
      this._stats = {}
      for (const [name, swarm] of Object.entries(this.swarms)) {
        this._stats[name] = new HyperswarmStats(swarm)
      }
    }

    // Activity from before the start is never reported
    this._baseline = this._readCounters()
    this.counters.reset()
    this._start = Date.now()
    this._loopLag.start()
  }

  stop() {
    this._baseline = null
    this._loopLag.stop()
  }

  // Every field is listed here on purpose: do not spread the stats objects,
  // they also hold data we must not collect, such as IP addresses.
  // `sender` is the DHT node that sends the log, or null.
  sample(sender) {
    const { swarms, dht } = subtract(this._readCounters(), this._baseline)

    for (const [node, name] of this._nodes) {
      dht[name] = {
        firewalled: node.firewalled,
        natType: natType(node),
        sends: node === sender,
        ...dht[name]
      }
    }

    return {
      time: Date.now(),
      start: this._start,
      version: this.version,
      platform,
      process: 'worker',
      swarms,
      dht,
      app: this.counters.read(),
      loopLag: this._loopLag.read()
    }
  }

  _readCounters() {
    const swarms = {}
    for (const [name, stats] of Object.entries(this._stats)) {
      swarms[name] = { connects: readConnects(stats) }
    }

    const dht = {}
    for (const name of this._nodes.values()) dht[name] = readDht(this._stats[name].dhtStats)

    return { swarms, dht }
  }
}

// Counts since the swarm started. Server connections have no 'attempted'
// count.
function readConnects(swarmStats) {
  const { client, server } = swarmStats.connects

  return {
    client: { attempted: client.attempted, opened: client.opened },
    server: { opened: server.opened }
  }
}

// Counts since the DHT node started. Holepunches have no success count.
function readDht(dhtStats) {
  const { punches, requests } = dhtStats

  return {
    punches: { consistent: punches.consistent, random: punches.random, open: punches.open },
    requests: { responses: requests.responses, timeouts: requests.timeouts }
  }
}

function subtract(counters, baseline) {
  const result = {}

  for (const [key, value] of Object.entries(counters)) {
    result[key] = typeof value === 'number' ? value - baseline[key] : subtract(value, baseline[key])
  }

  return result
}

// Derived from what the DHT knows about its own address. The stats packages
// do not report a NAT type.
function natType(dht) {
  if (!dht.firewalled) return 'open'
  if (dht.randomized) return 'random'
  if (dht.host !== null && dht.port !== 0) return 'consistent'
  return 'unknown'
}
