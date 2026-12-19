import { expect, test } from 'bun:test'
import { total, usage, week } from './usage.ts'

// The shape `amp threads usage --start --end` prints. The routing table names the owner's provider
// connections, so nothing from it may come through.
const report = `# Thread Usage

## Card Test bot

Cost: $1,204.39
Total tokens: 4,235,760
Requests: 62
Orb runtime: 2h17m55.321s (8,275,321 ms)
Orb size: 2 vCPU, 4.00 GB RAM

## Credits

| Type | Cost |
| --- | ---: |
| Personal paid credits | $4.00 |
| Amp paid tier (covered) | $1,200.39 |

## Models

| Model | Requests | Input | Output | Cost |
| --- | ---: | ---: | ---: | ---: |
| Opus 5.5 | 1,048 | 4,222,201 | 13,559 | $0.00 |
| GPT-6.1 Sol | 3 | 10 | 2 | $0.00 |

## Model Routing

| Model ID | Purpose | Routing | Requests | Cost |
| --- | --- | --- | ---: | ---: |
| anthropic/claude-opus-5-5 | Agent | Via [Claude Subscription 2](https://ampcode.com/settings/model-routing#secret) | 48 | $0.00 |
`

test('a usage report keeps the numbers and models and leaves out model routing', () => {
	const result = usage(report)
	expect(result).toEqual({ cost: 1204.39, tokens: 4235760, requests: 62, runtimeMs: 8275321, size: '2 vCPU, 4.00 GB RAM', paid: 4, covered: 1200.39,
		models: [{ name: 'Opus 5.5', requests: 1048 }, { name: 'GPT-6.1 Sol', requests: 3 }] })
	expect(JSON.stringify(result)).not.toContain('Subscription')
})

test('the week runs from Monday to the next Monday, also on a Sunday, with one entry per day so far', () => {
	const local = (iso: string) => new Date(iso).toDateString()
	const sunday = week(new Date(2026, 11, 20, 23))
	expect([local(sunday.start), local(sunday.end), sunday.days.length]).toEqual([new Date(2026, 11, 14).toDateString(), new Date(2026, 11, 21).toDateString(), 7])
	const monday = week(new Date(2026, 11, 14, 0, 5))
	expect([local(monday.start), monday.days.length, local(monday.days[0].end)]).toEqual([new Date(2026, 11, 14).toDateString(), 1, new Date(2026, 11, 15).toDateString()])
})

test('a week adds up its days and merges models by name', () => {
	const day = usage(report)
	const sum = total([day, { ...day, cost: 0.61, size: '', models: [{ name: 'GPT-6.1 Sol', requests: 7 }] }])
	expect([sum.cost, sum.requests, sum.size, sum.models]).toEqual([1205, 124, '2 vCPU, 4.00 GB RAM', [{ name: 'Opus 5.5', requests: 1048 }, { name: 'GPT-6.1 Sol', requests: 10 }]])
})
