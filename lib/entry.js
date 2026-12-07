// The format of one entry in an install's log. An entry is the content of one
// Hypercore block. With a sealed token only the collector can unseal an entry,
// with a public token an entry is plain. Each entry names the log it belongs
// to, so a copy in another log is rejected.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const MAX_ENTRY_SIZE = 4096
const JOIN = b4a.from('pear-metrics/join')
const PROOF = /^[0-9a-f]{128}$/ // a signature in hex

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
 *   key, from the app token. Null for a public token.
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

/**
 * Creates the membership proof that an install puts in its first entry. It
 * shows that the install has the app secret. The proof is valid for one
 * referrer and one log only.
 *
 * @param {{ secretKey: Buffer }} appKeyPair - Signing key pair made from the
 *   app secret.
 * @param {Buffer} referrer - The app's referrer key at the blind peer.
 * @param {Buffer} logKey - Key of the install's own log.
 * @returns {string} The proof as hex, ready to go into an entry.
 */
exports.createProof = function createProof(appKeyPair, referrer, logKey) {
  return b4a.toString(crypto.sign(proofMessage(referrer, logKey), appKeyPair.secretKey), 'hex')
}

/**
 * Checks a membership proof. Never throws, because the proof comes from the
 * network.
 *
 * @param {*} proof - The proof as found in the first entry.
 * @param {Buffer} appPublicKey - Public key made from the app secret.
 * @param {Buffer} referrer - The app's referrer key at the blind peer.
 * @param {Buffer} logKey - Key of the log the proof was read from.
 * @returns {boolean} True only if the proof was made with the app secret for
 *   this referrer and this log.
 */
exports.verifyProof = function verifyProof(proof, appPublicKey, referrer, logKey) {
  if (typeof proof !== 'string' || !PROOF.test(proof)) return false

  return crypto.verify(proofMessage(referrer, logKey), b4a.from(proof, 'hex'), appPublicKey)
}

function proofMessage(referrer, logKey) {
  return b4a.concat([JOIN, referrer, logKey])
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
