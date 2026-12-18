import type { Database } from 'bun:sqlite'
import { entryName, parseEntry, storeEntry, type Entry } from './backup.ts'

function replace(body: string, input: Record<string, unknown>) {
	const { find, replacement, all } = input
	if (typeof find !== 'string' || !find || typeof replacement !== 'string') throw new Error('Supply exact nonempty find text and replacement text.')
	const start = body.indexOf(find)
	if (start < 0) throw new Error('No exact match. Read the latest version first.')
	if (all !== true && body.indexOf(find, start + 1) >= 0) throw new Error('Multiple matches. Include more context or set all to true.')
	const parts = body.split(find)
	if (body.length + (parts.length - 1) * (replacement.length - find.length) > 200000) throw new Error('Page exceeds 200000 characters.')
	return parts.join(replacement)
}

export function library(db: Database, input: Record<string, unknown>) {
	const { kind, action, limit = 20, query = '', after = '' } = input
	if (kind !== 'skill' && kind !== 'page') throw new Error('Choose skill or page.')
	if (action === 'list') {
		if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50 || typeof query !== 'string' ||
			typeof after !== 'string' || (after && !Number.isFinite(Date.parse(after)))) throw new Error('Use a text query, a date and a limit of 1 to 50.')
		return db.query(`SELECT name, description, revision, updated FROM library WHERE kind=? AND updated>?
			AND instr(lower(name || ' ' || description),lower(?))>0 ORDER BY updated DESC,rowid DESC LIMIT ?`)
			.all(kind, after && new Date(after).toISOString(), query.trim(), limit)
	}
	const name = entryName(input.name)
	return db.transaction(() => {
		const old = db.query<Entry, [string, string]>('SELECT * FROM library WHERE kind=? AND name=?').get(kind, name)
		if (action === 'read') {
			if (!old) throw new Error('No such library entry.')
			return old
		}
		if (old && input.revision !== old.revision || !old && input.revision !== undefined) throw new Error('Library revision conflict. Read the current entry before editing.')
		if (action === 'remove' && old) {
			db.run('DELETE FROM library WHERE kind=? AND name=?', [kind, name])
			return { removed: name }
		}
		if (action !== 'write' && !(action === 'edit' && old)) throw new Error('Write a new entry before editing or removing it.')
		const body = action === 'edit' && old ? replace(old.body, input) : input.body
		const entry = parseEntry({ kind, name, description: input.description ?? old?.description, body,
			revision: crypto.randomUUID(), updated: new Date().toISOString() })
		if (old && old.body === entry.body && old.description === entry.description) return { name, revision: old.revision }
		storeEntry(db, entry)
		return { name, revision: entry.revision }
	}).immediate()
}
