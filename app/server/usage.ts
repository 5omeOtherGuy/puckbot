// Settings › Usage: what each bot used since Monday, from `amp threads usage <thread> --start --end`.
// The report is Markdown; this keeps the numbers and model names and drops routing links,
// which name the owner's model provider connections.

export type Usage = {
	cost: number; tokens: number; requests: number; runtimeMs: number; size: string
	paid: number; covered: number; models: { name: string; requests: number }[]
}

const number = (text: string | undefined) => Number((text ?? '0').replace(/[$,]/g, '')) || 0

export function usage(report: string): Usage {
	const field = (label: string) => new RegExp(`^${label}: (.+)$`, 'm').exec(report)?.[1] ?? ''
	const section = (title: string) => report.split(/^## /m).find(part => part.startsWith(`${title}\n`)) ?? ''
	const rows = (title: string) => section(title).split('\n').filter(line => /^\| (?!-|Type |Model )/.test(line)).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
	const credit = (type: string) => number(rows('Credits').find(([name]) => name.startsWith(type))?.[1])
	return {
		cost: number(field('Cost')), tokens: number(field('Total tokens')), requests: number(field('Requests')),
		runtimeMs: number(/\(([\d,]+) ms\)/.exec(field('Orb runtime'))?.[1]), size: field('Orb size'),
		paid: credit('Personal paid'), covered: credit('Amp paid tier'),
		models: rows('Models').map(([name, requests]) => ({ name, requests: number(requests) })),
	}
}

// This week in the server's time zone, Monday 00:00 up to next Monday, and its days so far, each
// read on its own for the daily chart. Amp has no weekly limit or reset; this is only the page's window.
export function week(now = new Date()) {
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7))
	const day = (n: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + n)
	const elapsed = Math.floor((now.getTime() - start.getTime()) / 86_400_000) + 1
	return {
		start: start.toISOString(), end: day(7).toISOString(),
		days: Array.from({ length: Math.min(7, elapsed) }, (_, n) => ({ start: day(n).toISOString(), end: day(n + 1).toISOString() })),
	}
}

// One bot's week from its daily reports.
export function total(days: Usage[]): Usage {
	const models = new Map<string, number>()
	for (const d of days) for (const m of d.models) models.set(m.name, (models.get(m.name) ?? 0) + m.requests)
	const add = (key: 'cost' | 'tokens' | 'requests' | 'runtimeMs' | 'paid' | 'covered') => Math.round(days.reduce((n, d) => n + d[key], 0) * 100) / 100
	return {
		cost: add('cost'), tokens: add('tokens'), requests: add('requests'), runtimeMs: add('runtimeMs'), paid: add('paid'), covered: add('covered'),
		size: days.findLast(d => d.size)?.size ?? '', models: [...models].map(([name, requests]) => ({ name, requests })).sort((a, b) => b.requests - a.requests),
	}
}
