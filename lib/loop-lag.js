const { monitorEventLoopDelay } = require('perf_hooks')
const { isBare } = require('which-runtime')

const RESOLUTION = 10 // ms

// Node records the whole timer interval, bare-performance only the delay
const OFFSET = isBare ? 0 : RESOLUTION

module.exports = class LoopLag {
  constructor() {
    this._histogram = null
  }

  start() {
    this._histogram = monitorEventLoopDelay({ resolution: RESOLUTION })
    this._histogram.enable()
  }

  stop() {
    this._histogram.disable()
    this._histogram = null
  }

  // Lag in milliseconds since the previous read, or null if nothing was recorded
  read() {
    if (this._histogram.count === 0) return null

    const result = { p50: this._percentile(50), p99: this._percentile(99) }
    this._histogram.reset()

    return result
  }

  _percentile(percentile) {
    const ms = this._histogram.percentile(percentile) / 1e6 - OFFSET
    return Math.round(Math.max(0, ms) * 100) / 100
  }
}
