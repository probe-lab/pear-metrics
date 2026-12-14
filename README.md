> [!WARNING]  
> This package is in early development.

# Pear Metrics

Opt-in metrics for Pear apps.

After the user opts in, it writes a first sample at once, then samples the app's swarms and its event loop once a minute. It stores each sample in a log on the device, and sends the log to the [app's collectors](https://github.com/probe-lab/pear-metrics-collector). If the metrics token lists blind peers, it also sends the log there. By default the samples are sealed so that only the app's collector can read them.

## Usage

```js
const Hyperswarm = require('hyperswarm')
const PearMetrics = require('pear-metrics')
const config = require('./pear.json')

const gameSwarm = new Hyperswarm()
const updaterSwarm = new Hyperswarm()

const metrics = new PearMetrics({
  swarms: { game: gameSwarm, updater: updaterSwarm }, // the swarms to measure, by name
  version: '1.0.0', // the app's version
  dht: updaterSwarm.dht, // the DHT node that sends; default: the first swarm's
  storage: './pear-metrics', // where the log is stored
  token: config.metrics.token, // written by pear-metrics-collector init
  retention: 7 * 24 * 60 * 60_000 // time to keep an entry of the log, in ms; this is the default
})

metrics.on('sample', (sample) => console.log(sample))

await metrics.enable() // after the user opts in
await metrics.disable() // after the user opts out: deletes the log
await metrics.close() // when the app shuts down, before the swarms are destroyed
```

The version and the swarm names are up to 32 letters, digits or `. _ + -`, and start with a letter or a digit.

Metrics are off until you call `enable()`. pear-metrics runs no DHT node of its own and never destroys the app's swarms or DHT nodes.

`enable()`, `disable()` and `close()` run one after another, so you can call them at any time. After `close()`, `enable()` does nothing.

## Metrics token

Run `pear-metrics-collector init` in the project folder of the app. It makes the keys of the app's collectors and writes the metrics token to `metrics.token` in `pear.json`:

```json
{
  "metrics": {
    "token": "<metrics token>"
  }
}
```

The app reads the token from there and gives it to `PearMetrics`. `pear.json` is in the staged drive of the app, so each peer of the app can read it. Only the metrics token goes there. The collector also prints a read token, and keeps a collector secret key: neither goes into the app.

## Sending

The app's collectors announce themselves on a DHT topic that is made from the metrics token. On `enable()`, pear-metrics looks up the topic on the DHT node that sends, connects to the collectors it finds, three at most, and gives each one its log. The app's swarms do not get these connections.

After a connection closes, and after the DHT node resumes from a suspend, pear-metrics looks up the topic again up to six times, with waits that grow from 1 second to 60 seconds. While it has fewer than three connections, it also looks up the topic each 5 minutes. A collector that starts again has a new key, and an install finds it with one of these lookups.

If the metrics token lists blind peers, pear-metrics also puts the log there. The two paths run at the same time.

The node that sends is the DHT node that pear-metrics uses for the lookups and the connections. Set it with the `dht` option. If you do not, pear-metrics uses the DHT node of the first swarm. The lookups and the connections add to the `requests` counters of this node. Each connection to a collector or a blind peer outside the local network adds one to its `punches` counters. The `sends` field of a sample marks this node.

The connections to collectors and blind peers do not go through the app's swarms. pear-metrics opens them on the DHT node only. The swarms emit no `connection` event for them, the `swarms.<name>.connects` counters do not count them, and your app code never gets them.

## Retention

The log keeps each sample for 7 days, then drops it from the device. The join entry, which is the first entry of the log, and the newest entry always stay: a collector that sees the log for the first time reads these two. A sealed entry cannot be read on the device, so once a day pear-metrics saves the time and the length of the log in the local data of the log, and drops the entries from before a time that is more than 7 days ago. A sample goes when it is 7 to 8 days old. The disk space comes back when the storage compacts its files.

The `retention` option sets the time. The collector has its own setting with the same default.

### Size

These are estimates for an app with two swarms. Each sample is about 0.7 KB of JSON, and sealing adds 48 bytes. An entry is never larger than 4 KB. With one sample each minute, an install writes about 1,440 entries and about 1 MB each day.

With the default retention, the log holds 10,080 to 11,520 entries, which is about 7 to 9 MB. The log drops entries once a day, so it holds between 7 and 8 days of samples. An app with one swarm has smaller samples. The disk space comes back only when the storage compacts its files.

## Scenarios

There are two metrics collection scenarios. The metrics token embeds the information and you can select it when you run `pear-metrics-collector init`. The two scenarios are:

1. Sealed - `pear-metrics` encrypts each sample to the collector key embedded in the metrics token. Only the app's collectors can read the samples (not even the app that embeds `pear-metrics` can read them after they are sealed)
2. Public - Everyone can read the logs and the metrics token would only be required to find the logs.

In the public scenario, tell your users before they opt in that everyone with the metrics token can read the samples of their install, and count totals from the samples of all installs.

A change of scenario needs a new metrics token, and so a new release of the app. Samples that were public stay public.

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

## Release

A tag that starts with `v` starts `.github/workflows/publish.yml`. The workflow publishes the package to npm and creates the GitHub release with the tarball attached. npm trusts the workflow, so the repository holds no npm token.

Set up once:

1. On npmjs.com, open `pear-metrics`, Settings, Trusted Publisher. Enter the repository `probe-lab/pear-metrics`, the workflow `publish.yml` and the environment `npm`.
2. Create the environment `npm` in the repository settings on GitHub.

### Prerelease

While the version has an `-alpha` suffix, the workflow publishes under the `alpha` dist-tag. `latest` does not move.

1. Commit all changes. `npm version` stops when the working tree has changes.
2. Run `npm version prerelease`. It changes `0.1.0-alpha.1` to `0.1.0-alpha.2`, commits, and creates the tag `v0.1.0-alpha.2`.
3. Run `git push && git push --tags`.
4. Check the run in the Actions tab.

The tag is `v` and the version in `package.json`. npm refuses to publish a version twice. If a run fails, run the job again. Do not move the tag.

### Stable release

After the last prerelease:

1. Remove `tag: alpha` from `.github/workflows/publish.yml` and commit. The workflow then publishes under `latest`.
2. Run `npm version 0.1.0`, or the version that follows the last prerelease.
3. Run `git push && git push --tags`.

Later releases use `npm version patch`, `minor` or `major`. To start a new prerelease line, put `tag: alpha` back first, then run `npm version preminor --preid=alpha`. This keeps `latest` on the last stable version.

## License

Apache-2.0
