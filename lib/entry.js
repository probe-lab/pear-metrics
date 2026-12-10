// The format of one entry in an install's log. An entry is the content of one
// Hypercore block. With a sealed token only the collector can unseal an entry,
// with a public token an entry is plain. Each entry names the log it belongs
// to, so a copy in another log is rejected.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const MAX_ENTRY_SIZE = 4096

/**
 * The largest sealed entry in bytes. `unseal` rejects larger input.
 */
exports.MAX_ENTRY_SIZE = MAX_ENTRY_SIZE

/**
 * Seals a value so that only the collector can read it. Without a collector
 * public key, the entry is the plain JSON.
 *
 * @param {object} value - Plain object to send. It must be JSON-safe and must
 *   not have a `log` field.
 * @param {Buffer} logKey - Key of the install's own log, the one the entry is
 *   appended to.
 * @param {Buffer|null} collectorPublicKey - The collector's encryption public
 *   key, from the metrics token. Null for a public token.
 * @returns {Buffer} The sealed entry.
 * @throws If the value is not an object, has a `log` field, or the sealed
 *   entry is larger than `MAX_ENTRY_SIZE`.
 */
exports.seal = function seal(value, logKey, collectorPublicKey) {
  if (!isObject(value)) throw new Error('value must be an object')
  if ('log' in value) throw new Error('log is reserved')

  const message = b4a.from(JSON.stringify({ ...value, log: b4a.toString(logKey, 'hex') }))
  const sealed = collectorPublicKey === null ? message : crypto.encrypt(message, collectorPublicKey)

  if (sealed.byteLength > MAX_ENTRY_SIZE) throw new Error('entry is too large')

  return sealed
}

/**
 * Unseals an entry. Never throws, because the input comes from the network.
 *
 * @param {*} sealed - The block as read from the log.
 * @param {Buffer} logKey - Key of the log the block was read from.
 * @param {{ publicKey: Buffer, secretKey: Buffer }|null} collectorKeyPair -
 *   The collector's encryption key pair. Null for a public token: only a plain
 *   entry is read.
 * @returns {object|null} The value given to `seal`, or null if the input is
 *   not an entry of this log that the key pair can unseal.
 */
exports.unseal = function unseal(sealed, logKey, collectorKeyPair) {
  if (!b4a.isBuffer(sealed) || sealed.byteLength > MAX_ENTRY_SIZE) return null

  const message = collectorKeyPair === null ? sealed : crypto.decrypt(sealed, collectorKeyPair)
  if (message === null) return null

  let value
  try {
    value = JSON.parse(b4a.toString(message))
  } catch {
    return null
  }

  if (!isObject(value) || value.log !== b4a.toString(logKey, 'hex')) return null

  delete value.log
  return value
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
