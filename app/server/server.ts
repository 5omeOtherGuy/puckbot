// PuckBot server: the web shell -> this server -> a bot's Amp thread and back.
// Chat, history and bot setup go through Amp's Threads API with AMP_THREADS_TOKEN (threads.ts).
// The bundled Amp CLI, which uses this host's Amp login, still reads Connect apps, orb sizes and
// thread visibility. Nothing here logs or forwards either credential.
import { existsSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { plugins, servers, skills, tools, type Apps, type Tool } from './apps.ts'
import { total, usage, week, type Usage } from './usage.ts'
import { Backup } from './details.ts'
import { listen, live, providers, ready as readyDictation, text as dictationText } from './dictation.ts'
import { EDIT, SETUP, parse, ROUTINE_EDIT, shown, type Message } from './history.ts'
import { version } from './package.json'
import { availableUpdate } from './releases.ts'
import { ApiError, actor, create, Messages, messageID, metadata, pin, post, waitForReply, type AgentState, type Raw } from './threads.ts'

type Bot = { id: string; name: string; thread: string; backup?: string }
// edit: a profile or routine change from the details pane, which the chat shows as one line.
type Job = { id: string; text: string; edit?: 'profile' | 'routine' }
type Event = { seq: number; type: string; [key: string]: unknown }
// A card from the coordinator's owner desk, and one this server saw close.
type Card = { kind: string; id: string; [key: string]: unknown }
type Closed = { card: Card; result: string; at: string }

if (!process.env.AMP_THREADS_TOKEN) {
	console.error('Set AMP_THREADS_TOKEN to an Amp personal access token for your whole account with only threads:write, threads.meta:read, threads.meta:write and threads.contents:read. See README.md.')
	process.exit(1)
}
const port = Number(process.env.PUCKBOT_PORT ?? 8796)
const release = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: import.meta.dir }).stdout.toString().trim()
let updateCheck: Promise<string | null> | undefined
let nextCheck = 0
const allowedLogin = process.env.PUCKBOT_ALLOWED_LOGIN ?? ''
// How often to read each bot's state, to pick up messages sent from Amp or by routines.
const pollMs = Number(process.env.PUCKBOT_POLL_MS ?? 3000)
const historyLimit = 200

// The Amp CLI bundled with @ampcode/sdk first, then AMP_CLI_PATH, then PATH.
const ampBin = [join(import.meta.dir, 'node_modules/.bin/amp'), process.env.AMP_CLI_PATH].find(path => path && existsSync(path)) ?? 'amp'
async function amp(args: string[]) {
	const child = Bun.spawn([ampBin, ...args], { stdout: 'pipe', stderr: 'pipe' })
	const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	if (code !== 0) throw new Error(`amp ${args[1]} exited ${code}: ${err.slice(0, 200)}`)
	return out
}
// Titles of threads that messaged a bot and aren't bots, read once each.
const titles = new Map<string, string>()
function learnTitle(thread: string) {
	if (titles.has(thread)) return
	titles.set(thread, '')
	metadata(thread).then(meta => titles.set(thread, meta.title ?? ''), () => {})
}

// Backup clones, the bot list and the Puck each bot shows, kept outside the checkout.
const stateDir = process.env.PUCKBOT_STATE ?? join(homedir(), '.local/state/puckbot')
await mkdir(stateDir, { recursive: true, mode: 0o700 })
const pucksFile = join(stateDir, 'pucks.json')
const pucks: Record<string, string> = existsSync(pucksFile) ? await Bun.file(pucksFile).json() : {}
async function saveJSON(file: string, data: unknown) {
	await writeFile(`${file}.tmp`, JSON.stringify(data, null, '\t'), { mode: 0o600 })
	await rename(`${file}.tmp`, file)
}

// PUCKBOT_BOTS="primary=Primary=T-...=<backup git URL>,routine=Routine=T-..."; the backup URL is optional.
// Without it, the bots are the ones added on the page, kept in bots.json.
const botsFile = process.env.PUCKBOT_BOTS ? '' : join(stateDir, 'bots.json')
const bots = new Map<string, Bot>(
	botsFile
		? (existsSync(botsFile) ? (await Bun.file(botsFile).json()) as Bot[] : []).map(bot => [bot.id, bot])
		: process.env.PUCKBOT_BOTS!.split(',').filter(Boolean).map((entry) => {
			const [id, name, thread, backup] = entry.split('=')
			return [id, { id, name, thread, backup }]
		}),
)
// Sidebar choices and message reactions, per bot. They are PuckBot's own and the bots never see them.
// pinned holds when the bot was pinned, so pinned bots keep the order they were pinned in.
type Prefs = { hidden?: boolean; pinned?: number; section?: string; reactions?: Record<string, string> }
const prefsFile = join(stateDir, 'prefs.json')
const prefs: Record<string, Prefs> = existsSync(prefsFile) ? await Bun.file(prefsFile).json() : {}
const REACTIONS = ['👍', '👎', '❤️', '😂', '🎉']
// Sidebar sections, in order, as Grok Bot keeps them. The entry with an empty ID marks where
// Unassigned sits; with no sections there is no list of them at all. Bots name their section by ID.
type Section = { id: string; name: string }
const sectionsFile = join(stateDir, 'sections.json')
let sections: Section[] = existsSync(sectionsFile) ? await Bun.file(sectionsFile).json() : []
const sectionOf = (id: string) => (sections.some(s => s.id && s.id === prefs[id]?.section) ? prefs[id]!.section! : '')

class BotChannel {
	queue: Job[] = []
	running = false
	events: Event[] = []
	seq = 0
	listeners = new Set<(e: Event) => void>()
	// The parsed thread, and the last event it already contains.
	snapshot: { messages: Message[]; working: boolean; version: string; through: number } = { messages: [], working: false, version: '', through: 0 }
	reading?: Promise<boolean>
	messages: Messages
	// The last state Amp reported for the bot, and what changed since the last history read.
	agent?: AgentState
	updated = ''
	readAt = 0
	cards: Card[] = []
	closed: Closed[] = []
	// The "Always allow" rules the desk keeps for this bot, and whether the desk serves it at all.
	rules: Card[] = []
	onDesk = false
	backup?: Backup

	constructor(readonly bot: Bot) {
		this.messages = new Messages(bot.thread)
		if (bot.backup) this.backup = new Backup(bot.backup, bot.thread, join(stateDir, 'backups', bot.id))
	}

	// The bot's own profile name replaces the configured one once its backup is read.
	async readDetails(maxAge: number) {
		if (!this.backup) return
		const before = JSON.stringify([this.backup.details, this.backup.error])
		await this.backup.read(maxAge)
		if (this.backup.details) this.bot.name = this.backup.details.name
		if (JSON.stringify([this.backup.details, this.backup.error]) !== before) this.emit('details', {})
	}

	// The size of the bot's orb, such as "2 cores · 4 GB", from the last sample of Amp's orb
	// metrics. Orbs keep their size, so a read every half hour is plenty.
	size = ''
	sizeAt = 0
	async readSize() {
		if (Date.now() - this.sizeAt < 30 * 60_000) return
		this.sizeAt = Date.now()
		try {
			const rows = [...(await amp(['orb', 'system-metrics', this.bot.thread])).matchAll(/(\d+) cores? \| \d+ MiB \/ (\d+) MiB/g)]
			const [, cores, mib] = rows.at(-1) ?? []
			const size = cores ? `${cores} cores · ${Math.round(Number(mib) / 1024)} GB` : ''
			if (size && size !== this.size) {
				this.size = size
				this.emit('details', {})
			}
		} catch (error) {
			console.error(`bot ${this.bot.id} orb size: ${String(error).slice(0, 200)}`)
		}
	}

	// Re-read the thread unless a PuckBot send is in progress; that run's events cover it,
	// and drain() reads again as soon as the queue is empty.
	refresh() {
		if (this.running || this.queue.length) return Promise.resolve(false)
		this.reading ??= (async () => {
			const through = this.seq
			try {
				const raws = await this.messages.read()
				this.readAt = Date.now()
				const others = [...bots.values()].map(bot => bot.thread)
				const messages = parse(raws, this.bot.thread, others)
				for (const m of messages) if (m.kind === 'from' && !others.includes(m.thread)) learnTitle(m.thread)
				const working = this.agent?.state === 'working' || this.agent?.state === 'awaiting_approval'
				const version = `${messages.length}:${working}:${Bun.hash(JSON.stringify(messages.at(-1) ?? null))}`
				if (version === this.snapshot.version) return true
				this.snapshot = { messages, working, version, through }
				this.emit('history', { version })
				return true
			} catch (error) {
				console.error(`bot ${this.bot.id} history failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`)
				return false
			} finally {
				this.reading = undefined
			}
		})()
		return this.reading
	}

	summary() {
		const { messages, version, working } = this.snapshot
		const last = messages.findLast(m => m.kind === 'me' || m.kind === 'bot')
		const replies = messages.filter(m => m.kind === 'bot').length
		return { id: this.bot.id, name: this.bot.name, thread: this.bot.thread, puck: pucks[this.bot.id], hidden: !!prefs[this.bot.id]?.hidden, pinned: prefs[this.bot.id]?.pinned ?? 0, section: sectionOf(this.bot.id), version, working, replies, cards: this.cards.length, preview: last && 'text' in last ? last.text.slice(0, 120) : '' }
	}

	emit(type: string, data: Record<string, unknown>) {
		const event = { seq: ++this.seq, type, at: Date.now(), ...data }
		this.events.push(event)
		if (this.events.length > 500) this.events.shift()
		for (const listener of this.listeners) listener(event)
	}

	enqueue(job: Job) {
		// A job ID the page already sent is the same message, not a new one.
		if (this.queue.some(queued => queued.id === job.id) || this.events.some(e => e.msg === job.id)) return
		this.queue.push(job)
		this.emit('queued', { msg: job.id, text: job.text, edit: job.edit, ahead: this.queue.length - 1 + (this.running ? 1 : 0) })
		void this.drain()
	}

	async drain() {
		if (this.running) return
		this.running = true
		while (this.queue.length > 0) {
			const job = this.queue.shift()!
			await this.run(job)
		}
		this.running = false
		void this.refresh()
	}

	// Posts the job with an ID derived from it, so a retry never adds a second message, then shows
	// each finished assistant message of the reply. Amp's API has no live stream, so text appears
	// message by message, a few seconds after each one finishes.
	async run(job: Job) {
		const started = Date.now()
		const id = messageID(`${this.bot.thread}:${job.id}`)
		this.emit('thinking', { msg: job.id })
		let blocks = 0
		let tools = 0
		const show = (reply: Raw[]) => {
			const content = reply.flatMap(raw => raw.content)
			const texts = content.filter(block => block.type === 'text' && shown(block.text ?? '')).map(block => shown(block.text ?? ''))
			const calls = content.filter(block => block.type === 'tool_use')
			for (; tools < calls.length; tools++) this.emit('tool', { msg: job.id, name: calls[tools].name })
			for (; blocks < texts.length; blocks++) this.emit('block', { msg: job.id, index: blocks, text: texts[blocks] })
		}
		try {
			await post(this.bot.thread, job.text, id)
			this.agent = await waitForReply(this.messages, raws => raws.findIndex(raw => raw.messageID === id), show).then(meta => meta.agentState)
			this.emit('done', { msg: job.id, ms: Date.now() - started, blocks })
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error)
			console.error(`bot ${this.bot.id} message ${job.id} failed: ${text.slice(0, 500)}`)
			this.emit('error', { msg: job.id, error: text.slice(0, 300) })
		}
		// bot_profile pushes the backup before the turn ends.
		if (job.edit) await this.readDetails(0)
	}
}

const channels = new Map([...bots.values()].map((bot) => [bot.id, new BotChannel(bot)]))

// Connect apps, read at most every five minutes unless the page asks for a fresh read.
let apps: Apps = { servers: [], plugins: [], official: [], mine: [], error: '', read: '' }
let appsReading: Promise<void> | undefined
function readApps(maxAge: number) {
	if (apps.read && Date.now() - Date.parse(apps.read) < maxAge) return Promise.resolve()
	appsReading ??= (async () => {
		try {
			const [mcp, list, skillList] = await Promise.all([amp(['mcp', 'remote', '--personal', 'list', '--json']), amp(['plugins', 'list']), amp(['skill', 'list', '--json'])])
			const found = plugins(list)
			apps = { servers: servers(mcp), plugins: found, ...skills(skillList, found), error: '', read: new Date().toISOString() }
		} catch (error) {
			apps = { ...apps, error: String(error instanceof Error ? error.message : error).slice(0, 200), read: new Date().toISOString() }
		} finally {
			appsReading = undefined
		}
	})()
	return appsReading
}
// Settings › Usage: each bot's usage this week, day by day. Finished days don't change, so only
// today is read again, at most every ten minutes, three reads at a time.
type BotUsage = { id: string; name: string; usage: Usage | null; daily: number[]; error: string }
let usageRead: { start: string; end: string; days: string[]; bots: BotUsage[]; read: string } | undefined
let usageReading: Promise<void> | undefined
let scopes: { list: string[]; error: string; read: number } | undefined
const pastDays = new Map<string, Usage>()
function readUsage(maxAge: number) {
	if (usageRead && Date.now() - Date.parse(usageRead.read) < maxAge) return Promise.resolve()
	usageReading ??= (async () => {
		const { start, end, days } = week()
		const jobs = [...channels.values()].flatMap(({ bot }) => days.map((day, i) => ({ bot, day, last: i === days.length - 1 })))
		const results = new Map<string, Usage | Error>()
		for (let i = 0; i < jobs.length; i += 3) {
			await Promise.all(jobs.slice(i, i + 3).map(async ({ bot, day, last }) => {
				const key = `${bot.thread}:${day.start}`
				const cached = pastDays.get(key)
				if (cached) return results.set(key, cached)
				try {
					const read = usage(await amp(['threads', 'usage', bot.thread, '--start', day.start, '--end', day.end]))
					if (!last) pastDays.set(key, read)
					results.set(key, read)
				} catch (error) {
					results.set(key, error instanceof Error ? error : new Error(String(error)))
				}
			}))
		}
		const bots = [...channels.values()].map(({ bot }) => {
			const read = days.map(day => results.get(`${bot.thread}:${day.start}`)!)
			const failed = read.find(r => r instanceof Error) as Error | undefined
			const ok = read.filter((r): r is Usage => !(r instanceof Error))
			return { id: bot.id, name: bot.name, usage: ok.length ? total(ok) : null, daily: read.map(r => r instanceof Error ? 0 : r.cost), error: failed ? failed.message.slice(0, 200) : '' }
		})
		usageRead = { start, end, days: days.map(d => d.start), bots, read: new Date().toISOString() }
		usageReading = undefined
	})()
	return usageReading
}
// A connector's tools, for its detail page. The CLI returns 50 per page.
const toolLists = new Map<string, { at: number; tools: Tool[] }>()
async function readTools(id: string) {
	const cached = toolLists.get(id)
	if (cached && Date.now() - cached.at < 10 * 60_000) return cached.tools
	const list: Tool[] = []
	for (let page = 0; page < 10; page++) {
		const { total, tools: more } = tools(await amp(['mcp', 'remote', '--personal', 'tools', id, '--json', '--page', String(page)]))
		list.push(...more)
		if (!more.length || list.length >= total) break
	}
	toolLists.set(id, { at: Date.now(), tools: list })
	return list
}

// One small metadata read per bot tells which bots changed; only those read their messages again,
// from the newest page. Neither read runs a model, so polling costs no tokens. Bots go one at a time,
// so a first start doesn't run an export for every bot at once.
async function poll() {
	for (const channel of channels.values()) {
		try {
			const meta = await metadata(channel.bot.thread)
			channel.agent = meta.agentState
			// agentState trails the agent by about 10 s, so a working bot is read every 6 s and every bot
			// at least every 5 minutes, besides each change Amp reports.
			const updated = `${meta.updatedAt}:${meta.stats?.messageCount}:${meta.agentState?.state}`
			const changed = updated !== channel.updated
			if (changed && channel.backup) channel.backup.stale = true
			const since = Date.now() - channel.readAt
			const due = changed || (channel.snapshot.working && since >= 6_000) || since >= 5 * 60_000
			if (due && await channel.refresh()) channel.updated = updated
		} catch (error) {
			console.error(`bot ${channel.bot.id} poll failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`)
		}
		const backup = channel.backup
		if (backup && (backup.stale || backup.error || channel.listeners.size)) void channel.readDetails(60_000)
	}
	setTimeout(poll, pollMs)
}
void poll()

// The coordinator's owner desk on this host, over mutual TLS. Its client key stays here; the page
// only ever sees cards and results. Without PUCKBOT_DESK_URL (https://127.0.0.1:<port>) there are no cards.
// The desk applies each decision at most once; PuckBot never retries one on its own.
const desk = process.env.PUCKBOT_DESK_URL && {
	url: process.env.PUCKBOT_DESK_URL.replace(/\/$/, ''),
	tls: Object.fromEntries(await Promise.all(([['cert', 'CERT'], ['key', 'KEY'], ['ca', 'CA']] as const)
		.map(async ([field, name]) => [field, await Bun.file(process.env[`PUCKBOT_DESK_${name}`] ?? '').text()]))),
}
function deskCall(body?: string) {
	if (!desk) throw new Error('no desk')
	// The desk accepts a decision only with its own origin and this header, like its own page sends.
	const headers = body ? { origin: desk.url, 'content-type': 'application/json', 'x-owner-desk': '1' } : undefined
	return fetch(`${desk.url}/cards`, { method: body ? 'POST' : 'GET', body, headers, tls: desk.tls })
}
const cardKey = (card: Card) => `${card.kind}:${card.id}`
let deskReading: Promise<void> | undefined
let deskError = ''
function readDesk() {
	deskReading ??= (async () => {
		try {
			const response = await deskCall()
			if (!response.ok) throw new Error(`desk answered ${response.status}`)
			const routes = (await response.json()) as { thread: string; cards: Card[] }[]
			deskError = ''
			for (const channel of channels.values()) {
				// Saved rules belong in Settings › Permissions, not in chat.
				const route = routes.find(route => route.thread === channel.bot.thread)
				channel.onDesk = !!route
				channel.rules = route?.cards.filter(card => card.kind === 'rule') ?? []
				const cards = route?.cards.filter(card => card.kind !== 'rule') ?? []
				const open = new Set(cards.map(cardKey))
				for (const card of channel.cards) {
					if (!open.has(cardKey(card)) && !channel.closed.some(c => cardKey(c.card) === cardKey(card))) {
						channel.closed.push({ card, result: 'Closed outside PuckBot', at: new Date().toISOString() })
					}
				}
				channel.closed.splice(0, channel.closed.length - 50)
				const changed = JSON.stringify(cards) !== JSON.stringify(channel.cards)
				channel.cards = cards
				if (changed) channel.emit('cards', { cards, closed: channel.closed })
			}
		} catch (error) {
			const text = String(error instanceof Error ? error.message : error)
			if (text !== deskError) console.error(`desk read failed: ${text.slice(0, 300)}`)
			deskError = text
		} finally {
			deskReading = undefined
		}
	})()
	return deskReading
}
async function pollDesk() {
	await readDesk()
	setTimeout(pollDesk, pollMs)
}
if (desk) void pollDesk()

// Dictation: the page's recording, up to 25 MB, to the provider it chose in Settings (dictation.ts).
const AUDIO: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' }
async function transcribe(req: Request, name: string) {
	const provider = providers[name]
	if (!provider?.ready) return new Response('that dictation provider is not set up', { status: 404 })
	const type = req.headers.get('content-type')?.split(';')[0].trim() ?? ''
	if (!AUDIO[type]) return new Response('send webm, mp4, ogg, wav or mp3 audio', { status: 415 })
	const audio = await req.arrayBuffer()
	if (audio.byteLength > 25_000_000) return new Response('too long', { status: 413 })
	const response = await Promise.race([provider.send({ audio, type, extension: AUDIO[type] }), Bun.sleep(120_000).then(() => null)]).catch(() => null)
	if (!response?.ok) {
		console.error(`dictation with ${name} failed: it answered ${response?.status ?? 'nothing'}`)
		return new Response('transcription failed', { status: 502 })
	}
	return Response.json({ text: dictationText(name, await response.json().catch(() => ({}))) })
}
// Decisions in flight, so a double tap or a second device can't send the same one twice at once.
const deciding = new Set<string>()

async function decide(channel: BotChannel, req: Request) {
	// A custom header can't be sent cross-site without a preflight this server never allows.
	if (req.headers.get('x-puckbot') !== '1' || !req.headers.get('content-type')?.startsWith('application/json')) {
		return new Response('forbidden', { status: 403 })
	}
	const decision = (await req.json().catch(() => null)) as { id?: unknown; action?: unknown } | null
	if (!decision || typeof decision.id !== 'string' || typeof decision.action !== 'string') return new Response('bad decision', { status: 400 })
	const card = channel.cards.find(c => c.id === decision.id)
	const lock = `${channel.bot.thread}:${decision.id}`
	if (deciding.has(lock)) return Response.json('This request is already being handled.', { status: 409 })
	deciding.add(lock)
	try {
		// The bot is always this channel's thread, whatever the page sent.
		const response = await deskCall(JSON.stringify({ ...decision, thread: channel.bot.thread }))
		const result = (await response.json()) as string
		if (response.ok && card) channel.closed.push({ card, result, at: new Date().toISOString() })
		return Response.json(result, { status: response.status })
	} catch (error) {
		console.error(`desk decision failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`)
		return Response.json('Could not confirm the result. Refresh and check before trying again.', { status: 503 })
	} finally {
		deciding.delete(lock)
		// A read that started before the decision may still show the card; read again after it.
		await deskReading
		await readDesk()
	}
}

const byThread = new Map([...channels.values()].map(channel => [channel.bot.thread, channel]))

// Starts a new bot: a private orb thread in the bot's own project, named after the bot, labeled `bot`
// so sidebar views can find every bot without a list of thread IDs, and pinned so Amp keeps its orb.
// Its first turn sets the bot's profile with the bots plugin. Returns once that turn has finished.
async function createBot(name: string, job: string, project: string) {
	const message = [
		SETUP,
		`Call bot_profile once with exactly ${JSON.stringify({ name, instructions: job })}. If using code_exec, print the tool result with text(). Save the job for future turns; do not run it now.`,
		`If bot_profile is not available, say "The bots plugin is not installed" and stop. Otherwise reply with one short line introducing yourself.`,
	].join('\n')
	const { thread } = await create({ project, title: name, labels: ['bot'], visibility: 'private', message })
	// addBot refuses the bot if this didn't pin it.
	await pin(thread.id).catch(error => console.error(`pin of ${thread.id} failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`))
	try {
		await waitForReply(new Messages(thread.id), raws => (raws.length ? 0 : -1), () => {}, 10 * 60_000)
	} catch (error) {
		console.error(`setup of ${thread.id} failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`)
	}
	return thread.id
}

// Adds a bot from the page. Its first history read proves this host's Amp login can open the thread.
async function addBot(req: Request) {
	if (!botsFile) return new Response('This server takes its bots from PUCKBOT_BOTS. Add the bot there and restart.', { status: 409 })
	const body = (await req.json().catch(() => ({}))) as { name?: unknown; thread?: unknown; backup?: unknown; job?: unknown; project?: unknown }
	const name = typeof body.name === 'string' ? body.name.trim() : ''
	const existing = typeof body.thread === 'string' ? body.thread.trim() : ''
	let thread = existing.match(/^(?:https:\/\/ampcode\.com\/threads\/)?(T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?(?:[?#].*)?$/)?.[1]
	let backup = typeof body.backup === 'string' && body.backup.trim() ? body.backup.trim() : undefined
	const project = typeof body.project === 'string' ? body.project.trim() : ''
	const job = typeof body.job === 'string' ? body.job.trim() : ''
	if (!name || name.length > 40 || /[\n\r\0]/.test(name)) return new Response('Give the bot a name of up to 40 characters.', { status: 400 })
	if (existing && !thread) return new Response('Paste an Amp thread URL like https://ampcode.com/threads/T-… or its full T-… ID.', { status: 400 })
	if (backup && !/^https:\/\/ampcode\.com\/@[\w.-]+\/[\w.-]+$/.test(backup)) return new Response('The backup must be an https://ampcode.com/@you/project URL.', { status: 400 })
	if (!thread && !job) return new Response('Describe the bot’s job, or paste an existing bot thread.', { status: 400 })
	if (!thread) {
		// The bot's project holds its thread and its backup. Amp's API can't create projects.
		const path = project.match(/^https:\/\/ampcode\.com\/@([\w.-]+\/[\w.-]+)$/)?.[1]
		if (!path) return new Response('Give the bot’s Amp project as https://ampcode.com/@you/project. Create the project in Amp first.', { status: 400 })
		backup ??= project
		try {
			thread = await createBot(name, job.slice(0, 2000), path)
		} catch (error) {
			const status = error instanceof ApiError ? error.status : 0
			if (status === 404 || status === 400) return new Response(`Amp could not start a thread in ${project}. Check that the project exists and is yours.`, { status: 400 })
			if (status === 402) return new Response('Amp is out of credits for this account.', { status: 402 })
			return new Response('Amp did not confirm the new thread. Check Amp for a new thread before retrying.', { status: 502 })
		}
	}
	const known = byThread.get(thread)
	if (known) {
		if (!backup || known.bot.backup) return new Response('That thread is already in PuckBot.', { status: 409 })
		known.bot.backup = backup
		known.backup = new Backup(backup, thread, join(stateDir, 'backups', known.bot.id))
		await saveJSON(botsFile, [...bots.values()])
		return Response.json(known.summary())
	}
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bot'
	let id = slug
	for (let n = 2; channels.has(id); n++) id = `${slug}-${n}`
	const channel = new BotChannel({ id, name, thread, backup })
	const url = `https://ampcode.com/threads/${thread}`
	if (!await channel.refresh()) return new Response(`Amp could not read ${url}. Check the URL and that the thread is yours. If setup just finished, wait a minute and add this existing thread.`, { status: 400 })
	// The API's metadata has no visibility, sharing or executor, so the CLI's export still checks them.
	type Export = { meta?: { visibility?: string; executorType?: string; sharedUserIDs?: string[]; sharedGroupIDs?: string[] } }
	const { meta } = await amp(['threads', 'export', thread]).then(out => JSON.parse(out) as Export).catch(() => ({} as Export))
	if (meta?.executorType !== 'sandbox' || meta.visibility !== 'private' || meta.sharedUserIDs?.length || meta.sharedGroupIDs?.length) {
		return new Response('Use a private Amp orb thread that you own and have not shared.', { status: 400 })
	}
	if (!existing) {
		// A search for bot_profile is not evidence that it ran. Check the plugin's result, including calls through code_exec.
		const saved = channel.messages.raws.some(m => m.content.some(b => b.type === 'tool_result' && b.run?.status === 'done' &&
			JSON.stringify(b.run.result ?? '').includes('Saved. This profile replaces the previous one now.')))
		if (!saved) return new Response(`Could not confirm bot_profile saved the job. Check the bots plugin and finish setup in ${url} before adding it as an existing thread. See Troubleshooting in the README.`, { status: 502 })
		const info = await metadata(thread).catch(() => undefined)
		if (!info?.pinned || info.title !== name || !info.labels?.includes('bot')) return new Response(`The bot saved its profile. In Amp, pin ${url}, name it ${name} and add the label bot, then add it as an existing thread.`, { status: 502 })
	}
	bots.set(id, channel.bot)
	channels.set(id, channel)
	byThread.set(thread, channel)
	await saveJSON(botsFile, [...bots.values()])
	return Response.json(channel.summary())
}

// Only this server's own page may call it: a request from another site, or through a
// hostname this server doesn't know, could otherwise read history or message a bot.
function trusted(req: Request) {
	// tailscale serve sets this header for tailnet users; refuse anyone else.
	if (allowedLogin) return req.headers.get('tailscale-user-login') === allowedLogin
	const host = req.headers.get('host') ?? ''
	return host === `localhost:${port}` || host === `127.0.0.1:${port}`
}
const nameOf = (thread: string) => byThread.get(thread)?.bot.name || titles.get(thread) || 'another thread'
function names(messages: Message[]) {
	return Object.fromEntries(messages.flatMap(m => ('thread' in m ? [[m.thread, nameOf(m.thread)]] : [])))
}

// Everything two threads said to each other, oldest first. With another bot, both sides come
// from the messages each received. With any other thread, this bot's replies follow each message.
function conversation(channel: BotChannel, other: string) {
	const mine = channel.snapshot.messages
	const entries: { thread: string; name: string; text: string; at: string }[] = []
	const peer = byThread.get(other)
	for (let i = 0; i < mine.length; i++) {
		const m = mine[i]
		if (m.kind !== 'from' || m.thread !== other) continue
		entries.push({ thread: other, name: nameOf(other), text: m.text, at: m.at })
		if (peer) continue
		for (let j = i + 1; j < mine.length && mine[j].kind !== 'from' && mine[j].kind !== 'me'; j++) {
			const reply = mine[j]
			if (reply.kind === 'bot') entries.push({ thread: channel.bot.thread, name: channel.bot.name, text: reply.text, at: reply.at })
		}
	}
	for (const m of peer?.snapshot.messages ?? []) {
		if (m.kind === 'from' && m.thread === channel.bot.thread) entries.push({ thread: channel.bot.thread, name: channel.bot.name, text: m.text, at: m.at })
	}
	return entries.sort((a, b) => a.at.localeCompare(b.at))
}

// The web shell lives next to this server in app/web.
const web = join(import.meta.dir, '..', 'web')
const files: Record<string, string> = {
	'/': 'index.html', '/app.css': 'app.css', '/app.js': 'app.js', '/data.js': 'data.js',
}
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://static.ampcode.com; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

function sse(channel: BotChannel, since: number, signal: AbortSignal) {
	const encoder = new TextEncoder()
	let listener: (e: Event) => void
	return new Response(
		new ReadableStream({
			start(controller) {
				const send = (e: Event) => controller.enqueue(encoder.encode(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`))
				for (const e of channel.events) if (e.seq > since) send(e)
				listener = send
				channel.listeners.add(listener)
				const ping = setInterval(() => controller.enqueue(encoder.encode(': ping\n\n')), 15000)
				signal.addEventListener('abort', () => {
					clearInterval(ping)
					channel.listeners.delete(listener)
					controller.close()
				})
			},
		}),
		{ headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } },
	)
}

type Listener = ReturnType<typeof listen>
Bun.serve<{ listener?: Listener }>({
	hostname: '127.0.0.1',
	port,
	idleTimeout: 0,
	// Live dictation (dictation.ts): binary messages are audio, the text "stop" ends it.
	websocket: {
		idleTimeout: 120,
		// The bots' names, so dictation writes "Indi" and not "India". OpenAI refuses keywords with line breaks or angle brackets.
		open(ws) { ws.data.listener = listen({ send: text => ws.send(text), close: () => ws.close() }, [...new Set(['PuckBot', ...[...channels.values()].map(c => c.bot.name.replace(/[<>\r\n]/g, ' ').trim())])].filter(Boolean)) },
		message(ws, message) {
			if (typeof message === 'string') { if (message === 'stop') ws.data.listener?.stop() }
			else ws.data.listener?.audio(message)
		},
		close(ws) { ws.data.listener?.close() },
	},
	async fetch(req, server) {
		if (!trusted(req)) return new Response('forbidden', { status: 403 })
		const url = new URL(req.url)
		const [, api, botId, action] = url.pathname.split('/')
		if (req.method === 'GET' && files[url.pathname]) {
			return new Response(Bun.file(join(web, files[url.pathname])), { headers: { 'content-security-policy': csp, 'cache-control': 'no-cache' } })
		}
		if (api !== 'api') return new Response('not found', { status: 404 })
		// Every change needs the header a cross-site page can't send.
		if (req.method === 'POST' && req.headers.get('x-puckbot') !== '1') return new Response('forbidden', { status: 403 })
		if (!botId && req.method === 'POST') return addBot(req)
		if (!botId && req.method === 'GET' && url.searchParams.has('updates')) {
			if (!updateCheck || Date.now() >= nextCheck) {
				nextCheck = Date.now() + 60 * 60 * 1000
				updateCheck = availableUpdate().catch(error => {
					nextCheck = Date.now() + 60_000
					throw error
				})
			}
			try {
				return Response.json({ version, update: await updateCheck })
			} catch {
				return new Response('GitHub unavailable', { status: 503 })
			}
		}
		if (!botId) return Response.json([...channels.values()].map(channel => channel.summary()), { headers: { 'x-puckbot-release': release, 'x-puckbot-version': version, 'x-puckbot-dictation': readyDictation().join(','), 'x-puckbot-live': live() ? 'openai' : '' } })
		// A page on another site can open a socket with the owner's cookies and Tailscale identity,
		// so the socket must come from this page's own address.
		if (botId === 'listen' && req.method === 'GET') {
			if (!live()) return new Response('live dictation is not set up', { status: 404 })
			const origin = req.headers.get('origin') ?? ''
			const hosts = [req.headers.get('host'), req.headers.get('x-forwarded-host')].filter(Boolean)
			if (!hosts.some(host => origin === `https://${host}` || origin === `http://${host}`)) {
				console.error(`live dictation refused a socket from another address`)
				return new Response('forbidden', { status: 403 })
			}
			return server.upgrade(req, { data: {} }) ? undefined : new Response('expected a WebSocket', { status: 400 })
		}
		if (botId === 'transcribe' && req.method === 'POST') return transcribe(req, url.searchParams.get('provider') ?? '')
		if (botId === 'usage' && req.method === 'GET') {
			await readUsage(url.searchParams.has('fresh') ? 30_000 : 10 * 60_000)
			return Response.json(usageRead)
		}
		// The whole list at once, so renames, moves and deletes are one change. A deleted section's
		// bots go back to Unassigned.
		// Settings › Permissions: each bot's saved rules. Removing one is a 'revoke' decision on the bot's cards route.
		if (botId === 'permissions' && req.method === 'GET') {
			if (desk) await readDesk()
			return Response.json({ desk: !!desk, error: deskError, bots: [...channels.values()].map(c => ({ id: c.bot.id, name: c.bot.name, onDesk: c.onDesk, rules: c.rules })) })
		}
		// Settings › Account: what PuckBot's Amp token may do, read at most every ten minutes.
		if (botId === 'account' && req.method === 'GET') {
			if (!scopes || Date.now() - scopes.read > 10 * 60_000) {
				scopes = await actor().then(a => ({ list: a.actor.scopes, error: '', read: Date.now() }), error => ({ list: [], error: String(error instanceof Error ? error.message : error).slice(0, 200), read: Date.now() - 9 * 60_000 }))
			}
			return Response.json({ scopes: scopes.list, error: scopes.error, desk: !!desk })
		}
		if (botId === 'sections') {
			if (req.method === 'POST') {
				const body = (await req.json().catch(() => ({}))) as { sections?: unknown }
				const list = Array.isArray(body.sections) ? body.sections as { id?: unknown; name?: unknown }[] : null
				const next = list?.map(s => ({ id: typeof s?.id === 'string' ? s.id : '-', name: s?.id === '' ? '' : typeof s?.name === 'string' ? s.name.trim() : '' }))
				if (!next || next.length > 21 || new Set(next.map(s => s.id)).size !== next.length
					|| next.some(s => s.id ? !/^[a-z0-9]{1,16}$/.test(s.id) || !s.name || s.name.length > 40 : false)) return new Response('bad sections', { status: 400 })
				sections = next.some(s => s.id) ? (next.some(s => !s.id) ? next : [...next, { id: '', name: '' }]) : []
				for (const id in prefs) if (prefs[id].section && !sections.some(s => s.id === prefs[id].section)) delete prefs[id].section
				await Promise.all([saveJSON(sectionsFile, sections), saveJSON(prefsFile, prefs)])
			}
			return Response.json(sections)
		}
		if (botId === 'apps' && req.method === 'GET') {
			await readApps(url.searchParams.has('fresh') ? 10_000 : 5 * 60_000)
			// ?tools=<id> lists one connector's tools; only IDs the list above returned.
			const id = url.searchParams.get('tools')
			if (id === null) return Response.json(apps)
			if (!apps.servers.some(s => s.id === id)) return new Response('unknown app', { status: 404 })
			try {
				return Response.json({ tools: await readTools(id) })
			} catch (error) {
				return Response.json({ tools: [], error: String(error instanceof Error ? error.message : error).slice(0, 200) })
			}
		}
		const channel = channels.get(botId)
		if (!channel) return new Response('unknown bot', { status: 404 })

		if (action === 'events') {
			const since = Number(req.headers.get('last-event-id') ?? url.searchParams.get('since') ?? 0)
			return sse(channel, since, req.signal)
		}
		if (action === 'messages' && req.method === 'GET') {
			if (!channel.snapshot.version) await channel.refresh()
			const { messages, version, through, working } = channel.snapshot
			const recent = messages.slice(-historyLimit)
			return Response.json({ version, through, working, names: names(recent), messages: recent, reactions: prefs[channel.bot.id]?.reactions ?? {}, cards: channel.cards, closed: channel.closed })
		}
		if (action === 'cards' && req.method === 'POST' && desk) return decide(channel, req)
		if (action === 'conversation' && req.method === 'GET') {
			const other = url.searchParams.get('with') ?? ''
			return Response.json({ name: nameOf(other), entries: conversation(channel, other) })
		}
		if (action === 'messages' && req.method === 'POST') {
			const { id, text } = (await req.json()) as { id?: string; text?: string }
			if (!text?.trim()) return new Response('empty message', { status: 400 })
			// The page picks the ID so it can place events that arrive before this response.
			const job = { id: id && /^[\w-]{8,64}$/.test(id) ? id : crypto.randomUUID(), text: text.trim() }
			channel.enqueue(job)
			return Response.json({ id: job.id })
		}
		if (action === 'details' && req.method === 'GET') {
			void channel.readSize()
			await channel.readDetails(15_000)
			return Response.json({
				connected: !!channel.backup, details: channel.backup?.details ?? null, error: channel.backup?.error ?? '',
				size: channel.size,
			})
		}
		if (action === 'puck' && req.method === 'POST') {
			const { puck } = (await req.json().catch(() => ({}))) as { puck?: unknown }
			if (typeof puck !== 'string' || !/^[a-z0-9-]{1,64}$/.test(puck)) return new Response('unknown puck', { status: 400 })
			pucks[channel.bot.id] = puck
			await saveJSON(pucksFile, pucks)
			return Response.json(channel.summary())
		}
		// { hidden }, { pinned }, { section } or { react: { key, emoji } }. An empty section or emoji removes it.
		if (action === 'prefs' && req.method === 'POST') {
			const body = (await req.json().catch(() => ({}))) as { hidden?: unknown; pinned?: unknown; section?: unknown; react?: { key?: unknown; emoji?: unknown } }
			const mine = (prefs[channel.bot.id] ??= {})
			if (body.hidden !== undefined) {
				if (typeof body.hidden !== 'boolean') return new Response('bad hidden', { status: 400 })
				mine.hidden = body.hidden
			}
			if (body.pinned !== undefined) {
				if (typeof body.pinned !== 'boolean') return new Response('bad pinned', { status: 400 })
				if (!body.pinned) delete mine.pinned
				else mine.pinned ??= Date.now()
			}
			if (body.section !== undefined) {
				if (typeof body.section !== 'string' || (body.section && !sections.some(s => s.id === body.section))) return new Response('unknown section', { status: 400 })
				if (body.section) mine.section = body.section
				else delete mine.section
			}
			if (body.react !== undefined) {
				const { key, emoji } = body.react ?? {}
				if (typeof key !== 'string' || !/^[\w:.+-]{1,64}$/.test(key) || typeof emoji !== 'string' || (emoji && !REACTIONS.includes(emoji))) {
					return new Response('bad reaction', { status: 400 })
				}
				mine.reactions ??= {}
				if (emoji) mine.reactions[key] = emoji
				else delete mine.reactions[key]
				channel.emit('reactions', { reactions: mine.reactions })
			}
			await saveJSON(prefsFile, prefs)
			return Response.json(channel.summary())
		}
		// A profile edit is a short turn in the bot's own thread: the bot calls bot_profile, which
		// saves the change and its backup, so the bot uses it from its next turn on.
		if (action === 'profile' && req.method === 'POST') {
			const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
			const edit: Record<string, string> = {}
			for (const field of ['name', 'title', 'zone', 'publicDescription'] as const) {
				const value = body[field]
				if (value === undefined) continue
				if (typeof value !== 'string' || value.length > (field === 'publicDescription' ? 140 : 80) || /[\n\r\0]/.test(value) || (field === 'name' && !value.trim())) {
					return new Response(`bad ${field}`, { status: 400 })
				}
				// An empty zone clears it; anything else must be an IANA zone, as bot_profile requires.
				if (field === 'zone' && value && !Intl.supportedValuesOf('timeZone').includes(value) && value !== 'UTC') {
					return new Response('bad zone', { status: 400 })
				}
				edit[field] = value.trim()
			}
			if (!Object.keys(edit).length) return new Response('nothing to change', { status: 400 })
			const job: Job = { id: crypto.randomUUID(), edit: 'profile', text: `${EDIT} Call bot_profile once with exactly ${JSON.stringify(edit)}. Change nothing else and call no other tool. Reply with one short line.` }
			channel.enqueue(job)
			return Response.json({ id: job.id })
		}
		// The routine toggle works the same way: the bot pauses or resumes it with bot_routine,
		// which saves the backup, so the details pane reads the new state when the turn ends.
		if (action === 'routine' && req.method === 'POST') {
			const { id, enabled } = (await req.json().catch(() => ({}))) as { id?: unknown; enabled?: unknown }
			// Only routines the bot's backup lists, so the text sent to the bot can't carry anything else.
			const routine = channel.backup?.details?.routines?.find(r => r.id === id)
			if (!routine || typeof enabled !== 'boolean') return new Response('unknown routine', { status: 400 })
			const step = enabled ? 'resume' : 'pause with reason "user_asked"'
			const job: Job = { id: crypto.randomUUID(), edit: 'routine', text: `${ROUTINE_EDIT} Call bot_routine with action "get" and id ${JSON.stringify(routine.id)}, then ${step} using the version it returns. Skip the second call if it is already ${enabled ? 'enabled' : 'paused'}. Change nothing else and call no other tool. Reply with one short line.` }
			channel.enqueue(job)
			return Response.json({ id: job.id })
		}
		return new Response('not found', { status: 404 })
	},
})

console.log(`PuckBot is running. Open http://localhost:${port} (${bots.size ? [...bots.keys()].join(', ') : 'no bots yet'})`)
