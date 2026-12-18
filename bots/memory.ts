import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { checkContent, text, type Note } from './backup.ts'

function factPath(input: Record<string, unknown>) {
	if (input.type === undefined) return null
	if (input.type === 'user_profile') return '/me/profile'
	if (input.type === 'behavior') return '/bot/rules'
	const kind = input.type === 'workstream' ? 'workstream' : input.kind
	if (input.type !== 'workstream' && (input.type !== 'world' || typeof kind !== 'string' || !['person', 'place', 'organization'].includes(kind))) {
		throw new Error('Use behavior, workstream or world with a person, place or organization.')
	}
	const slug = text(input.name, 'name', 120).normalize('NFC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)?.join('-')
	if (!slug) throw new Error('Use a name containing letters or numbers.')
	return `/bot/${kind}/${slug}`
}

function wording(value: string) {
	return value.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(word => word !== 'and').join(' ')
}

export function editFacts(db: Database, input: Record<string, unknown>) {
	const { action, values } = input
	if (input.type !== 'workstream' || (action !== 'remember' && action !== 'forget') || input.key !== undefined || input.value !== undefined ||
		!Array.isArray(values) || !values.length || values.length > 200) {
		throw new Error('Use 1 to 200 values with remember or forget in one named workstream. Omit key and value.')
	}
	const path = factPath(input)
	const facts = values.map(value => text(value, 'fact', 1000))
	return db.transaction(() => {
		if (action === 'forget') {
			const remove = db.query('DELETE FROM notes WHERE path=? AND value=?')
			let removed = 0
			for (const value of facts) removed += remove.run(path, value).changes
			return { removed }
		}
		checkContent(JSON.stringify([input.name, ...facts]))
		const rows = facts.map(value => remember(db, { ...input, value }))
		return { saved: rows.filter(row => row.saved).length, near: rows.flatMap(row => row.near ? [row.near] : []) }
	}).immediate()
}

export function remember(db: Database, input: Record<string, unknown>) {
	const value = text(input.value, 'value', 1000)
	const path = factPath(input)
	const key = input.key === undefined ? randomBytes(8).toString('hex') : text(input.key, 'key', 100)
	return db.transaction(() => {
		const existing = input.key === undefined ? null : db.query<{ path: string | null }, [string]>('SELECT path FROM notes WHERE key=?').get(key)
		const folder = path ?? existing?.path ?? null
		const duplicate = db.query<{ key: string }, [string | null, string]>('SELECT key FROM notes WHERE path IS ? AND value=? LIMIT 1').get(folder, value)
		if (duplicate) return { saved: false, key: duplicate.key }
		if (existing) db.run('DELETE FROM notes WHERE key=?', [key])
		const phrase = wording(value)
		const near = phrase && db.query<Pick<Note, 'key' | 'value'>, [string | null]>('SELECT key, value FROM notes WHERE path IS ?').all(folder)
			.find(note => wording(note.value) === phrase)?.key
		db.run('INSERT INTO notes (key, value, updated, path) VALUES (?, ?, ?, ?)', [key, value, new Date().toISOString(), folder])
		return { saved: true, key, near }
	}).immediate()
}

export function forget(db: Database, input: Record<string, unknown>) {
	if ((input.key === undefined) === (input.value === undefined)) throw new Error('Supply either the key or the exact text.')
	if (input.key !== undefined) return db.run('DELETE FROM notes WHERE key=?', [text(input.key, 'key', 100)]).changes
	const value = text(input.value, 'value', 1000)
	return db.transaction(() => {
		const matches = db.query('SELECT key FROM notes WHERE value=? LIMIT 2').all(value)
		if (matches.length > 1) throw new Error('Multiple notes match. Forget one by key.')
		return db.run('DELETE FROM notes WHERE value=?', [value]).changes
	}).immediate()
}

function searchable(value: string) {
	return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
}

function date(value: unknown) {
	if (value === undefined) return null
	if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
		throw new Error('Use a UTC calendar date in YYYY-MM-DD format.')
	}
	return value
}

function fact({ key, value, updated, path: folder, origin }: Note & { origin?: 'dream' | null }) {
	const path = folder ?? '/bot/notes'
	const note = { key, value, updated }
	if (path === '/me/profile') return { ...note, path, type: 'user_profile', origin: origin ?? undefined }
	const type = path === '/bot/rules' ? 'behavior' : path.startsWith('/bot/workstream/') ? 'workstream' : path === '/bot/notes' ? 'note' : 'world'
	return { ...note, path, type }
}

export function recentNotes(db: Database) {
	return db.query<Note, []>('SELECT * FROM notes ORDER BY id DESC LIMIT 8').all().map(fact)
}

export function recall(db: Database, input: Record<string, unknown>) {
	const offset = input.offset ?? 0
	const limit = input.limit ?? 20
	if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Use a nonnegative offset.')
	if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Use a limit from 1 to 50.')
	const after = date(input.after)
	const before = date(input.before)
	const within = input.within === undefined ? null : text(input.within, 'within', 300)
	const path = input.path === undefined ? null : text(input.path, 'path', 300)
	const query = input.query === undefined ? '' : searchable(text(input.query, 'query', 200))
	const candidates = db.query<Note, [string | null, string | null]>(`
		SELECT * FROM notes WHERE (?1 IS NULL OR updated >= ?1)
		AND (?2 IS NULL OR updated < ?2) ORDER BY id DESC`).all(after, before).map(fact).filter(n =>
		(!path || n.path === path) && (!within || n.type === within || n.path === within || n.path.startsWith(within + '/')))
	if (!query) return { notes: candidates.slice(offset, offset + limit), searched: candidates.length, next: candidates.length > offset + limit ? offset + limit : null }
	const words = new Set(query.match(/[\p{L}\p{N}]+/gu))
	const ranked = candidates.map(note => {
		const source = searchable(`${note.key}\n${note.path}\n${note.value}${'origin' in note && note.origin ? '\nsaved by a dream' : ''}`)
		const terms = new Set(source.match(/[\p{L}\p{N}]+/gu))
		let score = 0
		for (const word of words) if (terms.has(word)) score++
		return { note, score, literal: source.includes(query) }
	})
	const matches = ranked.filter(row => row.literal || row.score > 0)
		.sort((a, b) => Number(b.literal) - Number(a.literal) || b.score - a.score)
	return { notes: matches.slice(offset, offset + limit).map(row => row.note), searched: candidates.length, next: matches.length > offset + limit ? offset + limit : null }
}
