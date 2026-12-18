import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { backupStatus, binding, checkContent, colors, parseProfile, profile, saveProfile, shapes, sync, threadPattern } from './backup.ts'

type Panel = { owner: string; thread: string; username: string; origin: string; file: string }
const fields = new Set(['name', 'title', 'publicDescription', 'color', 'shape', 'notify', 'hidden', 'zone', 'drafting'])
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function details(db: Database, panel: Panel) {
	const bot = profile(db)
	if (!bot) throw new Error('Missing bot profile')
	const hasRoutines = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='routines'").get()
	return {
		thread: panel.thread, revision: revision(bot), colors, shapes,
		profile: { ...bot, wake: Boolean(bot.wake) }, backup: backupStatus(db, { owner: panel.owner, thread: panel.thread }),
		tasks: db.query('SELECT key,body,status,worker,pr FROM tasks ORDER BY id DESC').all(),
		members: db.query('SELECT name,thread FROM roster ORDER BY name').all(),
		library: db.query('SELECT kind,name,description,updated FROM library ORDER BY updated DESC').all(),
		routines: hasRoutines ? db.query(`SELECT id,name,state,cron,zone,trigger,report,next,reason FROM routines
			WHERE state!='deleted' ORDER BY name`).all() : [],
		runs: hasRoutines ? db.query(`SELECT r.name, h.started,h.status,h.timing,h.result FROM runs h
			JOIN routines r ON r.id=h.routine ORDER BY h.started DESC LIMIT 30`).all() : [],
	}
}

async function edit(db: Database, panel: Panel, request: Request) {
	if (request.headers.get('origin') !== panel.origin || request.headers.get('content-type') !== 'application/json') {
		return new Response(null, { status: 403 })
	}
	const patch: unknown = await request.json().catch(() => null)
	if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
		Object.keys(patch).some(key => !fields.has(key))) return new Response(null, { status: 400 })
	const status = db.transaction(() => {
		const old = profile(db)
		if (!old || request.headers.get('if-match') !== revision(old)) return 409
		let next
		try {
			next = parseProfile({ ...old, ...patch })
			checkContent(JSON.stringify(next))
		} catch { return 422 }
		saveProfile(db, next)
		return 200
	}).immediate()
	if (status !== 200) return new Response(null, { status })
	const link = binding(db)
	if (link) {
		try { await sync(db, { owner: panel.owner, thread: panel.thread }, panel.username, link.project, 'update display preferences') }
		catch { /* The response reports pending changes, including a conflicting remote edit. */ }
	}
	return Response.json(details(db, panel))
}

export function handler(panel: Panel) {
	const host = new URL(panel.origin).host
	async function serve(request: Request) {
		const { headers, method } = request
		const auth = headers.get('x-amp-authenticated')?.split(/,\s*/)
		if (headers.get('host') !== host || headers.get('x-amp-user-id') !== panel.owner ||
			!auth?.includes('amp-user=yes') || !auth.includes('collaborator=yes')) return new Response(null, { status: 403 })
		const path = new URL(request.url).pathname
		if (method === 'GET' && path === '/') return new Response(Bun.file(join(import.meta.dir, 'panel.html')))
		if (method === 'GET' && path === '/panel.js') return new Response(Bun.file(join(import.meta.dir, 'panel.js')))
		using db = new Database(panel.file, { readwrite: true, create: false })
		db.exec('PRAGMA busy_timeout=3000')
		if (method === 'GET' && path === '/details') return Response.json(db.transaction(() => details(db, panel))())
		if (method === 'PATCH' && path === '/profile') return await edit(db, panel, request)
		if (method === 'GET' && path === '/entry') {
			const params = new URL(request.url).searchParams
			const item = db.query('SELECT name,body FROM library WHERE kind=? AND name=?').get(params.get('kind'), params.get('name'))
			if (item) return Response.json(item)
		}
		return new Response(null, { status: 404 })
	}
	return async (request: Request) => {
		const response = await serve(request).catch(() => new Response(null, { status: 503 }))
		response.headers.set('Cache-Control', 'private, no-store')
		response.headers.set('X-Amp-Review-Widget', 'off')
		response.headers.set('X-Content-Type-Options', 'nosniff')
		response.headers.set('Referrer-Policy', 'no-referrer')
		response.headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://ampcode.com 'self'")
		return response
	}
}

if (import.meta.main) {
	const [owner, thread, username] = process.argv.slice(2)
	const { PUBLIC_URL, PORT, AMP_THREAD_ID } = process.env
	if (!owner || !username || thread !== AMP_THREAD_ID || !threadPattern.test(thread) || !PUBLIC_URL || !PORT) throw new Error('Start bot details from its own Amp orb.')
	const key = createHash('sha256').update(`${owner}\n${thread}`).digest('hex')
	const file = join(import.meta.dir, '..', key + '.sqlite')
	Bun.serve({ port: Number(PORT), hostname: '127.0.0.1', maxRequestBodySize: 8192,
		fetch: handler({ owner, thread, username, origin: new URL(PUBLIC_URL).origin, file }) })
}
