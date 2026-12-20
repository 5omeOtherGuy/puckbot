// A bot's details pane, read from its private Git backup (bot.json). The bot pushes that file
// itself after each change, so it is as fresh as the bot's last save. Bots list their routines
// there once their plugin includes them; until then the list is missing, not empty.
import { parseSnapshot } from '../../bots/backup.ts'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export type Details = {
	name: string; title: string; zone: string; instructions: string; memory: number; contacts: string[]
	// The Manage page: the one-line description and the account names the bot was told it uses.
	description: string; accounts: string
	tasks: { key: string; status: string; body: string }[]; done: number
	library: { kind: string; name: string; description: string; updated: string }[]
	routines: { id: string; name: string; state: string; cron: string | null; zone: string | null; trigger: string | null }[] | null
	saved: string
}

async function git(dir: string, ...args: string[]) {
	const child = Bun.spawn(['git', '-C', dir, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
	const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
	if (code !== 0) throw new Error(`git ${args[0]} exited ${code}`)
	return out
}

export class Backup {
	details?: Details
	error = ''
	stale = true
	readAt = 0
	reading?: Promise<void>

	// dir holds a bare clone of the backup; only the newest commit is fetched.
	constructor(readonly url: string, readonly thread: string, readonly dir: string) {}

	// Reads again when the last read is older than maxAge.
	read(maxAge = 30_000) {
		if (Date.now() - this.readAt < maxAge) return Promise.resolve()
		this.reading ??= (async () => {
			// A change during the fetch must still trigger the next read.
			this.stale = false
			try {
				if (!existsSync(join(this.dir, 'HEAD'))) {
					await mkdir(this.dir, { recursive: true, mode: 0o700 })
					await git(this.dir, 'init', '--bare', '-q')
				}
				await git(this.dir, 'fetch', '-q', '--depth=1', this.url, 'main')
				const raw = await git(this.dir, 'show', 'FETCH_HEAD:bot.json')
				const saved = (await git(this.dir, 'log', '-1', '--format=%cI', 'FETCH_HEAD')).trim()
				// The thread must match, so another bot's backup can't stand in for this one.
				const owner = (JSON.parse(raw) as { owner?: string }).owner ?? ''
				const data = parseSnapshot(raw, { owner, thread: this.thread })
				const open = data.tasks.filter(task => task.status !== 'completed' && task.status !== 'canceled')
				this.details = {
					name: data.profile.name, title: data.profile.title ?? '', zone: data.profile.zone ?? '',
					description: data.profile.publicDescription ?? '', accounts: data.profile.accounts,
					instructions: data.profile.instructions, memory: data.notes.length, contacts: data.roster.map(contact => contact.name),
					tasks: open.reverse().map(task => ({ key: task.key, status: task.status, body: task.body.split('\n')[0].slice(0, 160) })),
					done: data.tasks.length - open.length,
					library: (data.library ?? []).map(({ kind, name, description, updated }) => ({ kind, name, description, updated })),
					routines: data.routines ?? null,
					saved,
				}
				this.error = ''
			} catch (error) {
				this.error = String(error instanceof Error ? error.message : error).slice(0, 200)
			} finally {
				this.readAt = Date.now()
				this.reading = undefined
			}
		})()
		return this.reading
	}
}
