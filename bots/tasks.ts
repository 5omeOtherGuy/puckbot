import type { Database } from 'bun:sqlite'
import { pullRequest, taskStatus, text, threadPattern, type Task } from './backup.ts'

export function openTasks(db: Database) {
	const rows = db.query(`SELECT key, version, status, substr(body, 1, min(160, instr(body || char(10), char(10)) - 1)) AS summary
		FROM tasks WHERE status IN ('unstarted', 'started', 'review') ORDER BY id DESC LIMIT 13`).all()
	return { tasks: rows.slice(0, 12), more: rows.length > 12 }
}

async function merged(pr: string, signal: AbortSignal) {
	const [, , , owner, repo, , number] = pullRequest(pr).split('/')
	try {
		const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}`, {
			redirect: 'error', credentials: 'omit', signal, headers: { 'User-Agent': 'Amp-Bots', 'Cache-Control': 'no-cache' },
		})
		if (response.status !== 200) return null
		const data: unknown = await response.json()
		if (data && typeof data === 'object' && 'html_url' in data && data.html_url === pr &&
			'merged' in data && typeof data.merged === 'boolean') return data.merged
	} catch {
		// A failed read must not turn into a completion.
	}
	return null
}

type StateOf = (worker: string) => Promise<unknown>

export async function reconcileTasks(db: Database, owner: string, stateOf: StateOf) {
	const linked = db.query<Pick<Task, 'key' | 'version'>, []>(`SELECT key, version FROM tasks
		WHERE (status='started' AND worker IS NOT NULL) OR (pr IS NOT NULL AND status NOT IN ('completed','canceled'))`).all()
	const states = new Map<string, unknown>()
	const merges = new Map<string, boolean | null>()
	const warnings: string[] = []
	const deadline = AbortSignal.timeout(4000)
	for (const task of linked) {
		const result = await editTask(db, { ...task, action: 'refresh' }, owner, async id => {
			if (!states.has(id)) states.set(id, await stateOf(id).catch(() => null))
			return states.get(id)
		}, async pr => {
			if (!merges.has(pr)) merges.set(pr, await merged(pr, deadline))
			return merges.get(pr) ?? null
		})
		if (result.warning) warnings.push(result.warning)
	}
	return warnings
}

export function createTask(db: Database, name: string, input: Record<string, unknown>) {
	if (input.worker !== undefined || input.status !== undefined) throw new Error('Create a queued task first, then update it with the worker or status.')
	const body = text(input.body, 'body', 4000)
	const pr = input.pr === undefined ? null : pullRequest(input.pr)
	return db.transaction(() => {
		const last = db.query<{ id: number; key: string }, []>('SELECT id, key FROM tasks ORDER BY id DESC LIMIT 1').get()
		const prefix = last?.key.split('-')[0] ?? (name.toUpperCase().match(/\b[A-Z0-9]/g)?.join('').slice(0, 6) || 'BOT')
		const key = `${prefix}-${(last?.id ?? 0) + 1}`
		db.run("INSERT INTO tasks (key, version, status, body, pr) VALUES (?, 1, 'unstarted', ?, ?)", [key, body, pr])
		return { key, version: 1, status: 'unstarted', body, worker: null, pr } satisfies Task
	}).immediate()
}

export async function editTask(db: Database, input: Record<string, unknown>, owner: string, stateOf: StateOf,
	isMerged = (pr: string) => merged(pr, AbortSignal.timeout(4000))) {
	const key = text(input.key, 'task key', 40)
	if (!Number.isSafeInteger(input.version)) throw new Error('Supply the version from the latest task result.')
	const read = () => {
		const task = db.query<Task, [string]>('SELECT key, version, status, body, worker, pr FROM tasks WHERE key=?').get(key)
		if (!task) throw new Error('Unknown task. List this bot’s tasks first.')
		return task
	}
	const old = read()
	if (old.version !== input.version) return { conflict: true, changed: false, task: old }
	let { worker, status, body, pr } = old
	let warning: string | undefined
	const active = worker && db.query("SELECT 1 FROM workers WHERE id=? AND task=? AND phase IN ('running','stopping')").get(worker, key)
	if (input.action === 'refresh') {
		if (!active && status !== 'completed' && status !== 'canceled' && (pr || status === 'started')) {
			const state = worker ? await stateOf(worker) : 'idle'
			if (!state || state === 'error') warning = `Check failed or unavailable workers for ${key}.`
			if (state === 'idle') {
				if (worker && status === 'started') status = 'review'
				if (pr) {
					const confirmed = await isMerged(pr)
					if (confirmed) status = 'completed'
					if (confirmed === null) warning = `Could not verify the GitHub merge for ${key}.`
				}
			}
		}
	} else {
		if (input.body !== undefined) body = text(input.body, 'body', 4000)
		if (input.pr !== undefined) pr = input.pr === '' ? null : pullRequest(input.pr)
		if (input.worker !== undefined) {
			worker = input.worker === '' ? null : text(input.worker, 'worker', 38)
			if (worker && (!threadPattern.test(worker) || worker === owner)) throw new Error('Use another private thread’s ID.')
		}
		if (input.status !== undefined) status = taskStatus(input.status)
		if (active && (worker !== old.worker || status !== old.status)) throw new Error('Use bot_worker stop before unlinking or closing a running job.')
		if (worker && (worker !== old.worker || status !== old.status)) {
			const state = await stateOf(worker)
			if (input.status === undefined) status = state === 'idle' ? 'review' : 'started'
			if (state !== 'idle' && status !== 'started') throw new Error('Worker is running or unavailable. Check it before changing status, or unlink it explicitly.')
		}
	}
	return db.transaction(() => {
		const current = read()
		if (current.version !== old.version) return { conflict: true, changed: false, task: current }
		if (worker === old.worker && body === old.body && status === old.status && pr === old.pr) return { conflict: false, changed: false, task: current, warning }
		db.run('UPDATE tasks SET version=version+1, status=?, body=?, worker=?, pr=? WHERE key=?', [status, body, worker, pr, key])
		return { conflict: false, changed: true, task: read(), warning }
	}).immediate()
}
