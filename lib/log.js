// The install's log on the device. Appends and drops run one after another, so
// close() can wait for the last one.
const Corestore = require('corestore')
const safetyCatch = require('safety-catch')
const entry = require('./entry')
const retention = require('./retention')

module.exports = class Log {
  /**
   * @param {string} storage - Directory of the log.
   * @param {Buffer|null} collectorPublicKey - From the metrics token. Null
   *   for a public token: the entries are plain.
   */
  constructor(storage, collectorPublicKey) {
    this.store = new Corestore(storage)
    this.core = this.store.get({ name: 'metrics' })
    this.collectorPublicKey = collectorPublicKey

    this._queue = Promise.resolve()
  }

  get key() {
    return this.core.key
  }

  // Creates the log on the first call, and reuses it after a restart
  async ready() {
    await this.core.ready()
    if (this.core.length > 0) return

    this.append({ type: 'join' })
    await this.flush()
  }

  append(value) {
    const sealed = entry.seal(value, this.core.key, this.collectorPublicKey)
    this._run(() => this.core.append(sealed))
  }

  // Drops the entries that are older than the retention, after the appends.
  // The newest entry stays: a collector that sees the log for the first time
  // reads it.
  drop(time) {
    this._run(() => retention.drop(this.core, this.core.length - 1, time))
  }

  // Waits for the appends and drops so far
  flush() {
    return this._queue
  }

  async close() {
    await this.flush()
    await this.store.close()
  }

  _run(fn) {
    this._queue = this._queue.then(fn).catch(safetyCatch)
  }
}
