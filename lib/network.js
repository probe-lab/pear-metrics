// Counts since the swarm started. Server connections have no 'attempted'
// count.
exports.readConnects = function readConnects(swarmStats) {
  const { client, server } = swarmStats.connects

  return {
    client: { attempted: client.attempted, opened: client.opened },
    server: { opened: server.opened }
  }
}

// Counts since the DHT node started. Holepunches have no success count.
exports.readDht = function readDht(dhtStats) {
  const { punches, requests } = dhtStats

  return {
    punches: { consistent: punches.consistent, random: punches.random, open: punches.open },
    requests: { responses: requests.responses, timeouts: requests.timeouts }
  }
}

exports.subtract = function subtract(counters, baseline) {
  const result = {}

  for (const [key, value] of Object.entries(counters)) {
    result[key] = typeof value === 'number' ? value - baseline[key] : subtract(value, baseline[key])
  }

  return result
}

// Derived from what the DHT knows about its own address. The stats packages
// do not report a NAT type.
exports.natType = function natType(dht) {
  if (!dht.firewalled) return 'open'
  if (dht.randomized) return 'random'
  if (dht.host !== null && dht.port !== 0) return 'consistent'
  return 'unknown'
}
