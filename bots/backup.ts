import type { Database } from 'bun:sqlite'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const colors = ['blue', 'violet', 'mint', 'amber', 'rose', 'slate'] as const
export const shapes = ['circle', 'pebble', 'square', 'leaf'] as const
export type Profile = {
	name: string; instructions: string; accounts: string; wake: string; title?: string; inbox?: boolean
	publicDescription?: string; notify?: boolean; hidden?: boolean; team?: string
	color?: typeof colors[number]; shape?: typeof shapes[number]; zone?: string; drafting?: 'always' | 'rules'
}
export type Note = { key: string; value: string; updated: string; path: string | null }
export type Contact = { name: string; thread: string | null }
export const statuses = ['unstarted', 'started', 'review', 'completed', 'canceled'] as const
export type Task = { key: string; version: number; status: typeof statuses[number]; body: string; worker: string | null; pr: string | null }
type Identity = { owner: string; thread: string }
export type Entry = { kind: 'skill' | 'page'; name: string; description: string; body: string; revision: string; updated: string }
// Routines are listed for readers such as PuckBot. Restore leaves them out, since their wakes live outside the backup.
export type RoutineSummary = { id: string; name: string; state: string; cron: string | null; zone: string | null; trigger: string | null }
type Snapshot = Identity & { version: 1; profile: Profile; notes: Note[]; roster: Contact[]; tasks: Task[]; library?: Entry[]; routines?: RoutineSummary[] }
type Binding = { project: string; projectID: string; synced: string | null; pending: string | null }

export function text(value: unknown, field: string, limit: number) {
	if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
		throw new Error(`Supply ${field} as nonempty text up to ${limit} characters.`)
	}
	return value.trim()
}

export function pullRequest(value: unknown) {
	if (typeof value !== 'string' || !/^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}\/)[a-zA-Z0-9_.-]{1,100}\/pull\/[1-9]\d{0,14}$/.test(value)) {
		throw new Error('Use a GitHub pull request URL like https://github.com/owner/repo/pull/123.')
	}
	return value
}

export function parseProfile(value: Record<string, unknown>): Profile {
	const profile: Profile = {
		name: text(value.name, 'name', 80),
		instructions: text(value.instructions, 'instructions', 6000),
		accounts: value.accounts === '' ? '' : text(value.accounts, 'accounts', 500),
		wake: value.wake === '' ? '' : text(value.wake, 'wake', 2000),
	}
	for (const field of ['title', 'publicDescription'] as const) {
		const entry = value[field]
		if (entry !== undefined && entry !== '') profile[field] = text(entry, field, field === 'title' ? 80 : 140)
	}
	for (const field of ['inbox', 'notify', 'hidden'] as const) {
		if (value[field] === undefined) continue
		if (typeof value[field] !== 'boolean') throw new Error(`Supply ${field} as true or false.`)
		profile[field] = value[field]
	}
	if (value.team !== undefined && value.team !== '') {
		const team = text(value.team, 'team project', 67)
		if (!/^bot-[a-z0-9][a-z0-9-]{0,62}$/.test(team)) throw new Error('Use a personal bot- project.')
		profile.team = team
	}
	if (value.color !== undefined) {
		profile.color = colors.find(color => color === value.color)
		if (!profile.color) throw new Error('Unknown avatar color.')
	}
	if (value.shape !== undefined) {
		profile.shape = shapes.find(shape => shape === value.shape)
		if (!profile.shape) throw new Error('Unknown avatar shape.')
	}
	if (value.zone !== undefined && value.zone !== '') {
		profile.zone = text(value.zone, 'time zone', 80)
		new Intl.DateTimeFormat('en', { timeZone: profile.zone })
	}
	if (value.drafting !== undefined) {
		if (value.drafting !== 'always' && value.drafting !== 'rules') throw new Error('Unknown drafting preference.')
		profile.drafting = value.drafting
	}
	return profile
}

export function profile(db: Database): Profile | null {
	const row = db.query<Profile & { settings: string }, []>('SELECT name, instructions, accounts, wake, settings FROM profile').get()
	return row && parseProfile({ ...row, ...JSON.parse(row.settings) })
}

export function saveProfile(db: Database, { name, instructions, accounts, wake, ...settings }: Profile) {
	db.run('INSERT OR REPLACE INTO profile (id,name,instructions,accounts,wake,settings) VALUES (1,?,?,?,?,?)',
		[name, instructions, accounts, wake, JSON.stringify(settings)])
}

export const threadPattern = /^T-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function entryName(value: unknown) {
	const name = text(value, 'name', 64)
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) throw new Error('Use a lowercase name with single hyphens between words.')
	return name
}

export function parseEntry(data: unknown): Entry {
	if (!record(data) || (data.kind !== 'skill' && data.kind !== 'page') || typeof data.body !== 'string' ||
		typeof data.updated !== 'string' || !Number.isFinite(Date.parse(data.updated))) throw new Error('Invalid library entry.')
	text(data.body, 'body', data.kind === 'skill' ? 20000 : 200000)
	const description = text(data.description, 'description', 240)
	checkContent(`${description}\n${data.body}`)
	return { kind: data.kind, name: entryName(data.name), description, body: data.body, revision: text(data.revision, 'revision', 64), updated: data.updated }
}

export function storeEntry(db: Database, entry: Entry) {
	db.run('INSERT OR REPLACE INTO library (kind,name,description,body,revision,updated) VALUES (?,?,?,?,?,?)',
		[entry.kind, entry.name, entry.description, entry.body, entry.revision, entry.updated])
}

export function taskStatus(value: unknown) {
	const status = statuses.find(item => item === value)
	if (!status) throw new Error(`Choose a task status: ${statuses.join(', ')}.`)
	return status
}

export function parseSnapshot(raw: string, identity: Identity): Snapshot {
	let data: unknown
	try { data = JSON.parse(raw) } catch { throw new Error('Invalid bot.json. Check the backup project.') }
	if (!record(data) || data.version !== 1 || data.owner !== identity.owner || data.thread !== identity.thread ||
		!record(data.profile) || !Array.isArray(data.notes) || !Array.isArray(data.roster)) {
		throw new Error('This snapshot does not match this owner, thread or backup format.')
	}
	const notes = data.notes.map((row: unknown) => {
		if (!record(row) || typeof row.updated !== 'string' || !Number.isFinite(Date.parse(row.updated))) throw new Error('Invalid dated note.')
		const path = row.path ?? null
		if (path !== null && (typeof path !== 'string' || !/^\/bot\/(?:rules|(?:workstream|person|place|organization)\/[\p{L}\p{N}\p{M}-]+)$/u.test(path))) {
			throw new Error('Invalid memory path.')
		}
		return { key: text(row.key, 'key', 100), value: text(row.value, 'value', 1000), updated: row.updated, path }
	})
	const roster = data.roster.map((row: unknown) => {
		if (!record(row) || row.thread !== null && (typeof row.thread !== 'string' || !threadPattern.test(row.thread) || row.thread === identity.thread)) {
			throw new Error('Invalid bot contact.')
		}
		return { name: text(row.name, 'name', 80), thread: row.thread }
	})
	const list = data.tasks ?? []
	if (!Array.isArray(list)) throw new Error('Invalid task list.')
	const tasks = list.map((row: unknown, index) => {
		if (!record(row) || typeof row.key !== 'string' || !/^[A-Z0-9]+-\d+$/.test(row.key) || !row.key.endsWith(`-${index + 1}`) ||
			typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1 ||
			row.worker !== null && (typeof row.worker !== 'string' || !threadPattern.test(row.worker) || row.worker === identity.thread)) {
			throw new Error('Invalid tracked task.')
		}
		return { key: row.key, version: row.version, status: taskStatus(row.status), body: text(row.body, 'body', 4000), worker: row.worker, pr: row.pr === undefined ? null : pullRequest(row.pr) }
	})
	if (data.library !== undefined && !Array.isArray(data.library)) throw new Error('Invalid library.')
	if (data.routines !== undefined && !Array.isArray(data.routines)) throw new Error('Invalid routine list.')
	const nullable = (value: unknown, field: string) => value === null ? null : text(value, field, 500)
	const routines = data.routines?.map((row: unknown) => {
		if (!record(row)) throw new Error('Invalid routine.')
		return { id: text(row.id, 'routine id', 100), name: text(row.name, 'routine name', 200), state: text(row.state, 'routine state', 20),
			cron: nullable(row.cron, 'routine schedule'), zone: nullable(row.zone, 'routine zone'), trigger: nullable(row.trigger, 'routine trigger') }
	})
	return { version: 1, ...identity, profile: parseProfile(data.profile), notes, roster, tasks, library: data.library?.map(parseEntry), routines }
}

const digest = (raw: string) => createHash('sha256').update(raw).digest('hex')

const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S{8,}|\b(?:password|access[_-]?token|api[_-]?key|secret)\s*[:=]\s*\S+|:\/\/[^\s/]+:[^\s/]+@|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{16,}/i

export function checkContent(body: string) {
	if (Buffer.byteLength(body) > maxBuffer) throw new Error('Bot backup exceeds 8 MiB.')
	if (credential.test(body) || /"key": "(?:password|api[ _-]?key|secret|token|access[ _-]?token)"/i.test(body)) {
		throw new Error('Remove possible credentials from the bot before backing it up.')
	}
}

function snapshot(db: Database, identity: Identity) {
	const bot = profile(db)
	if (!bot) throw new Error('Set up bot_profile first.')
	const notes = db.query<Note, []>('SELECT key, value, updated, path FROM notes ORDER BY id').all()
	const roster = db.query<Contact, []>('SELECT name, thread FROM roster ORDER BY name').all()
	const tasks = db.query<Task, []>('SELECT key, version, status, body, worker, pr FROM tasks ORDER BY id').all()
	const entries = db.query<Entry, []>('SELECT kind,name,description,body,revision,updated FROM library ORDER BY kind,name').all()
	const routines = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='routines'").get()
		? db.query<RoutineSummary, []>("SELECT id,name,state,cron,zone,trigger FROM routines WHERE state!='deleted' ORDER BY name,id").all() : []
	// Keep older snapshots byte-identical until a bot uses the new fields.
	return JSON.stringify({ version: 1, ...identity, profile: bot, notes, roster, tasks, library: entries.length ? entries : undefined,
		routines: routines.length ? routines : undefined } satisfies Snapshot,
		(key, value) => ((key === 'path' || key === 'pr') && value === null) || (key === 'tasks' && !tasks.length) ? undefined : value, 2) + '\n'
}

export function binding(db: Database) {
	return db.query<Binding, []>('SELECT project, projectID, synced, pending FROM backup').get()
}

export function backupStatus(db: Database, identity: Identity) {
	return db.transaction(() => {
		const link = binding(db)
		if (!link) return { state: 'disconnected' }
		const clean = !link.pending && link.synced === digest(snapshot(db, identity))
		return { project: link.project, state: clean ? 'saved' : 'pending' }
	})()
}

const run = promisify(execFile)
const maxBuffer = 8 * 1024 * 1024

export async function repository(project: string, owner: string, username: string) {
	if (!/^bot-[a-z0-9][a-z0-9-]{0,62}$/.test(project) || !/^[a-zA-Z0-9_-]+$/.test(username)) throw new Error('Use a personal bot- project name.')
	const ref = `@${username}/${project}`
	let info: unknown
	try {
		const result = await run('amp', ['projects', 'get', ref, '--json'], { timeout: 15000 })
		info = JSON.parse(result.stdout)
	} catch { throw new Error('Could not verify the personal Amp project. Check its name and Amp access.') }
	if (!record(info) || !record(info.owner) || info.owner.type !== 'user' || info.owner.userID !== owner ||
		info.repositoryMode !== 'amp-hosted' || info.remixable !== false || info.archived !== false ||
		info.repositoryURL !== `https://ampcode.com/${ref}` || typeof info.id !== 'string') {
		throw new Error('Use a private, active Amp-hosted project owned by this user.')
	}
	return { projectID: info.id, url: `https://ampcode.com/git/${ref}` }
}

type DataFile = 'mail.json' | 'team.json'
type Push = (body: string, reason: string, file?: 'bot.json' | DataFile) => Promise<void>

function routing(bot: Snapshot, blob: string) {
	return JSON.stringify({ owner: bot.owner, thread: bot.thread, blob, inbox: !!bot.profile.inbox, team: bot.profile.team,
		peers: bot.roster.flatMap(c => c.thread ? [c.thread] : []) }) + '\n'
}

export function peerAccess(raw: string | null, owner: string) {
	if (!raw) throw new Error('Run bot_backup sync on the receiving bot to publish its roster.')
	const data: unknown = JSON.parse(raw)
	if (!record(data) || data.owner !== owner || typeof data.thread !== 'string' || !threadPattern.test(data.thread) ||
		!Array.isArray(data.peers) || !data.peers.every(id => typeof id === 'string' && threadPattern.test(id))) throw new Error('Invalid peer roster.')
	return { thread: data.thread, inbox: data.inbox === true, team: data.team, peers: new Set<string>(data.peers) }
}

export async function checkout<T>(url: string, use: (raw: string | null, push: Push, read: (file: DataFile) => Promise<string | null>) => Promise<T>, peer = false) {
	const cwd = await mkdtemp(join(tmpdir(), 'amp-bot-'))
	async function git(...args: string[]) {
		try {
			const result = await run('git', args, { cwd, timeout: 25000, maxBuffer, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
			return result.stdout
		} catch { throw new Error(`Git ${args[0]} failed. Check repository access and retry bot_backup sync.`) }
	}
	try {
		await git('clone', '--quiet', '--no-checkout', '--depth=1', '--branch=main', ...(peer ? ['--filter=blob:none'] : []), url, '.')
		const read = async (file: string) => await git('ls-tree', 'HEAD', '--', file) ? git('show', `HEAD:${file}`) : null
		const raw = await read(peer ? 'peers.json' : 'bot.json')
		if (peer && raw && JSON.parse(raw).blob !== (await git('rev-parse', 'HEAD:bot.json')).trim()) {
			throw new Error('Stale peer roster. Run bot_backup sync on the receiving bot.')
		}
		return await use(raw, async (body, reason, file = 'bot.json') => {
			await git('read-tree', 'HEAD')
			await writeFile(join(cwd, file), body, { flag: 'wx', mode: 0o600 })
			const files = [file]
			if (file === 'bot.json') {
				const access = routing(JSON.parse(body), (await git('hash-object', file)).trim())
				if (raw === body && await read('peers.json') === access) return
				await writeFile(join(cwd, 'peers.json'), access, { flag: 'wx', mode: 0o600 })
				files.push('peers.json')
			}
			await git('add', '--', ...files)
			// A worktree commit fetches missing blobs, including the host's private snapshot.
			const tree = (await git('write-tree', '--missing-ok')).trim()
			const commit = await git('-c', 'user.name=Amp Bot', '-c', 'user.email=bot@localhost', 'commit-tree', tree, '-p', 'HEAD', '-m', `chore(bot): ${reason}`)
			await git('push', '--quiet', 'origin', `${commit.trim()}:refs/heads/main`)
		}, read)
	} finally {
		await rm(cwd, { recursive: true, force: true })
	}
}

export async function sync(db: Database, identity: Identity, username: string, project: string, reason: string, keepLocal = false) {
	const { projectID, url } = await repository(project, identity.owner, username)
	return checkout(url, async (raw, push) => {
		const remote = raw === null ? null : digest(raw)
		const body = db.transaction(() => {
			const link = binding(db)
			if (link && link.projectID !== projectID) throw new Error('This bot is already bound to a different project.')
			const body = snapshot(db, identity)
			checkContent(body)
			// A push may have reached Amp just before the orb lost the acknowledgement.
			const known = remote === (link?.synced ?? null) || (remote !== null && remote === link?.pending)
			if (!known && raw !== body) {
				if (!keepLocal) throw new Error('The remote snapshot changed. Compare both copies before retrying. Neither was overwritten.')
				// Replace only this bot's own snapshot. Git keeps the replaced version.
				if (raw !== null) parseSnapshot(raw, identity)
			}
			db.run('INSERT OR REPLACE INTO backup VALUES (1, ?, ?, ?, ?)', [project, projectID, remote, digest(body)])
			return body
		}).immediate()
		await push(body, reason)
		db.run('UPDATE backup SET synced=pending, pending=NULL WHERE pending=?', [digest(body)])
		return backupStatus(db, identity)
	})
}

export async function restore(create: () => Database, identity: Identity, username: string, project: string) {
	const { projectID, url } = await repository(project, identity.owner, username)
	return checkout(url, async raw => {
		if (raw === null) throw new Error('No bot.json in this project.')
		checkContent(raw)
		const data = parseSnapshot(raw, identity)
		using db = create()
		db.transaction(() => {
			if (db.query('SELECT 1 FROM profile UNION ALL SELECT 1 FROM notes UNION ALL SELECT 1 FROM roster UNION ALL SELECT 1 FROM tasks UNION ALL SELECT 1 FROM library').get() || binding(db)) {
				throw new Error('Restore requires an empty bot. Local data was preserved.')
			}
			saveProfile(db, data.profile)
			for (const n of data.notes) db.run('INSERT INTO notes (key, value, updated, path) VALUES (?, ?, ?, ?)', [n.key, n.value, n.updated, n.path])
			for (const c of data.roster) db.run('INSERT INTO roster (name, thread) VALUES (?, ?)', [c.name, c.thread])
			for (const t of data.tasks) db.run('INSERT INTO tasks (key, version, status, body, worker, pr) VALUES (?, ?, ?, ?, ?, ?)', [t.key, t.version, t.status, t.body, t.worker, t.pr])
			for (const entry of data.library ?? []) storeEntry(db, entry)
			// Routines aren't restored, so the check compares everything else. The next save drops them from the backup.
			const { routines: _, ...expected } = JSON.parse(raw) as Record<string, unknown>
			if (data.routines === undefined ? snapshot(db, identity) !== raw : snapshot(db, identity) !== JSON.stringify(expected, null, 2) + '\n') {
				throw new Error('Unexpected snapshot contents. Local data was preserved.')
			}
			db.run('INSERT INTO backup VALUES (1, ?, ?, ?, NULL)', [project, projectID, digest(raw)])
		}).immediate()
		return backupStatus(db, identity)
	})
}
