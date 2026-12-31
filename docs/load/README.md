# Load workload (simulated)

One simulated day for Plane C, run in memory: no network, no database. **Every
number it prints or that appears here is simulated.** It is not a capacity or
latency measurement.

## Run it

```sh
npx vitest run tests/load          # also part of `npm test`
npx tsc -p tests/load/tsconfig.json   # type check; the root config skips tests
```

The peak-day test prints a JSON report. Every figure in it has a key that starts
with `simulated_`. The same seed gives the same report.

## The simulated day

| Input (simulated) | Value |
| --- | --- |
| Orders in the peak hour | 1,500 |
| Orders in the day | 10,000 |
| Generic scans in the day | 100,000 |
| Personalised orders, which go through the QA gate | 20% |
| Orders whose payment settles later | 3% |
| Orders refunded, one in four before the payment event | 2% |
| Refunded orders that get a second refund event | one in five |
| Print callbacks that come back within 5 seconds | one in five |
| Edition withdrawn at midday | 1 of 5 |

Webhooks arrive at least once. Some are sent twice at the same instant, some are
replayed up to 8 hours later, some lose their acknowledgement, and forged and
stale requests are mixed in. Inserts fail and processes die before committing.
Calls to the print and mail providers are lost on the way there or on the way
back, and some workers outlive their lease. The rates, worker counts, service
times and leases are in `tests/load/scenario.ts`. They are assumptions, so
replace them when there are measurements.

## What it proves, and how

| Claim | Counted how | Broken on purpose by the test |
| --- | --- | --- |
| A generic scan makes no database call | Every database port call is counted under who made it. The counts are also the same with and without scans, and the module that decides a scan imports only `node:crypto` and `zod`. | a scan that reads the database at once, later, or when its manifest is stale; a scan that leaves the read to the publisher |
| No webhook is dropped | Every event sent is acknowledged and applied, and every order ends where its events say it should. | an endpoint that acknowledges before storing; a callback ignored because it was early |
| No email or print job is dropped | Every queued email reaches the mail provider, and every queued print job reaches the print vendor unless the order was refunded. | a job finished before the provider call, or although it failed, for each of the two |
| No webhook is applied twice | Applications per event id, jobs per order, prints and emails per order. | an inbox with no unique key; check-then-insert; a dedup record that expires; a changing idempotency key; no signature check; ignoring order state |
| Every queue drains | Nothing is left in a queue or on the simulated clock. No item waits more than 15 simulated minutes for a worker, or takes more than 60 to finish, retries included. | too few workers; a job that always fails |

"Drains" holds only for the assumed workers and service times. It says the
queues keep up if each stage is at least that fast, not that the real stages are.

## What is real and what is a stand-in

Real code from `src`: the webhook signature check, the automated QA gate, and
manifest signing and the generic scan decision.

Stand-ins in `tests/load`: the database, the webhook inbox and processor, the
queue workers, the publisher, the edge cache, the print vendor and the mail
provider. A pass says nothing about an adapter that has not been plugged in.

## Plugging in real parts

`runWorkload(scenario, overrides)` takes replacements:

| Override | Swaps | Expected to change with |
| --- | --- | --- |
| `edge` | publisher and generic scan together | the edge publisher (manifest v2) |
| `endpoint` | the webhook endpoint | the Stripe intake |
| `decide` | what one event changes | the Stripe processor |
| `jobWork` | what a worker does with a job | real queue workers |
| `database` | the in-memory database | a variant of it. The proofs read its ledgers. |

A real adapter has to report the same ledgers (applications per event id, jobs
per order, rows left per queue) for the proofs to mean anything.

After swapping `edge`, also run `databaseCallsCausedByScans` with the same
override. It must return nothing.

## Not covered

- Latency, throughput, CDN behaviour and network failures.
- Database connection limits, row locks and transaction conflicts.
- Races between a worker's read and its commit. Each job's reads, provider call
  and commit happen at one simulated instant.
- Database work a part under test leaves on a real timer with a delay. Promises,
  the simulated clock and zero-delay timers are counted.
- Redeliveries more than 8 hours after the first, apart from retries of a
  delivery that keeps failing.
- Personalised scans that need a copy check.
- Deletion, inventory and the human exception queue's real pace.
- Real Stripe, vendor or mail payloads. The vendor callback reuses the Stripe
  signature scheme because there is no vendor check on `main` yet.

The `worker` count under database calls is mostly simulated workers looking for
work, so do not read it as database load.
