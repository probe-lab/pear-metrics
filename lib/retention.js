// Drops the old entries of an install log from the local disk. The install
// and the collector use it. A log holds no time for each entry, and a sealed
// entry cannot be read without the collector key. So the log keeps marks in
// its local user data: the time of a mark, and the end of the entries that
// could be dropped at that time. Entry 0, the join proof, always stays.
const b4a = require('b4a')

const MARKS = 'pear-metrics/marks'

// A new mark each seventh of the retention: one each day for 7 days. So an
// entry is dropped when it is 7 to 8 days old, and a log has 8 marks at most.
const PARTS = 7

/**
 * Drops the entries before the end of the newest mark that is older than the
 * retention, but never entry 0. Adds a mark if one is due.
 *
 * @param {Hypercore} core - The install log.
 * @param {number} end - The entries before this one can be dropped when the
 *   retention is over.
 * @param {number} retention - The time to keep an entry, in ms.
 * @param {number} [now]
 */
exports.drop = async function drop(core, end, retention, now = Date.now()) {
  const data = await core.getUserData(MARKS)
  const marks = data === null ? [] : JSON.parse(b4a.toString(data))

  const old = marks.filter(([time]) => now - time >= retention)
  const next = marks.slice(old.length)
  const due = next.length === 0 || now - next.at(-1)[0] >= retention / PARTS
  if (old.length === 0 && !due) return

  // Before the marks are saved: after a crash in between, the next call
  // drops the same entries again
  if (old.length > 0 && old.at(-1)[1] > 1) await core.clear(1, old.at(-1)[1])

  if (due) next.push([now, end])
  await core.setUserData(MARKS, JSON.stringify(next))
}
