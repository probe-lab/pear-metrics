// The DHT topic of one app. The collectors announce themselves on it, and the
// installs find them there.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const COLLECTORS = b4a.from('pear-metrics/collectors')

// Versions, platforms, processes and swarm names become keys in the
// collector's database, so they are short and plain.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/

/**
 * @param {Buffer} referrer - The app's referrer key, from the metrics token.
 * @returns {Buffer} The topic: 32 bytes, a hash of a fixed label and the
 *   referrer.
 */
exports.topic = function topic(referrer) {
  return crypto.hash([COLLECTORS, referrer])
}

/**
 * @param {*} value - Anything: the collector checks names from the network.
 * @returns {boolean}
 */
exports.isName = function isName(value) {
  return typeof value === 'string' && NAME.test(value)
}
