const { EventEmitter } = require('events')
const HyperswarmStats = require('hyperswarm-stats')
const LoopLag = require('./lib/loop-lag')
const { readCounters, subtract, natType } = require('./lib/network')

class PearMetrics extends EventEmitter {
  constructor({ swarm, interval = 60_000 } = {}) {
    super()

    if (!swarm) throw new Error('swarm is required')

    this.swarm = swarm
    this.interval = interval

    this._stats = null
    this._baseline = null
    this._loopLag = new LoopLag()
    this._timer = null
  }

  get enabled() {
    return this._timer !== null
  }

  // lunte-disable-next-line require-await
  async enable() {
    if (this.enabled) return

    // Created on the first opt-in and kept, because it adds a listener to the swarm
    if (this._stats === null) this._stats = new HyperswarmStats(this.swarm)

    // Activity from before the opt-in is never reported
    this._baseline = readCounters(this._stats)
    this._loopLag.start()
    this._timer = setInterval(() => this.emit('sample', this._sample()), this.interval)
  }

  // lunte-disable-next-line require-await
  async disable() {
    if (!this.enabled) return

    clearInterval(this._timer)
    this._timer = null
    this._baseline = null
    this._loopLag.stop()
  }

  // Every field is listed here on purpose: do not spread the stats objects,
  // they also hold data we must not collect, such as IP addresses
  _sample() {
    return {
      time: Date.now(),
      process: 'worker',
      firewalled: this._stats.dhtStats.isFirewalled,
      natType: natType(this.swarm.dht),
      ...subtract(readCounters(this._stats), this._baseline),
      loopLag: this._loopLag.read()
    }
  }
}

module.exports = PearMetrics
