# Pear Metrics

Opt-in metrics for Pear apps.

This package is in early development. After the user opts in, it samples the app's swarms and its event loop once a minute, stores each sample in a log on the device, and sends the log to the app's collectors. If the app token lists blind peers, it also sends the log there. By default the samples are sealed so that only the app's collector can read them.

## Usage

```js
const Hyperswarm = require('hyperswarm')
const PearMetrics = require('pear-metrics')

const gameSwarm = new Hyperswarm()
const updaterSwarm = new Hyperswarm()

const metrics = new PearMetrics({
  swarms: { game: gameSwarm, updater: updaterSwarm }, // the swarms to measure, by name
  version: '1.0.0', // the app's version
  dht: updaterSwarm.dht, // the DHT node that sends; default: the first swarm's
  storage: './pear-metrics', // where the log is stored
  token: APP_TOKEN, // from pear-metrics-collector --init
  retention: 7 * 24 * 60 * 60_000 // time to keep an entry of the log, in ms; this is the default
})

metrics.on('sample', (sample) => console.log(sample))

await metrics.enable() // after the user opts in
await metrics.disable() // after the user opts out: deletes the log
await metrics.close() // when the app shuts down, before the swarms are destroyed
```

The version and the swarm names are up to 32 letters, digits or `. _ + -`, and start with a letter or a digit.

Metrics are off until you call `enable()`. pear-metrics runs no DHT node of its own and never destroys the app's swarms or DHT nodes.

## Sending

The app's collectors announce themselves on a DHT topic that is made from the app token. On `enable()`, pear-metrics looks up the topic on the DHT node that sends, connects to the collectors it finds, three at most, and gives each one its log. The app's swarms do not get these connections.

After a connection closes, and after the DHT node resumes from a suspend, pear-metrics looks up the topic again up to six times, with waits that grow from 1 second to 60 seconds. While it has fewer than three connections, it also looks up the topic each 5 minutes. A collector that starts again has a new key, and an install finds it with one of these lookups.

If the app token lists blind peers, pear-metrics also puts the log there. The two paths run at the same time.

The lookups and the connections add to the `requests` counters of the node that sends. Each connection to a collector or a blind peer outside the local network adds one to its `punches` counters. The `sends` field of a sample marks this node.

## Retention

The log keeps each sample for 7 days, then drops it from the device. The first entry, which shows that the install joined with the app secret, and the newest entry always stay: a collector that sees the log for the first time reads these two. A sealed entry cannot be read on the device, so once a day pear-metrics saves the time and the length of the log in the local data of the log, and drops the entries from before a time that is more than 7 days ago. A sample goes when it is 7 to 8 days old. The disk space comes back when the storage compacts its files.

The `retention` option sets the time. The collector has its own setting with the same default.

## Scenarios

The app token sets one of two scenarios. You select it when you create the token with `pear-metrics-collector --init`.

|                          | Sealed (default)            | Public                      |
| ------------------------ | --------------------------- | --------------------------- |
| Samples in the log       | Sealed to the collector key | Plain                       |
| Who can read the samples | The app's collector         | Everyone with the app token |

The app token is in each copy of the app. In the public scenario, tell your users before they opt in that everyone with the app token can read the samples of their install, and count totals from the samples of all installs.

A change of scenario needs a new app token, and so a new release of the app. Samples that were public stay public.

## Sample

| Field                    | Content                                                                  |
| ------------------------ | ------------------------------------------------------------------------ |
| `time`                   | Time of the sample, in milliseconds                                      |
| `start`                  | Time when the counters started at 0, in milliseconds                     |
| `version`                | The app's version                                                        |
| `platform`               | Operating system, such as `darwin`, `linux`, `win32`, `ios` or `android` |
| `process`                | Process type, `worker` for now                                           |
| `swarms.<name>.connects` | Outgoing connections attempted and opened, incoming connections opened   |
| `dht.<name>.firewalled`  | The DHT node's firewalled flag                                           |
| `dht.<name>.natType`     | `open`, `consistent`, `random` or `unknown`, derived from the DHT node   |
| `dht.<name>.sends`       | `true` for the node that sends the log                                   |
| `dht.<name>.punches`     | Holepunch attempts: `consistent`, `random`, `open`                       |
| `dht.<name>.requests`    | DHT request `responses` and `timeouts`                                   |
| `loopLag`                | Event loop lag `p50` and `p99` in milliseconds since the previous sample |

`swarms` has one entry per swarm. `dht` has one entry per DHT node, under the name of the first swarm that uses it, so a node that two swarms share is counted once.

`connects`, `punches` and `requests` are totals since `start`, which is the time of `enable()`. A connection that starts before `enable()` and opens after it adds to `opened` only.

There is no count of incoming connection attempts or of successful holepunches.

## Development

```
npm install
npm test
npm run test:bare
```

## License

Apache-2.0
