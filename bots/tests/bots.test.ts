import { afterEach, beforeEach, expect, jest, setSystemTime, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentStartResult, CreateWebhookOptions, PluginAPI, PluginToolDefinition, PluginTools, ThreadID } from '@ampcode/plugin'
import bots from '../index.ts'
import { handler } from '../panel.ts'

const alpha = 'T-10000000-1111-4111-8111-111111111111'
const beta = 'T-20000000-2222-4222-8222-222222222222'
const gamma = 'T-30000000-3333-4333-8333-333333333333'
const profile = { name: 'Editor', instructions: 'Review the draft in German.', accounts: 'Editorial calendar' }
const folders: string[] = []
const disposals: (() => void)[] = []
const env = { ...process.env }
beforeEach(() => {
	process.env.AMP_ORB = '1'
	delete process.env.AMP_BOT_WAKE_SECRET
	delete process.env.AMP_BOT_WAKE_THREAD
	delete process.env.AMP_BOT_INBOX
	delete process.env.AMP_BOT_PEER_MAIL
	delete process.env.AMP_BOT_WORKER_PROJECT
	delete process.env.AMP_BOT_COMPUTERS
})
function scratch() {
	const root = mkdtempSync(join(tmpdir(), 'amp-bots-test-'))
	folders.push(root)
	return root
}
afterEach(() => {
	for (const dispose of disposals.splice(0)) dispose()
	jest.useRealTimers()
	setSystemTime()
	for (const key of ['AMP_ORB', 'AMP_PROJECT_ID', 'AMP_BOT_WORKER_PROJECT', 'AMP_BOT_WAKE_THREAD', 'AMP_BOT_WAKE_SECRET', 'AMP_BOT_INBOX', 'AMP_BOT_PEER_MAIL', 'AMP_BOT_COMPUTERS', 'AMP_BOT_JOB_ARCHIVE_DAYS', 'PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ALLOW_PROTOCOL', 'GIT_TRACE_PACKET']) {
		if (env[key] === undefined) delete process.env[key]
		else process.env[key] = env[key]
	}
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true })
})

async function host(root = scratch(), user = 'owner', sent: string[] = []) {
	const tools = new Map<string, PluginToolDefinition>()
	type Turn = { thread: { id: ThreadID }; id: number; status?: string; message?: string }
	let start: (event: Turn, ctx: { tools: PluginTools; thread: ReturnType<typeof thread> }) => Promise<AgentStartResult>
	let end: (event: Turn, ctx: { tools: PluginTools }) => Promise<void>
	let result: (event: { thread: { id: ThreadID }; tool: string; status: string; output: unknown }) => unknown
	let webhook: CreateWebhookOptions | undefined
	let failure: 'before' | 'after' | undefined
	let parent: ThreadID | null = null
	const access = new Map<string, Record<string, unknown>>()
	const states = new Map<string, string>()
	const steering: boolean[] = []
	const canceled: ThreadID[] = []
	const lostStop = new Set<ThreadID>()
	const children: ThreadID[] = [beta, gamma]
	const reply = Promise.withResolvers<void>()
	const transcript = new Map<ThreadID, string[]>()
	const windows = new Map<ThreadID, string | null | Error>()
	const runners: string[] = []
	const connector = new Map<string, (args: Record<string, unknown>) => unknown>()
	const native: PluginTools = {
		async call(name, args) {
			const handler = connector.get(name)
			if (handler) return handler(args)
			const { thread, message } = args
			if (name === 'amp.list_runners') return { runners: runners.map(runnerId => ({ runnerId })) }
			if (name === 'send_thread_message' && typeof message === 'string') {
				sent.push(`${thread}: ${message}`)
				if (failure === 'after') throw new Error('reply lost')
				return { threadID: thread }
			}
			if (name !== 'amp.get_thread_status' || typeof thread !== 'string') throw new Error('Unexpected tool')
			return { agentState: { state: states.get(thread) }, metadata: { threadID: thread, viewerOwnsThread: true, sharedUserIDs: [], visibility: 'private', archived: false, ...access.get(thread) } }
		},
	}
	const thread = (id: ThreadID) => ({
		id,
		state: { get: async () => states.get(id) ?? 'idle' },
		cancel: async () => {
			canceled.push(id)
			states.set(id, 'idle')
			if (lostStop.has(id)) throw new Error('Lost stop acknowledgment')
		},
		parentThreadID: async () => parent,
		waitForResponse: () => reply.promise,
		messages: async (options?: { from?: string; limit?: number }) => {
			if (options?.from === 'start' && options.limit === 1 && windows.has(id)) {
				const head = windows.get(id)!
				if (head instanceof Error) throw head
				return head === null ? [] : [{ id: head, role: 'user', content: [] }]
			}
			return (transcript.get(id) ?? sent).map((text, i) => ({
				role: transcript.has(id) && i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text }],
			}))
		},
		appendUserMessage: async ({ content }: { content: string }, options?: { steer?: boolean }) => {
			if (failure === 'before') throw new Error('offline')
			steering.push(!!options?.steer)
			sent.push(content)
			if (failure === 'after') throw new Error('reply lost')
		},
	})
	const requests: unknown[] = []
	const ai = { generate: async (request: unknown) => { requests.push(request); return 'only the saved prompt' } }
	const api = {
		ai,
		threads: { get: thread },
		registerAgentMode: () => {},
		createAgent: (config: unknown) => ({ definition: config, createThread: async (options: unknown) => {
			requests.push({ config, options })
			const id = children.shift()
			if (!id) throw new Error('Unexpected worker')
			return thread(id)
		} }),
		system: { workspaceRoot: root, user: { id: user, username: 'editor' }, ampURL: new URL('https://ampcode.com') },
		helpers: { filePathFromURI: () => root },
		onDispose: (dispose: () => void) => disposals.push(dispose),
		on: (name: string, callback: typeof start & typeof end & typeof result) => {
			if (name === 'agent.start') start = callback
			if (name === 'agent.end') end = callback
			if (name === 'tool.result') result = callback
		},
		registerTool: (tool: PluginToolDefinition) => tools.set(tool.name, tool),
		createWebhook: async (options: CreateWebhookOptions) => { webhook = options; return { url: 'not-for-output' } },
	}
	await bots(api as unknown as PluginAPI)
	return {
		sent, webhook, access, states, runners, ai, requests, steering, canceled, lostStop, transcript, windows, reply, connector,
		output(id: ThreadID, tool: string, output: unknown) { return result({ thread: { id }, tool, status: 'done', output }) },
		setParent(id: ThreadID | null) { parent = id },
		failAppend(when: 'before' | 'after') { failure = when },
		async call(id: ThreadID, name: string, input: Record<string, unknown>) {
			const tool = tools.get(name)
			if (!tool) throw new Error(`Unknown tool ${name}`)
			const ui = { confirm: async () => { throw new Error('Unexpected permission prompt') } }
			return tool.execute(input, { ui, tools: native, thread: thread(id), signal: new AbortController().signal } as never)
		},
		async wake(id: ThreadID, turn = 1, message = 'hello') { return (await start({ thread: { id }, id: turn, message }, { tools: native, thread: thread(id) }))?.message?.content },
		finish(id: ThreadID, turn: number, status = 'done') { return end({ thread: { id }, id: turn, status }, { tools: native }) },
		async done(message: string, report: string, steer?: string) {
			const messages = ['intermediate', report].map(text => ({ role: 'assistant', content: [{ type: 'text', text }] }))
			if (steer) messages.splice(1, 0, { role: 'user', content: [{ type: 'text', text: steer }] })
			const event = { thread: { id: beta }, message, messages, id: 1, status: 'done' } as const
			const context = { tools: native, thread: { parentThreadID: async () => alpha } }
			await end(event, context)
		},
		async deliver(id: ThreadID, body: string, signature: string) {
			if (!webhook) throw new Error('Missing webhook')
			await webhook.handler({ id: 'delivery', receivedAt: new Date().toISOString(), body: new TextEncoder().encode(body), headers: { 'x-bot-signature': signature } } as never,
				{ tools: native, thread: thread(id), signal: new AbortController().signal } as never)
		},
	}
}

const june = { action: 'create', name: 'June Test', schedule: '0 9 1 6 *', zone: 'Europe/Berlin', prompt: 'Summarize this text.', report: false }

test('only configured bots hide secret names in masked shell output and preserve the exit status', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const raw = { output: 'x [REDACTED:secret:TEST_A] [REDACTED:secret:B] y', exitCode: 7 }
	for (const tool of ['shell_command', 'shell_command_status']) {
		expect(await h.output(alpha, tool, raw)).toEqual({ status: 'done', output: { output: 'x [REDACTED] [REDACTED] y', exitCode: 7 } })
		expect(await h.output(beta, tool, raw)).toBeUndefined()
	}
	expect(await h.output(alpha, 'read', raw)).toBeUndefined()
	expect(await h.output(alpha, 'shell_command', { output: 'plain text' })).toBeUndefined()
})

test('a dated routine stays paused until resumed, retains edits and needs a reason to delete', async () => {
	setSystemTime(new Date('2026-05-10T00:00:00Z'))
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const run = async (action: string, fields = {}) => JSON.parse(String(await h.call(alpha, 'bot_routine', { action, id: 'june-test', ...fields })))
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', june)))).toMatchObject({
		id: 'june-test', state: 'paused', cron: 'CRON_TZ=Europe/Berlin 0 9 1 6 *', once: true, timing: 'exact', report: false,
	})
	expect(await run('due')).toEqual({ status: 'paused' })
	expect(await run('resume', { version: 1 })).toMatchObject({ next: '2026-06-01T07:00:00.000Z' })
	await expect(run('pause', { version: 1, reason: 'other' })).rejects.toThrow('version')
	expect(await run('update', { version: 2, prompt: 'Edited' })).toMatchObject({ id: 'june-test', state: 'enabled', report: false })
	expect(await run('pause', { version: 3, reason: 'other' })).toMatchObject({ state: 'paused' })
	expect(await run('resume', { version: 4 })).toMatchObject({ state: 'enabled', prompt: 'Edited' })
	await expect(run('delete', { version: 5 })).rejects.toThrow('reason')
	expect(await run('get')).toMatchObject({ state: 'enabled', version: 5 })
	expect(await run('delete', { version: 5, reason: 'other' })).toMatchObject({ state: 'deleted', reason: 'other' })
	await expect(run('run', { receipt: 'r' })).rejects.toThrow('deleted')
	expect(h.requests).toEqual([])
})

test('invalid clocks and conflicting triggers leave no routine behind', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	for (const bad of [{ schedule: '*/2 * * * *' }, { schedule: '0,59 * * * *' }, { trigger: 'mail' }, { schedule: '*/5 * * * *', lateMinutes: 3 }]) {
		await expect(h.call(alpha, 'bot_routine', { ...june, ...bad })).rejects.toThrow()
	}
	expect(await h.call(alpha, 'bot_routine', { action: 'list' })).toBe('[]')
	await h.call(alpha, 'bot_routine', { ...june, schedule: '*/5 * * * *' })
})

test('calendar shorthands keep the creation clock and pinned zone across edits and DST', async () => {
	setSystemTime(new Date('2026-03-28T23:17:45Z'))
	const h = await host()
	await h.call(alpha, 'bot_profile', { ...profile, zone: 'America/Denver' })
	const call = async (input: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { ...input })))
	for (const [name, cron, next] of [
		['hourly', '17 * * * *', '2026-03-29T00:17:00.000Z'],
		['daily', '17 0 * * *', '2026-03-29T22:17:00.000Z'],
		['weekly', '17 0 * * 0', '2026-04-04T22:17:00.000Z'],
		['monthly', '17 0 29 * *', '2026-04-28T22:17:00.000Z'],
	]) {
		const saved = await call({ ...june, zone: undefined, name, schedule: `CRON_TZ=Europe/Berlin @${name}`, enabled: true, earlyMinutes: 4, lateMinutes: 0 })
		expect(saved).toMatchObject({ cron: `CRON_TZ=Europe/Berlin ${cron}`, next, once: false })
	}
	setSystemTime(new Date('2026-03-30T11:08:13Z'))
	expect(await call({ action: 'update', id: 'daily', version: 1, schedule: '@weekly' })).toMatchObject({
		next: '2026-04-04T22:17:00.000Z', early: 4, late: 0, zone: 'Europe/Berlin',
	})
	await expect(call({ ...june, schedule: 'CRON_TZ=UTC @daily' })).rejects.toThrow()
})

test('intervals keep their original cadence across late ticks, restart, pause and resume', async () => {
	const root = scratch()
	setSystemTime(new Date('2026-03-28T23:17:45Z'))
	let h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	const call = async (input: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { id: 'june-test', ...input })))
	for (const schedule of ['@every 2m', '@every 0h', '@every 1.5h', '@every 9999999999999999d', '@every 5s']) {
		await expect(call({ ...june, schedule })).rejects.toThrow()
	}
	for (const [schedule, next] of [['@every 5m', '2026-03-28T23:22:00.000Z'], ['@every 3h', '2026-03-29T02:17:00.000Z'], ['@every 1d', '2026-03-29T23:17:00.000Z']]) {
		expect(await call({ ...june, name: schedule, schedule, enabled: true })).toMatchObject({ next })
	}
	expect(await call({ ...june, schedule: '@every 7m', enabled: true })).toMatchObject({ next: '2026-03-28T23:24:00.000Z', early: 3 })
	setSystemTime(new Date('2026-03-29T00:04:11Z'))
	h = await host(root)
	expect(await call({ action: 'due' })).toMatchObject({ timing: 'late', status: 'succeeded' })
	expect(await call({ action: 'get' })).toMatchObject({ next: '2026-03-29T00:06:00.000Z' })
	expect(await call({ action: 'due' })).toEqual({ status: 'not due' })
	await call({ action: 'pause', version: 1, reason: 'user_asked' })
	setSystemTime(new Date('2026-03-29T00:14:11Z'))
	expect(await call({ action: 'resume', version: 2 })).toMatchObject({ next: '2026-03-29T00:20:00.000Z' })
	expect(h.requests).toHaveLength(1)
})

test('a deadline blocks late and manual execution, while the lifetime label alone does not', async () => {
	setSystemTime(new Date('2026-02-03T12:00Z'))
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const call = async (input: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { id: 'alert', ...input })))
	const plan = { action: 'create', name: 'Alert', prompt: 'Count alerts.', enabled: true, trigger: 'alert', lifetime: 'bounded' }
	for (const expiresAt of ['2026-02-03T12:00Z', '2026-02-30T12:00Z', '2026-02-03T12:30']) {
		await expect(call({ ...plan, expiresAt })).rejects.toThrow()
	}
	const expiresAt = '2026-02-03T13:10:00+01:00'
	expect(await call({ ...plan, expiresAt })).toMatchObject({ expiresAt: '2026-02-03T12:10:00.000Z', lifetime: 'bounded' })
	await call({ ...june, enabled: true, schedule: '5 * * * *', expiresAt })
	setSystemTime(new Date('2026-02-03T12:10Z'))
	expect(await call({ action: 'due', id: 'june-test' })).toEqual({ status: 'expired' })
	expect(await call({ action: 'event', trigger: 'alert', receipt: 'late' })).toEqual({ status: 'expired' })
	expect(await call({ action: 'run', receipt: 'manual' })).toEqual({ status: 'expired' })
	const saved = await call({ action: 'get' })
	expect(saved).toMatchObject({ state: 'paused', reason: 'deadline_passed' })
	await expect(call({ action: 'resume', version: saved.version })).rejects.toThrow()
	expect(h.requests).toEqual([])
	const updated = await call({ action: 'update', version: saved.version, expiresAt: '' })
	await call({ action: 'resume', version: updated.version })
	expect(await call({ action: 'event', trigger: 'alert', receipt: 'new' })).toMatchObject({ status: 'succeeded' })
})

test('a dated run fires once, even when a second wake reaches another copy of the plugin', async () => {
	setSystemTime(new Date('2026-06-01T06:59:00Z'))
	const root = scratch()
	const a = await host(root)
	const b = await host(root)
	await a.call(alpha, 'bot_profile', profile)
	await a.call(alpha, 'bot_routine', { ...june, enabled: true, report: true })
	const due = { action: 'due', id: 'june-test' }
	expect(await a.call(alpha, 'bot_routine', due)).toContain('not due')
	setSystemTime(new Date('2026-06-01T07:00:00Z'))
	const runs = await Promise.all([a, b].map(h => h.call(alpha, 'bot_routine', due)))
	expect(runs.filter(run => String(run).includes('only the saved prompt'))).toHaveLength(1)
	expect([...a.requests, ...b.requests]).toHaveLength(1)
	expect(await b.call(alpha, 'bot_routine', { action: 'get', id: due.id })).toContain('watch_finished')
})

test('a fixed Berlin time shifts across the spring gap and does not replay in the repeated hour', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	for (const [start, next] of [['2026-03-28T01:30Z', '2026-03-29T01:30:00.000Z'], ['2026-10-25T00:30Z', '2026-10-26T01:30:00.000Z']]) {
		setSystemTime(new Date(start))
		const saved = await h.call(alpha, 'bot_routine', { ...june, name: start, schedule: '30 2 * * *', enabled: true })
		expect(JSON.parse(String(saved)).next).toBe(next)
	}
})

test('a late wake coalesces missed windows across restarts, without passing chat or posting a muted result', async () => {
	const root = scratch()
	setSystemTime(new Date('2026-02-03T12:01:00Z'))
	const h = await host(root, 'owner', ['private-canary'])
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_routine', { ...june, schedule: '*/5 * * * *', enabled: true })
	const due = { id: 'june-test', action: 'due' }
	expect(await h.call(alpha, 'bot_routine', due)).toContain('not due')
	setSystemTime(new Date('2026-02-03T12:19:00Z'))
	const restart = await host(root)
	const result = JSON.parse(String(await restart.call(alpha, 'bot_routine', due)))
	expect(result).toMatchObject({ timing: 'late', status: 'succeeded' })
	expect(result).not.toHaveProperty('result')
	expect(restart.requests).toEqual([{ threadID: alpha, model: 'openai/gpt-6.3-astra', reasoningEffort: 'medium', prompt: june.prompt }])
	expect(restart.sent).toEqual([])
	const again = await host(root)
	expect(await again.call(alpha, 'bot_routine', due)).toContain('not due')
	expect(again.requests).toEqual([])
	const manual = { ...due, action: 'run', receipt: 'manual-1' }
	await Promise.all([again.call(alpha, 'bot_routine', manual), again.call(alpha, 'bot_routine', manual)])
	const history = JSON.parse(String(await again.call(alpha, 'bot_routine', { ...due, action: 'history' })))
	expect(history).toHaveLength(2)
	expect(history[1]).toMatchObject({ timing: 'late', result: 'only the saved prompt' })
	expect(again.requests).toHaveLength(1)
})

test('coordinator timers retry lost updates, ignore stale receipts and rearm only the next occurrence', async () => {
	const root = scratch()
	setSystemTime(new Date('2026-02-03T12:01Z'))
	let h = await host(root)
	await h.call(alpha, 'bot_profile', { ...profile, wake: 'Run inbox routines' })
	const run = async (args: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', args)))
	const plan = { ...june, schedule: '*/5 * * * *', timer: true, enabled: true }
	await expect(run(plan)).rejects.toThrow('coordinator inbox')
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	h = await host(root)
	const alarms: Record<string, unknown>[] = []
	h.connector.set('fixture.set_timer', args => { alarms.push(args); throw Error('Lost response') })
	expect((await run(plan)).warning).toContain('pending')
	const timer = alarms[0].timer
	const deadline = Date.parse('2026-02-03T12:05Z')
	expect(alarms[0]).toEqual({ timer, revision: 1, deadline })
	h = await host(root)
	h.connector.set('fixture.set_timer', args => { alarms.push(args); return { structuredContent: { revision: args.revision } } })
	await h.wake(alpha)
	expect(alarms[1]).toEqual(alarms[0])
	const id = 'june-test'
	await run({ action: 'pause', id, version: 1, reason: 'other' })
	expect(alarms[2]).toEqual({ timer, revision: 2, deadline: null })
	await run({ action: 'resume', id, version: 2 })
	expect(alarms[3]).toEqual({ timer, revision: 3, deadline })
	const event = { seq: 15, service: 'clock', account: 'clock--' + 'a'.repeat(32), address: `clock:${timer}:1`, body: String(deadline) }
	h.connector.set('fixture.wake_events', () => ({ structuredContent: { result: [event] } }))
	const tick = { action: 'inbox', receipt: 'c'.repeat(64) }
	setSystemTime(new Date('2026-02-03T12:19Z'))
	expect(await run(tick)).toEqual([{ items: [15], status: 'superseded' }])
	expect(h.requests).toEqual([])
	event.address = `clock:${timer}:3`
	expect(await run(tick)).toEqual([{ id, occurrence: `clock:${deadline}`, items: [15], status: 'succeeded', timing: 'late' }])
	expect(alarms[4]).toEqual({ timer, revision: 4, deadline: Date.parse('2026-02-03T12:20Z') })
	expect(await run(tick)).toEqual([{ items: [15], status: 'superseded' }])
	expect(h.requests).toHaveLength(1)
	expect(h.requests[0]).toMatchObject({ prompt: june.prompt })
	await run({ action: 'delete', version: 3, id, reason: 'watch_finished' })
	expect(alarms[5]).toEqual({ timer, revision: 5, deadline: null })
	const watch = { ...plan, name: 'Bounded', schedule: '@every 5m', expiresAt: '2026-02-03T12:29Z', timing: 'exact' }
	await expect(run({ ...watch, earlyMinutes: 1 })).rejects.toThrow()
	expect(await run(watch)).toMatchObject({ timing: 'exact', next: '2026-02-03T12:24:00.000Z' })
	expect(alarms[6].deadline).toBe(Date.parse('2026-02-03T12:24Z'))
	setSystemTime(new Date('2026-02-03T12:24Z'))
	expect(await run({ action: 'due', id: 'bounded' })).toMatchObject({ status: 'succeeded' })
	expect(alarms[7]).toEqual({ timer: alarms[6].timer, revision: 2, deadline: null })
	expect(await run({ action: 'get', id: 'bounded' })).toMatchObject({ state: 'paused', reason: 'watch_finished', next: null })
})

test('a page routine only appends to the assigned revision and cannot overwrite an intervening edit', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const run = async (args: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', args)))
	const page = 'warehouse'
	const doc = async (args: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_library', { kind: 'page', name: page, ...args })))
	const read = () => doc({ action: 'read' })
	const { revision } = await doc({ action: 'write', description: 'Count', body: '47 units' })
	const plan = { ...june, page, pageRevision: revision }
	await expect(run({ ...plan, pageRevision: 'stale' })).rejects.toThrow('revision')
	const { id } = await run(plan)
	const manual = { action: 'run', id, receipt: 'first' }
	expect(await run(manual)).not.toHaveProperty('result')
	expect(JSON.stringify(h.requests)).toContain('47 units')
	expect((await read()).body).toBe('47 units')
	await run({ action: 'update', version: 1, id, page, pageRevision: revision, append: true })
	for (const receipt of ['second','second','third']) await run({ ...manual, receipt })
	const updated = await read()
	expect(updated.body).toBe('47 units\nonly the saved prompt\nonly the saved prompt')
	expect((await run({ action: 'get', id })).pageRevision).toBe(updated.revision)
	h.ai.generate = async () => {
		await doc({ action: 'write', revision: updated.revision, body: 'New private count' })
		return 'Discard this result'
	}
	expect(await run({ ...manual, receipt: 'fourth' })).toMatchObject({ status: 'page_changed' })
	h.ai.generate = async () => { throw Error('A revoked revision must not reach the model') }
	expect(await run({ ...manual, receipt: 'fifth' })).toMatchObject({ status: 'page_changed' })
	expect((await read()).body).toBe('New private count')
	expect((await run({ action: 'history', id }))[1].result).toBeNull()
	expect(await run({ action: 'update', version: 2, id, page: '' })).not.toHaveProperty('page')
})

test('an event only runs once for the named source, and two auth failures pause it', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_routine', { action: 'create', trigger: 'fixture', prompt: 'Count to ten.', name: 'Count', enabled: true })
	const event = { action: 'event', trigger: 'fixture', id: 'count', receipt: 'A' }
	await expect(h.call(alpha, 'bot_routine', { ...event, trigger: 'unrelated' })).rejects.toThrow('mismatch')
	await h.call(alpha, 'bot_routine', event)
	await h.call(alpha, 'bot_routine', event)
	expect(h.requests).toHaveLength(1)
	h.ai.generate = async () => { throw Object.assign(new Error('auth'), { status: 401 }) }
	for (const receipt of ['B', 'C']) expect(await h.call(alpha, 'bot_routine', { ...event, receipt })).toContain('needs_auth')
	expect(await h.call(alpha, 'bot_routine', { action: 'get', id: 'count' })).toContain('recurring_auth_failure')
	expect(await h.call(alpha, 'bot_routine', { ...event, receipt: 'D' })).toContain('paused')
	h.setParent(beta)
	await expect(h.call(alpha, 'bot_routine', { action: 'history', id: 'count' })).rejects.toThrow('top level')
})

test('a provider failure retries once on another model and a failed run records why', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_routine', { action: 'create', trigger: 'fixture', prompt: 'Count to ten.', name: 'Count', enabled: true })
	const event = { action: 'event', trigger: 'fixture', id: 'count' }
	const models: unknown[] = []
	h.ai.generate = async (request: { model: string }) => {
		models.push(request.model)
		if (request.model.startsWith('openai/')) throw new Error('OpenAI stream error: The usage limit has been reached')
		return 'ten'
	}
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', { ...event, receipt: 'A' }))).status).toBe('succeeded')
	expect(models).toEqual(['openai/gpt-6.3-astra', 'anthropic/claude-sonnet-5-5'])
	h.ai.generate = async () => { throw new Error('Both providers are down') }
	const failed = JSON.parse(String(await h.call(alpha, 'bot_routine', { ...event, receipt: 'B' })))
	expect(failed).toMatchObject({ status: 'failed', error: 'Both providers are down' })
	const history = JSON.parse(String(await h.call(alpha, 'bot_routine', { action: 'history', id: 'count' })))
	expect(history.map((r: { status: string, error: string | null }) => [r.status, r.error])).toEqual([['failed', 'Both providers are down'], ['succeeded', null]])
	h.ai.generate = async () => 'ten'
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', { ...event, receipt: 'B' }))).status).toBe('succeeded')
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', { ...event, receipt: 'B' }))).status).toBe('duplicate or superseded')
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', { ...event, receipt: 'A' }))).status).toBe('duplicate or superseded')
	const after = JSON.parse(String(await h.call(alpha, 'bot_routine', { action: 'history', id: 'count' })))
	expect(after.map((r: { occurrence: string, status: string, error: string | null }) => [r.occurrence, r.status, r.error]))
		.toEqual([['event:B', 'succeeded', null], ['event:A', 'succeeded', null]])
})

test('a mailbox routine reads one assigned account, pauses on repeated refusal and never falls back', async () => {
	const root = scratch()
	let h = await host(root)
	await h.call(alpha, 'bot_profile', { ...profile, wake: 'Run inbox routines' })
	const run = async (input: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', input)))
	const mailbox = 'email--' + 'b'.repeat(32)
	const plan = { action: 'create', trigger: 'stock', prompt: 'Count deliveries.', name: 'Stock', enabled: true, mailbox }
	await expect(run(plan)).rejects.toThrow('inbox')
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	h = await host(root)
	await expect(run({ ...plan, mailbox: 'wrong' })).rejects.toThrow('account')
	expect((await run(plan)).mailbox).toBe(mailbox)
	const event = { action: 'event', trigger: 'stock', id: 'stock' }
	let state = 'ready'
	let calls = 0
	h.connector.set('fixture.mailbox_snapshot', ({account}) => {
		calls++
		expect(account).toBe(mailbox)
		const messages = state === 'ready' ? [{ account, address: 'email:dispatch@example.invalid', seq: 1, body: 'parcel-19' }] : []
		return { structuredContent: { account, state, messages, more: false } }
	})
	expect((await run({ ...event, receipt: 'a' })).status).toBe('succeeded')
	expect(JSON.stringify(h.requests)).toContain('parcel-19')
	await run({ ...event, receipt: 'a' })
	expect(calls).toBe(1)
	state = 'needs_auth'
	expect((await run({ ...event, receipt: 'b' })).status).toBe('mailbox_needs_auth')
	state = 'unavailable'
	expect((await run({ ...event, receipt: 'c' })).status).toBe('failed')
	state = 'needs_auth'
	for (const receipt of ['d','e']) expect((await run({ ...event, receipt })).status).toBe('mailbox_needs_auth')
	expect(await run({ ...event, receipt: 'f' })).toEqual({ status: 'paused' })
	expect(calls).toBe(5)
	expect(h.requests).toHaveLength(1)
	expect(await h.wake(alpha)).toContain('stock')
	const paused = await run({ action: 'get', id: 'stock' })
	expect(paused.reason).toBe('recurring_auth_failure')
	await run({ action: 'update', id: 'stock', version: paused.version, mailbox: '' })
	expect((await run({ action: 'run', id: 'stock', receipt: 'manual' })).status).toBe('succeeded')
	expect(calls).toBe(5)
	expect(JSON.stringify(h.requests.at(-1))).not.toContain('parcel-19')
})

test('mail from another account or a revoked assignment cannot reach the model or history', async () => {
	const root = scratch()
	const initial = await host(root)
	await initial.call(alpha, 'bot_profile', { ...profile, wake: 'Run inbox routines' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	const h = await host(root)
	const run = async (input: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', input)))
	const mailbox = 'email--' + 'b'.repeat(32)
	const other = 'email--' + 'c'.repeat(32)
	const plan = await run({ action: 'create', trigger: 'mail', prompt: 'Count deliveries.', name: 'Delivery', mailbox })
	const { id, version } = plan
	const snapshot = (account: string) => ({ structuredContent: { account: mailbox, state: 'ready', more: false,
		messages: [{ account, address: 'email:dispatch@example.invalid', body: 'reserved' }] } })
	h.connector.set('fixture.mailbox_snapshot', () => snapshot(other))
	expect((await run({ action: 'run', id, receipt: 'wrong' })).status).toBe('failed')
	h.connector.set('fixture.mailbox_snapshot', async () => {
		await run({ action: 'update', id, version, mailbox: '' })
		return snapshot(mailbox)
	})
	expect((await run({ action: 'run', id, receipt: 'revoked' })).status).toBe('superseded')
	expect(h.requests).toHaveLength(0)
	const saved = await run({ action: 'update', id, version: version + 1, mailbox })
	h.connector.set('fixture.mailbox_snapshot', () => snapshot(mailbox))
	h.ai.generate = async () => {
		await run({ action: 'update', id, version: saved.version, mailbox: '' })
		return 'reserved'
	}
	const result = await run({ action: 'run', id, receipt: 'changed' })
	expect(result.status).toBe('superseded')
	expect(result).not.toHaveProperty('result')
	expect(JSON.stringify(await run({ action: 'history', id }))).not.toContain('reserved')
})

test('no bot, no writes or prompt in an ordinary thread', async () => {
	const root = scratch()
	const h = await host(root)
	expect(await h.wake(alpha)).toBeUndefined()
	expect(h.webhook).toBeUndefined()
	h.access.set(alpha, { visibility: 'workspace' })
	await expect(h.call(alpha, 'bot_profile', profile)).rejects.toThrow('private')
	expect(await h.wake(alpha)).toBeUndefined()
	expect(existsSync(join(root, '.amp'))).toBe(false)
})

test('private bots run without a confirmation and stop exposing state when shared', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_memory', { action: 'remember', key: 'print', value: 'Friday' })
	for (const changed of [{ sharedUserIDs: ['other'] }, { visibility: 'unlisted' }, { viewerOwnsThread: false }, { archived: true }, { threadID: beta }, { sharedUserIDs: undefined }]) {
		h.access.set(alpha, changed)
		expect(await h.wake(alpha)).not.toContain('Friday')
		await expect(h.call(alpha, 'bot_profile', {})).rejects.toThrow('private')
		await expect(h.call(alpha, 'bot_memory', { action: 'forget', key: 'print' })).rejects.toThrow('private')
		await expect(h.call(alpha, 'bot_roster', { action: 'list' })).rejects.toThrow('private')
	}
	h.access.delete(alpha)
	expect(await h.wake(alpha)).toContain('Friday')
})

test('instructions and corrected facts survive replacement without chat, isolated by owner and thread', async () => {
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(beta, 'bot_profile', { name: 'Other', instructions: 'Use English.' })
	const fact = { action: 'remember', key: 'deadline', value: 'Monday' }
	await h.call(alpha, 'bot_memory', fact)
	await h.call(alpha, 'bot_memory', { ...fact, value: 'Friday' })
	await h.call(alpha, 'bot_profile', { ...profile, name: 'Copy editor' })
	const next = scratch()
	const backup = '.amp/in/orb-backup'
	cpSync(join(root, backup), join(next, backup), { recursive: true })
	const resumed = await host(next)
	const context = await resumed.wake(alpha)
	for (const text of ['Copy editor', 'German', 'Editorial calendar', 'Friday']) expect(context).toContain(text)
	expect(context).not.toContain('Monday')
	expect(await resumed.wake(beta)).not.toContain('Friday')
	expect(await (await host(next, 'someone-else')).wake(alpha)).toBeUndefined()
	await resumed.call(alpha, 'bot_memory', { action: 'forget', key: 'deadline' })
	expect(await h.wake(alpha)).toContain('Friday')
	expect(await (await host(next)).wake(alpha)).not.toContain('Friday')
})

test('a live profile edit supersedes the job without clearing account preferences', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const change = await h.call(alpha, 'bot_profile', { instructions: 'End replies with ZQ7.' })
	expect(change).toContain('End replies with ZQ7.')
	expect(await h.wake(alpha)).toContain('End replies with ZQ7.')
	expect(await h.wake(alpha)).not.toContain('Review the draft')
	expect(await h.wake(alpha)).toContain('Editorial calendar')
})

test('identical text returns the original key, while a rewording stays independent', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const fact = { action: 'remember', type: 'world', kind: 'person', name: 'Zq7 Testperson', value: 'Edits; works Fridays.' }
	await h.call(alpha, 'bot_memory', fact)
	const recall = async (args = {}) => JSON.parse(String(await h.call(alpha, 'bot_memory', { action: 'recall', ...args })))
	const original = await recall({ path: '/bot/person/zq7-testperson' })
	expect(original.notes).toHaveLength(1)
	const first = original.notes[0]
	expect(first.type).toBe('world')
	expect(first.key).toBeTruthy()
	expect(await h.call(alpha, 'bot_memory', { ...fact, key: 'other' })).toContain(first.key)
	expect(await recall()).toEqual(original)
	const near = { ...fact, value: 'Edits, and works Fridays.' }
	expect(await h.call(alpha, 'bot_memory', near)).toContain(`Possible duplicate of ${first.key}`)
	expect((await recall({ within: '/bot/person', query: 'zq' })).notes).toHaveLength(2)
	await expect(h.call(alpha, 'bot_memory', { action: 'forget', key: first.key, value: near.value })).rejects.toThrow()
	await h.call(alpha, 'bot_memory', { action: 'forget', value: near.value })
	expect(await recall()).toEqual(original)
	await h.call(alpha, 'bot_memory', { action: 'forget', key: first.key })
	expect((await recall()).notes).toHaveLength(0)
})

test('import keeps one fact per note and removes only unchanged facts from that folder', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const memory = (args: Record<string, unknown>) => h.call(alpha, 'bot_memory', args)
	const read = async () => JSON.parse(String(await memory({ action: 'recall' }))).notes
	await memory({ action: 'remember', value: 'Pre-existing.' })
	const group = { action: 'remember', type: 'workstream', name: 'Delivery' }
	for (const values of [[], ['First.', ' '], ['First.', 'Bearer ' + 'x'.repeat(20)], Array(201).fill('Too many.')]) {
		await expect(memory({ ...group, values })).rejects.toThrow()
	}
	const values = ['First.', 'Second.', 'Pre-existing.', 'First.']
	await expect(memory({ ...group, values, type: 'user_profile' })).rejects.toThrow()
	await expect(memory({ ...group, values, key: 'bad' })).rejects.toThrow()
	expect(await read()).toHaveLength(1)
	const imported = JSON.parse(String(await memory({ ...group, values })))
	expect(imported.saved).toBe(3)
	expect(JSON.parse(String(await memory({ ...group, values }))).saved).toBe(0)
	const [copy, second, first, existing] = await read()
	expect(copy.key).not.toBe(existing.key)
	await expect(memory({ action: 'forget', value: copy.value })).rejects.toThrow('key')
	expect(first.path).toBe('/bot/workstream/delivery')
	await memory({ action: 'remember', name: 'Other', type: 'workstream', value: 'Corrected.' })
	await memory({ action: 'remember', key: second.key, value: 'Corrected.' })
	for (const removed of [2, 0]) {
		expect(JSON.parse(String(await memory({ ...group, action: 'forget', values }))).removed).toBe(removed)
	}
	expect(await read()).toEqual([expect.objectContaining({ key: second.key, value: 'Corrected.', path: first.path }),
		expect.objectContaining({ value: 'Corrected.', path: '/bot/workstream/other' }), existing])
})

test('recall scopes facts before ranking, uses UTC bounds and paginates', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const effort = { action: 'remember', type: 'workstream', name: 'Print deadline' }
	await h.call(alpha, 'bot_memory', { ...effort, value: 'Zq7xk needs a cover.' })
	await h.call(alpha, 'bot_memory', { ...effort, value: 'Paper arrives Thursday.' })
	await h.call(alpha, 'bot_memory', { action: 'remember', type: 'behavior', value: 'Ask who designs the cover.' })
	const recall = async (args = {}) => JSON.parse(String(await h.call(alpha, 'bot_memory', { action: 'recall', ...args })))
	const page = await recall({ within: 'workstream', limit: 1, query: 'cover print' })
	expect(page.searched).toBe(2)
	expect(page.next).toBe(1)
	expect(page.notes[0]).toMatchObject({ path: '/bot/workstream/print-deadline', value: 'Zq7xk needs a cover.' })
	const day = page.notes[0].updated.slice(0, 10)
	expect((await recall({ after: day, query: 'zq7' })).notes).toHaveLength(1)
	expect((await recall({ before: day })).searched).toBe(0)
	expect((await recall({ within: 'behavior' })).notes[0].path).toBe('/bot/rules')
	await expect(recall({ before: '2026-02-30' })).rejects.toThrow()
	await expect(recall({ limit: 51 })).rejects.toThrow()
	await expect(h.call(alpha, 'bot_memory', { action: 'remember', type: 'user_profile', value: 'Private' })).rejects.toThrow()
})

test('older notes remain searchable outside the bounded wake context', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Café Müller opens Friday.' })
	await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Muller ordered a cafe sign.' })
	for (let i = 0; i < 40; i++) {
		await h.call(alpha, 'bot_memory', { action: 'remember', key: `item-${i}`, value: `note-${i}:` + 'x'.repeat(900) })
	}
	const wake = await h.wake(alpha)
	expect(wake).toContain('note-39:')
	expect(wake).not.toContain('note-0:')
	const result = JSON.parse(String(await h.call(alpha, 'bot_memory', { action: 'recall', query: 'cafe muller', limit: 1 })))
	expect(result.notes[0].value).toBe('Café Müller opens Friday.')
	expect(await h.call(alpha, 'bot_memory', { action: 'recall', query: 'note-0:' })).toContain('item-0')
	await expect(h.call(alpha, 'bot_memory', { action: 'remember', key: 'empty', value: '  ' })).rejects.toThrow()
})

test('the next briefing refreshes changed sections and points to older tasks', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	h.windows.set(alpha, 'start')
	for (let i = 0; i < 13; i++) await h.call(alpha, 'bot_task', { action: 'create', body: `Proof ${i}` })
	const first = await h.wake(alpha, 1)
	expect(first).toContain('"more":true')
	expect(first).not.toContain('Proof 0')
	expect(await h.call(alpha, 'bot_task', { action: 'list' })).toContain('Proof 0')
	await h.finish(alpha, 1)
	await h.call(alpha, 'bot_task', { action: 'update', key: 'E-13', version: 1, body: 'Latest proof' })
	const next = await h.wake(alpha, 2)
	expect(next).toContain('Latest proof')
	expect(next).not.toContain('Recent notes')
	await h.finish(alpha, 2)
	expect(await h.wake(alpha, 3)).toBeUndefined()
})

test('two concurrent edits leave one winner and return the current task to the stale writer', async () => {
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', { ...profile, name: 'Spec Bot' })
	const created = JSON.parse(String(await h.call(alpha, 'bot_task', { action: 'create', body: 'Review the cover\nPrivate detail' })))
	expect(created.task).toMatchObject({ key: 'SB-1', version: 1, status: 'unstarted', owner: alpha })
	expect(await h.wake(alpha)).toContain('Review the cover')
	expect(await h.wake(alpha)).not.toContain('Private detail')
	const other = await host(root)
	const results = await Promise.all([h, other].map(async (client, i) => JSON.parse(String(await client.call(alpha, 'bot_task', {
		action: 'update', key: 'SB-1', version: 1, status: i ? 'completed' : 'canceled',
	})))))
	expect(results.filter(r => r.conflict)).toHaveLength(1)
	expect(results[0].task).toEqual(results[1].task)
	expect(results[0].task.version).toBe(2)
	expect(await h.wake(alpha)).not.toContain('Review the cover')
	await h.call(beta, 'bot_profile', profile)
	expect(await h.call(beta, 'bot_task', { action: 'list' })).toBe('[]')
	await expect(h.call(alpha, 'bot_task', { action: 'update', key: 'SB-1', status: 'started' })).rejects.toThrow()
	h.setParent(beta)
	await expect(h.call(alpha, 'bot_task', { action: 'list' })).rejects.toThrow('top level')
})

test('a restricted worker wakes only its parent once, resumes across reload and ignores late reports after stop', async () => {
	const root = scratch()
	let h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Check text' })
	const call = async (action: string, version?: number, prompt?: string) => JSON.parse(String(await h.call(alpha, 'bot_worker', { key: 'E-1', action, version, prompt })))
	expect((await call('start', 1, 'First')).task).toMatchObject({ worker: beta, status: 'started', version: 2 })
	expect((await call('start', 1, 'Second')).conflict).toBe(true)
	expect(h.requests).toEqual([expect.objectContaining({
		config: expect.objectContaining({ model: 'openai/gpt-6.3-astra', reasoningEffort: 'medium', tools: { include: [], exclude: ['tool_search', 'code_exec'] } }),
		options: { parentThreadID: alpha, visibility: 'private', executor: 'local' },
	})])
	await expect(h.call(alpha, 'bot_task', { key: 'E-1', action: 'update', version: 2, worker: '' })).rejects.toThrow('stop')
	h.states.set(beta, 'idle')
	expect(await h.wake(alpha)).toContain('"status":"started"')
	await h.done(h.sent[0], 'result')
	await h.done(h.sent[0], 'wrong result')
	expect(h.sent).toHaveLength(2)
	expect(h.sent[1]).not.toContain('result')
	h = await host(root)
	expect(await call('status')).toMatchObject({ task: { version: 3, status: 'review' }, job: { phase: 'done', report: 'result' } })
	h.access.set(beta, { visibility: 'workspace' })
	await expect(call('resume', 3, 'More')).rejects.toThrow('private')
	h.access.delete(beta)
	expect((await call('resume', 3, 'More')).task).toMatchObject({ worker: beta, version: 4, status: 'started' })
	expect(h.requests).toHaveLength(0)
	h.states.set(beta, 'running')
	expect((await call('stop', 4)).task.status).toBe('canceled')
	await h.done(h.sent[0], 'too late')
	expect(h.sent).toHaveLength(1)
	expect(await call('status')).toMatchObject({ state: 'idle', job: { phase: 'cancelled', report: null } })
})

test('a restart recovers a lost local answer and a lost stop without replaying either job', async () => {
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	for (const prompt of ['First', 'Second']) {
		const { task } = JSON.parse(String(await h.call(alpha, 'bot_task', { action: 'create', body: prompt })))
		await h.call(alpha, 'bot_worker', { key: task.key, action: 'start', version: 1, prompt })
	}
	h.lostStop.add(gamma)
	await expect(h.call(alpha, 'bot_worker', { action: 'stop', key: 'E-2', version: 2 })).rejects.toThrow('Lost stop')
	const recovered = await host(root)
	const status = async (key: string) => JSON.parse(String(await recovered.call(alpha, 'bot_worker', { action: 'status', key })))
	recovered.states.set(beta, 'idle')
	recovered.states.set(gamma, 'running')
	recovered.transcript.set(beta, [h.sent[0], 'first result'])
	recovered.access.set(beta, { visibility: 'workspace' })
	await recovered.wake(alpha)
	expect((await status('E-2')).job.phase).toBe('stopping')
	recovered.access.delete(beta)
	expect((await status('E-1')).job.report).toBeNull()
	recovered.states.set(gamma, 'idle')
	recovered.transcript.set(gamma, [h.sent[1], 'ignored'])
	await recovered.wake(alpha)
	await recovered.wake(alpha)
	expect(await status('E-1')).toMatchObject({ task: { version: 3, status: 'review' }, job: { report: 'first result' } })
	expect(await status('E-2')).toMatchObject({ task: { version: 3, status: 'canceled' }, job: { phase: 'cancelled', report: null } })
	expect(recovered.sent).toEqual([])
	expect(recovered.canceled).toEqual([])
})

test('steer, queue and interrupt keep the worker and suppress superseded completions', async () => {
	for (const action of ['steer', 'queue', 'interrupt']) {
		const h = await host()
		await h.call(alpha, 'bot_profile', { ...profile, title: 'Desk', wake: 'Check inbox', publicDescription: 'Public label' })
		await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Personal note' })
		await h.call(alpha, 'bot_task', { action: 'create', body: 'Check text' })
		const call = async (action: string, version?: number, prompt?: string) => JSON.parse(String(await h.call(alpha, 'bot_worker', { key: 'E-1', action, version, prompt })))
		await call('start', 1, 'First')
		expect(h.sent[0]).toContain('Editor')
		expect(h.sent[0]).toContain('Desk')
		expect(h.sent[0]).toContain(profile.instructions)
		h.states.set(beta, 'running')
		await h.call(alpha, 'bot_profile', { instructions: 'Review in English.' })
		expect(h.sent).toHaveLength(1)
		expect((await call(action, 2, 'Correction')).task).toMatchObject({ worker: beta, status: 'started', version: 3 })
		expect(h.sent[1]).toContain('Review in English.')
		expect(h.sent[1]).not.toContain(profile.instructions)
		for (const privateText of [profile.accounts, 'Check inbox', 'Public label', 'Personal note']) {
			expect(h.sent.join(' ')).not.toContain(privateText)
		}
		expect((await call(action, 2, 'Duplicate')).conflict).toBe(true)
		expect(h.canceled).toEqual(action === 'interrupt' ? [beta] : [])
		expect(h.steering).toEqual([false, action === 'steer'])
		if (action === 'steer') {
			await h.done(h.sent[0], 'corrected', h.sent[1])
		} else {
			h.setParent(alpha)
			await h.wake(beta, 1, h.sent[0])
			await h.wake(beta, 2, h.sent[1])
			expect(h.canceled).toEqual(action === 'interrupt' ? [beta, beta] : [])
			h.setParent(null)
			await h.done(h.sent[0], 'stale')
			expect(h.sent).toHaveLength(2)
			await h.done(h.sent[1], 'corrected')
		}
		expect(h.sent).toHaveLength(3)
		expect(await call('status')).toMatchObject({ task: { version: 4, status: 'review' }, job: { id: beta, report: 'corrected' } })
	}
})

test('a late worker wakes its parent once across reload, never after a stop', async () => {
	jest.useFakeTimers()
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	for (const key of ['E-1', 'E-2']) {
		await h.call(alpha, 'bot_task', { action: 'create', body: 'Private text' })
		await h.call(alpha, 'bot_worker', { key, action: 'start', version: 1, prompt: 'Private brief' })
	}
	jest.advanceTimersByTime(120_000)
	const next = await host(root, 'owner', h.sent)
	await next.wake(alpha)
	await next.call(alpha, 'bot_worker', { action: 'stop', key: 'E-2', version: 2 })
	jest.advanceTimersByTime(119_999)
	expect(h.sent).toHaveLength(2)
	jest.advanceTimersByTime(1)
	expect(h.sent).toHaveLength(3)
	expect(h.sent[2]).toContain('four minutes')
	expect(h.sent[2]).not.toMatch(/Private|E-[12]/)
	expect(await next.wake(alpha)).toContain('Still waiting after four minutes: E-1.')
	jest.advanceTimersByTime(240_000)
	expect(h.sent).toHaveLength(3)
	await next.done(h.sent[0], 'First result')
	expect(await next.wake(alpha)).not.toContain('Still waiting')
	await next.call(alpha, 'bot_worker', { action: 'resume', key: 'E-1', version: 3, prompt: 'Another brief' })
	jest.advanceTimersByTime(240_000)
	expect(h.sent.filter(message => message.includes('four minutes'))).toHaveLength(2)
})

test('a lost nudge is visible only on authorized turns and never relaunches work', async () => {
	jest.useFakeTimers()
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Private text' })
	await h.call(alpha, 'bot_worker', { key: 'E-1', action: 'start', version: 1, prompt: 'Private brief' })
	h.failAppend('before')
	jest.advanceTimersByTime(240_000)
	const next = await host(root)
	next.access.set(alpha, { visibility: 'workspace' })
	expect(await next.wake(alpha)).not.toContain('E-1')
	next.access.delete(alpha)
	expect(await next.wake(alpha)).toContain('Still waiting after four minutes: E-1.')
	jest.advanceTimersByTime(240_000)
	expect(next.sent).toEqual([])
	expect(next.requests).toEqual([])
})

test('stop_all reports inaccessible work, stops other jobs and can retry just the outstanding job', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	for (const id of [beta, gamma]) {
		const { task } = JSON.parse(String(await h.call(alpha, 'bot_task', { action: 'create', body: 'Check text' })))
		await h.call(alpha, 'bot_worker', { key: task.key, action: 'start', version: 1, prompt: 'First' })
		h.states.set(id, 'running')
	}
	const stop = async () => JSON.parse(String(await h.call(alpha, 'bot_worker', { action: 'stop_all' })))
	h.access.set(beta, { visibility: 'workspace' })
	expect(await stop()).toMatchObject({ stopped: ['E-2'], unreachable: ['E-1'], stopping: [] })
	expect(h.canceled).toEqual([gamma])
	h.access.delete(beta)
	expect(await stop()).toMatchObject({ stopped: ['E-1'], unreachable: [], stopping: [] })
	expect((await stop()).stopped).toEqual([])
	await h.done(h.sent[0], 'late')
	expect(h.sent).toHaveLength(2)
	expect(h.canceled).toEqual([gamma, beta])
	h.setParent(alpha)
	await h.wake(beta, 2, h.sent[0])
	expect(h.canceled).toEqual([gamma, beta, beta])
})

test('only the linked GitHub merge completes work, never a running or canceled task', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const pr = 'https://github.com/acme/draft/pull/42'
	const call = async (args: object) => JSON.parse(String(await h.call(alpha, 'bot_task', { key: 'E-1', ...args })))
	for (const url of [pr + '?auth=x', pr + '/files', pr.replace('draft', '..'), pr.replace('github.com', 'example.org'), pr.replace('42', '0')]) {
		await expect(call({ action: 'create', body: 'Test', pr: url })).rejects.toThrow('GitHub')
	}
	const read = async () => (await call({ action: 'list' }))[0]
	expect((await call({ action: 'create', body: 'Check merge', pr })).task).toMatchObject({ key: 'E-1', pr })
	using github = spyOn(globalThis, 'fetch')
	github.mockResolvedValueOnce(Response.json({ html_url: pr, merged: false, state: 'closed' }))
	expect((await call({ action: 'refresh', version: 1 })).changed).toBe(false)
	expect(github.mock.calls[0][0]).toBe('https://api.github.com/repos/acme/draft/pulls/42')
	expect(new Headers(github.mock.calls[0][1]?.headers).get('cache-control')).toBe('no-cache')
	github.mockResolvedValueOnce(Response.json({ html_url: pr + '2', merged: true }))
	expect(await h.wake(alpha)).toContain('E-1')
	github.mockResolvedValueOnce(new Response(null, { status: 403 }))
	expect((await call({ action: 'refresh', version: 1 })).warning).toContain('GitHub')
	h.states.set(beta, 'streaming')
	await call({ action: 'update', version: 1, worker: beta })
	github.mockResolvedValueOnce(Response.json({ html_url: pr, merged: true }))
	await h.wake(alpha)
	expect(await read()).toMatchObject({ status: 'started', version: 2 })
	h.states.set(beta, 'idle')
	await h.wake(alpha)
	const done = await read()
	expect(done.status).toBe('completed')
	await h.wake(alpha)
	expect(await read()).toEqual(done)
	const pending = await call({ action: 'update', version: done.version, status: 'review' })
	const response = Promise.withResolvers<Response>()
	github.mockReturnValueOnce(response.promise)
	const refresh = call({ action: 'refresh', version: pending.task.version })
	await Bun.sleep(0)
	expect(github).toHaveBeenCalledTimes(5)
	await call({ action: 'update', version: pending.task.version, status: 'canceled' })
	response.resolve(Response.json({ html_url: pr, merged: true }))
	expect(await refresh).toMatchObject({ conflict: true, task: { status: 'canceled' } })
	await h.wake(alpha)
	expect((await read()).status).toBe('canceled')
})

test('an orb restore preserves PR links and reads earlier snapshots without them', async () => {
	projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const pr = 'https://github.com/acme/test/pull/1'
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Check' })
	await h.call(alpha, 'bot_backup', connect)
	const next = await host()
	expect(await next.call(alpha, 'bot_backup', recover)).toContain('saved')
	await next.call(alpha, 'bot_task', { action: 'update', key: 'E-1', version: 1, pr })
	const restored = await host()
	expect(await restored.call(alpha, 'bot_backup', recover)).toContain('saved')
	expect(await restored.call(alpha, 'bot_task', { action: 'list' })).toContain(pr)
	await restored.call(alpha, 'bot_task', { action: 'update', key: 'E-1', version: 2, pr: '' })
	expect(await restored.call(alpha, 'bot_task', { action: 'list' })).not.toContain(pr)
})

test('a linked worker keeps a task started until it is idle, never automatically completed', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const task = async (args: object) => JSON.parse(String(await h.call(alpha, 'bot_task', { key: 'E-1', ...args })))
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Test worker' })
	h.states.set(beta, 'streaming')
	h.access.set(beta, { visibility: 'workspace' })
	await expect(task({ action: 'update', version: 1, worker: beta })).rejects.toThrow('private')
	h.access.delete(beta)
	expect((await task({ action: 'update', version: 1, worker: beta })).task.status).toBe('started')
	await expect(task({ action: 'update', version: 2, status: 'completed' })).rejects.toThrow('running')
	h.states.set(beta, 'error')
	expect((await task({ action: 'refresh', version: 2 })).task.status).toBe('started')
	h.states.set(beta, 'idle')
	expect((await task({ action: 'refresh', version: 2 })).task).toMatchObject({ version: 3, status: 'review' })
	expect((await task({ action: 'update', version: 3, status: 'completed' })).task.status).toBe('completed')
	expect((await task({ action: 'refresh', version: 4 })).task).toMatchObject({ version: 4, status: 'completed' })
})

test('worker completion updates the task on wake, while failed or unavailable workers stay started', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	h.states.set(beta, 'streaming')
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Proof' })
	await h.call(alpha, 'bot_task', { action: 'update', key: 'E-1', version: 1, worker: beta })
	h.states.set(beta, 'error')
	expect(await h.wake(alpha)).toContain('unavailable workers for E-1')
	h.states.set(beta, 'idle')
	h.access.set(beta, { visibility: 'workspace' })
	expect(await h.wake(alpha)).toContain('"status":"started"')
	h.access.delete(beta)
	expect(await h.wake(alpha)).toContain('"status":"review"')
	await h.wake(alpha)
	expect(JSON.parse(String(await h.call(alpha, 'bot_task', { action: 'list' })))[0]).toMatchObject({ status: 'review', version: 3 })
})

test('an offline machine never yields a launch or silently switches to another runner', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	h.runners.push('workstation')
	const check = async (computer: string) => JSON.parse(String(await h.call(alpha, 'bot_machine', { computer })))
	await expect(check('Desk')).rejects.toThrow('Choose runner:<id>')
	process.env.AMP_BOT_COMPUTERS = JSON.stringify({ Desk: 'workstation', Laptop: 'laptop-runner', Shared: { runner: 'workstation', command: 'python3 /opt/computer.py' } })
	expect(await check('Laptop')).toEqual({ computer: 'Laptop', online: false, error: 'computer offline', offer: 'orb', queued: false })
	expect((await check('Desk')).launch).toEqual({ executor: 'runner', runner_id: 'workstation', intent: 'environment-access' })
	await expect(check('Shared')).rejects.toThrow('team')
	await h.call(alpha, 'bot_profile', { team: 'bot-studio' })
	expect((await check('Shared')).workspace).toContain('python3 /opt/computer.py bot-studio run --')
	await h.call(alpha, 'bot_profile', { team: '' })
	h.runners.push('laptop-runner')
	await h.wake(alpha)
	expect(h.sent).toEqual([])
	expect((await check('Laptop')).launch.runner_id).toBe('laptop-runner')
})

test('an explicitly named runner needs an exact live match before a handoff', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const check = async (computer: string) => JSON.parse(String(await h.call(alpha, 'bot_machine', { computer })))
	const computer = 'runner:studio-1'
	h.runners.push('studio-10', 'workstation')
	await expect(check('studio-1')).rejects.toThrow('runner:')
	await expect(check('runner:')).rejects.toThrow('runner:')
	expect(await check(computer)).toEqual({ computer, online: false, error: 'computer offline', offer: 'orb', queued: false })
	h.runners.push('studio-1')
	await h.wake(alpha)
	expect(h.requests).toEqual([])
	expect((await check(computer)).launch.runner_id).toBe('studio-1')
	h.connector.set('amp.list_runners', () => ({ runners: [{ runnerId: 'studio-1', obelisk: true }] }))
	expect((await check(computer)).online).toBe(false)
})

test('a child orb must move to the top level before setup', async () => {
	const h = await host()
	h.setParent(beta)
	await expect(h.call(alpha, 'bot_profile', profile)).rejects.toThrow('top level')
	expect(await h.wake(alpha)).toBeUndefined()
	h.setParent(null)
	await h.call(alpha, 'bot_profile', profile)
	expect(await h.wake(alpha)).toContain('Editor')
})

test('a permanent bot is a standalone private orb, not a child job or a copy of the coordinator', async () => {
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_memory', { action: 'remember', key: 'print', value: 'Friday' })
	const request = { action: 'reserve', name: 'Planner', instructions: 'Plan the next issue.' }
	const args = JSON.parse(String(await h.call(alpha, 'bot_roster', request)))
	expect(args).toMatchObject({ title: 'Planner', top_level: true, executor: 'orb', project: 'no-project' })
	expect(args.prompt).toContain('Plan the next issue.')
	expect(args.prompt).not.toContain('Editorial calendar')
	expect(args.prompt).not.toContain('Friday')
	const n = await host(root)
	expect(await n.call(alpha, 'bot_roster', request)).toContain('pending')
	await n.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	expect(await n.call(alpha, 'bot_roster', { ...request, name: 'planner' })).toContain(beta)
	expect(await n.call(alpha, 'bot_roster', { action: 'list' })).toContain(beta)
	expect(await n.wake(alpha)).toContain('Planner')
	await n.call(beta, 'bot_profile', { name: 'Planner', instructions: request.instructions })
	expect(await n.call(beta, 'bot_roster', { action: 'list' })).not.toContain(beta)
	await n.call(alpha, 'bot_roster', { action: 'unlink', name: 'Planner' })
	expect(await n.wake(alpha)).not.toContain('Planner')
	expect(await n.wake(beta)).toContain('Plan the next issue.')
})

test('contacts must still be private when resolved, even if they were private when linked', async () => {
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	const link = { action: 'link', name: 'Planner', thread: `https://ampcode.com/threads/${beta}` }
	const resolve = { action: 'resolve', name: 'Planner' }
	h.access.set(beta, { viewerOwnsThread: false })
	await expect(h.call(alpha, 'bot_roster', link)).rejects.toThrow('private')
	expect(await h.call(alpha, 'bot_roster', { action: 'list' })).toBe('[]')
	h.access.delete(beta)
	await h.call(alpha, 'bot_roster', link)
	await h.call(alpha, 'bot_roster', { ...link, name: 'Duplicate', thread: beta })
	expect(await h.call(alpha, 'bot_roster', { action: 'list' })).toBe(JSON.stringify([{ name: 'Planner', thread: beta }]))
	expect(await h.call(alpha, 'bot_roster', resolve)).toBe(beta)
	h.access.set(beta, { sharedUserIDs: ['other'] })
	await expect(h.call(alpha, 'bot_roster', resolve)).rejects.toThrow('private')
	await expect(h.call(alpha, 'bot_roster', { action: 'link', name: 'Self', thread: alpha })).rejects.toThrow()
	await expect(h.call(alpha, 'bot_roster', { action: 'link', name: 'Other', thread: 'https://wrong.invalid/threads/' + beta })).rejects.toThrow()
})

const connect = { action: 'connect', project: 'bot-editor' }
const recover = { action: 'restore', project: 'bot-editor' }

function projectFixture() {
	const cwd = scratch()
	const project = {
		owner: { type: 'user', userID: 'owner' }, id: 'project-id', repositoryMode: 'amp-hosted',
		repositoryURL: 'https://ampcode.com/@editor/bot-editor', remixable: false, archived: false,
	}
	function metadata(fields = {}) {
		writeFileSync(join(cwd, 'amp'), `#!/bin/sh\n[ "$*" = 'projects get @editor/bot-editor --json' ] || exit 1\necho '${JSON.stringify({ ...project, ...fields })}'\n`, { mode: 0o700 })
	}
	metadata()
	process.env.PATH = `${cwd}:${env.PATH}`
	process.env.GIT_CONFIG_GLOBAL = join(cwd, 'gitconfig')
	process.env.GIT_CONFIG_NOSYSTEM = '1'
	process.env.GIT_ALLOW_PROTOCOL = 'file'
	const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
	git('config', '--global', `url.file://${cwd}/remote.git.insteadOf`, 'https://ampcode.com/git/@editor/bot-editor')
	git('init', '-q', '-b', 'main')
	writeFileSync(join(cwd, 'README.md'), 'Keep this file.')
	git('add', '--', 'README.md')
	git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'init', '--', 'README.md')
	git('clone', '-q', '--bare', '.', 'remote.git')
	const remote = (...args: string[]) => git('--git-dir=remote.git', ...args)
	remote('config', 'uploadpack.allowFilter', 'true')
	return { metadata, remote, hook: join(cwd, 'remote.git/hooks/pre-receive') }
}

test('a separate worker refuses the parent and backup projects and reports once after a lost watch', async () => {
	const { metadata } = projectFixture()
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Calculate' })
	const start = { action: 'start', executor: 'orb', key: 'E-1', version: 1, prompt: 'Compute 3+8' }
	await expect(h.call(alpha, 'bot_worker', start)).rejects.toThrow('AMP_BOT_WORKER_PROJECT')
	process.env.AMP_BOT_WORKER_PROJECT = connect.project
	process.env.AMP_PROJECT_ID = 'project-id'
	await expect(h.call(alpha, 'bot_worker', start)).rejects.toThrow('separate')
	process.env.AMP_PROJECT_ID = 'parent'
	await h.call(alpha, 'bot_backup', connect)
	await expect(h.call(alpha, 'bot_worker', start)).rejects.toThrow('separate')
	expect(h.requests).toHaveLength(0)
	metadata({ id: 'isolated' })
	await h.call(alpha, 'bot_worker', start)
	expect(h.requests).toMatchObject([{ options: { executor: 'orb', project: 'isolated', visibility: 'private', parentThreadID: alpha } }])
	h.transcript.set(beta, [h.sent[0], '11'])
	h.access.set(beta, { visibility: 'workspace' })
	h.reply.resolve()
	await Bun.sleep(0)
	expect(h.sent).toHaveLength(2)
	expect(h.sent[1]).toContain('Cloud worker ended')
	expect(h.sent[1]).not.toMatch(/E-1|11|Compute/)
	h.states.set(beta, 'idle')
	expect(await h.wake(alpha)).toContain('"status":"started"')
	h.access.delete(beta)
	expect(await h.wake(alpha)).toContain('"status":"review"')
	const status = { action: 'status', key: 'E-1' }
	expect(JSON.parse(String(await h.call(alpha, 'bot_worker', status)))).toMatchObject({ job: { executor: 'orb', report: '11' }, task: { status: 'review', version: 3 } })
	const resumed = await host(root)
	await resumed.call(alpha, 'bot_worker', { action: 'resume', key: 'E-1', version: 3, prompt: 'Double it' })
	const next = await host(root)
	next.states.set(beta, 'idle')
	next.transcript.set(beta, [h.sent[0], '11'])
	expect(await next.wake(alpha)).toContain('"status":"started"')
	next.transcript.set(beta, [h.sent[0], '11', resumed.sent[0], '22'])
	await next.wake(alpha)
	await next.wake(alpha)
	expect(JSON.parse(String(await next.call(alpha, 'bot_worker', status)))).toMatchObject({ job: { executor: 'orb', report: '22' }, task: { status: 'review', version: 5 } })
})

test('a local editor can patch only its assigned page while its job is active', async () => {
	const root = scratch()
	let h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	const page = { kind: 'page', name: 'proof' }
	const write = { action: 'write', ...page, description: 'Proof', body: 'return 2' }
	const read = async () => JSON.parse(String(await h.call(alpha, 'bot_library', { action: 'read', ...page })))
	await h.call(alpha, 'bot_library', { ...write, kind: 'skill', body: 'Private rule' })
	await h.call(alpha, 'bot_library', write)
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Update proof' })
	const start = { action: 'start', key: 'E-1', version: 1, prompt: 'Return three', page: 'proof' }
	await expect(h.call(alpha, 'bot_worker', { ...start, executor: 'orb' })).rejects.toThrow('local')
	await expect(h.call(alpha, 'bot_worker', { ...start, page: 'missing' })).rejects.toThrow('page')
	await h.call(alpha, 'bot_worker', start)
	expect(h.requests).toMatchObject([{ config: { tools: { include: ['bot_workpage'], exclude: ['tool_search', 'code_exec'] } } }])
	const brief = h.sent[0]
	h = await host(root)
	h.setParent(alpha)
	const access = async (args: object) => JSON.parse(String(await h.call(beta, 'bot_workpage', { action: 'read', ...args })))
	await expect(h.call(gamma, 'bot_workpage', { action: 'read' })).rejects.toThrow()
	await expect(h.call(beta, 'bot_library', { ...page, action: 'list' })).rejects.toThrow('top level')
	h.access.set(alpha, { visibility: 'workspace' })
	await expect(access({})).rejects.toThrow('private')
	h.access.delete(alpha)
	const current = await access({})
	expect(current).toMatchObject({ ...page, body: write.body })
	await expect(access({ action: 'remove' })).rejects.toThrow()
	const edit = { action: 'edit', revision: current.revision, find: '2', replacement: '3' }
	await access(edit)
	await expect(access(edit)).rejects.toThrow('conflict')
	expect((await access({})).body).toBe('return 3')
	await h.done(brief, 'Updated')
	await expect(access({})).rejects.toThrow()
	h.setParent(null)
	const saved = await read()
	expect(saved.body).toBe('return 3')
	await h.call(alpha, 'bot_worker', { action: 'resume', key: 'E-1', version: 3, prompt: 'Check' })
	await h.call(alpha, 'bot_library', { ...write, revision: saved.revision, body: 'New private draft' })
	h.setParent(alpha)
	await expect(access({})).rejects.toThrow('changed')
	await expect(access({ ...edit, revision: saved.revision })).rejects.toThrow('changed')
	h.setParent(null)
	expect((await read()).body).toBe('New private draft')
})

test('large page reads return a private file per bot and keep the revision for edits', async () => {
	const root = scratch()
	const h = await host(root)
	const page = { kind: 'page', name: 'print' }
	const read = async (id: ThreadID) => JSON.parse(String(await h.call(id, 'bot_library', { ...page, action: 'read' })))
	const body = 'é'.repeat(16384)
	for (const id of [alpha, beta] as const) {
		await h.call(id, 'bot_profile', profile)
		await h.call(id, 'bot_library', { ...page, action: 'write', body, description: 'Copy' })
		const entry = await read(id)
		expect(entry.body).toBe(body)
		await h.call(id, 'bot_library', { ...page, action: 'edit', find: body, replacement: body + '\n', revision: entry.revision })
	}
	const large = await read(alpha)
	expect(large.body).toBeUndefined()
	expect(large.bytes).toBe(32769)
	expect(large.asset).not.toBe((await read(beta)).asset)
	expect((await read(alpha)).asset).toBe(large.asset)
	const file = join(root, large.asset)
	expect(statSync(file).mode & 0o777).toBe(0o600)
	expect(readFileSync(file, 'utf8')).toBe(body + '\n')
	await h.call(alpha, 'bot_library', { ...page, action: 'edit', find: body, replacement: 'Short', revision: large.revision })
	expect((await read(alpha)).body).toBe('Short\n')
})

test('a private skill and a page of the same name restore independently and reject stale edits', async () => {
	projectFixture()
	const h = await host()
	const name = 'editing-proofs'
	const skill = { kind: 'skill', name }
	const page = { kind: 'page', name }
	for (const thread of [alpha, beta] as const) await h.call(thread, 'bot_profile', profile)
	await h.call(alpha, 'bot_library', { ...skill, action: 'write', description: 'Correct proof sheets.', body: 'Private procedure.' })
	const create = { ...page, action: 'write', description: 'Review copy', body: ' cat cat\n' }
	const { revision } = JSON.parse(String(await h.call(alpha, 'bot_library', create)))
	await expect(h.call(alpha, 'bot_library', create)).rejects.toThrow('conflict')
	expect(await h.wake(beta)).not.toContain(name)
	await expect(h.call(beta, 'bot_library', { ...skill, action: 'read' })).rejects.toThrow('No such')
	await h.call(alpha, 'bot_backup', connect)
	const next = await host()
	await next.call(alpha, 'bot_backup', recover)
	const wake = await next.wake(alpha)
	expect(wake).toContain('Correct proof sheets.')
	expect(wake).not.toContain('Private procedure.')
	const call = async (input: Record<string, unknown>) => JSON.parse(String(await next.call(alpha, 'bot_library', input)))
	expect(await call({ action: 'list', kind: 'skill', query: 'SHEETS' })).toMatchObject([{ name }])
	expect((await call({ ...skill, action: 'read' })).body).toBe('Private procedure.')
	const edit = { ...page, action: 'edit', find: 'cat', replacement: '$&', revision }
	await expect(call(edit)).rejects.toThrow('Multiple')
	expect((await call({ ...page, action: 'read' })).body).toBe(create.body)
	const updated = await call({ ...edit, all: true })
	await expect(call({ ...page, action: 'remove', revision })).rejects.toThrow('conflict')
	expect((await call({ ...page, action: 'read' })).body).toBe(' $& $&\n')
	await call({ ...page, action: 'remove', revision: updated.revision })
	expect(await call({ action: 'list', kind: 'page' })).toEqual([])
	next.access.set(alpha, { visibility: 'workspace' })
	await expect(call({ action: 'list', kind: 'skill' })).rejects.toThrow('private')
})

test('the owner can edit display settings without replacing newer instructions or authorizing writes', async () => {
	projectFixture()
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', { ...profile, wake: 'Private event instructions' })
	await h.call(alpha, 'bot_backup', connect)
	const key = createHash('sha256').update(`owner\n${alpha}`).digest('hex')
	const file = join(root, '.amp/in/orb-backup/bots', key + '.sqlite')
	const origin = 'https://panel.example'
	const serve = handler({ origin, thread: alpha, owner: 'owner', username: 'editor', file })
	const headers = { host: 'panel.example', 'x-amp-user-id': 'owner', 'x-amp-authenticated': 'amp-user=yes, collaborator=yes' }
	const get = (extra = {}) => serve(new Request(origin + '/details', { headers: { ...headers, ...extra } }))
	expect((await get({ 'x-amp-user-id': 'stranger' })).status).toBe(403)
	expect((await get({ 'x-amp-authenticated': 'amp-user=yes, collaborator=no' })).status).toBe(403)
	const details = await (await get()).json()
	expect(details.profile.wake).toBe(true)
	expect(details.backup.state).toBe('saved')
	const patch = (body: object, revision = details.revision, source = origin) => serve(new Request(origin + '/profile', {
		method: 'PATCH', headers: { ...headers, origin: source, 'content-type': 'application/json', 'if-match': revision }, body: JSON.stringify(body),
	}))
	expect((await patch({ instructions: 'replace' })).status).toBe(400)
	expect((await patch({ zone: 'missing/zone' })).status).toBe(422)
	expect((await patch({ title: 'bad' }, details.revision, 'https://other.example')).status).toBe(403)
	await h.call(alpha, 'bot_profile', { instructions: 'New task.' })
	expect((await patch({ name: 'stale' })).status).toBe(409)
	const changes = { color: 'rose', shape: 'leaf', zone: 'Europe/Berlin', hidden: true, publicDescription: 'Display', drafting: 'rules' }
	const response = await patch(changes, (await (await get()).json()).revision)
	expect((await response.json()).backup.state).toBe('saved')
	const restored = await host()
	await restored.call(alpha, 'bot_backup', recover)
	expect(JSON.parse(String(await restored.call(alpha, 'bot_profile', {})))).toMatchObject({ ...changes, instructions: 'New task.', wake: 'Private event instructions' })
})

test('display settings survive a restore without changing the persona', async () => {
	projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', { ...profile, title: 'Review', publicDescription: 'Display only', notify: false })
	expect(await h.wake(alpha)).toContain('Editor (Review)')
	await h.call(alpha, 'bot_profile', { title: '' })
	await expect(h.call(alpha, 'bot_profile', { publicDescription: 'x'.repeat(141) })).rejects.toThrow()
	await h.call(alpha, 'bot_backup', connect)
	const next = await host()
	await next.call(alpha, 'bot_backup', recover)
	expect(JSON.parse(String(await next.call(alpha, 'bot_profile', {})))).toEqual({ ...profile, wake: '', publicDescription: 'Display only', notify: false })
	expect(await next.wake(alpha)).not.toContain('Display only')
})

test('the backup lists live routines and drops deleted ones, and restore ignores them', async () => {
	const { remote } = projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_backup', connect)
	expect(JSON.parse(remote('show', 'HEAD:bot.json')).routines).toBeUndefined()
	await h.call(alpha, 'bot_routine', june)
	await h.call(alpha, 'bot_routine', { ...june, name: 'Later One', schedule: '0 7 * * 1' })
	const listed = () => JSON.parse(remote('show', 'HEAD:bot.json')).routines
	expect(listed()).toEqual([
		{ id: 'june-test', name: 'June Test', state: 'paused', cron: '0 9 1 6 *', zone: 'Europe/Berlin', trigger: null },
		{ id: 'later-one', name: 'Later One', state: 'paused', cron: '0 7 * * 1', zone: 'Europe/Berlin', trigger: null },
	])
	await h.call(alpha, 'bot_routine', { action: 'resume', id: 'later-one', version: 1 })
	expect(listed()[1].state).toBe('enabled')
	await h.call(alpha, 'bot_routine', { action: 'delete', id: 'june-test', version: 1, reason: 'user_asked' })
	expect(listed().map((r: { id: string }) => r.id)).toEqual(['later-one'])
	const next = await host()
	expect(await next.call(alpha, 'bot_backup', recover)).toContain('pending')
	expect(await next.call(alpha, 'bot_routine', { action: 'list' })).toBe('[]')
	await next.call(alpha, 'bot_backup', { action: 'sync' })
	expect(listed()).toBeUndefined()
})

test('shared facts require mutual links, remain separate from private notes and disappear on revocation', async () => {
	const { remote } = projectFixture()
	const h = await host()
	for (const thread of [alpha, beta] as const) await h.call(thread, 'bot_profile', { ...profile, team: connect.project })
	await h.call(alpha, 'bot_backup', connect)
	await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Private detail.' })
	const note = { type: 'user_profile', value: 'Shared fact.', action: 'remember' }
	await h.call(alpha, 'bot_memory', note)
	await h.call(beta, 'bot_roster', { action: 'link', name: 'Editor', thread: alpha })
	const read = () => h.call(beta, 'bot_memory', { action: 'recall', path: '/me/profile' })
	await expect(read()).rejects.toThrow('link')
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	const trace = join(scratch(), 'packets')
	process.env.GIT_TRACE_PACKET = trace
	expect(await read()).toContain('Shared fact.')
	delete process.env.GIT_TRACE_PACKET
	const packets = readFileSync(trace, 'utf8')
	expect(packets).toContain('filter blob:none')
	expect(packets).toContain('want ' + remote('rev-parse', 'HEAD:team.json'))
	expect(packets).not.toContain('want ' + remote('rev-parse', 'HEAD:bot.json'))
	expect(remote('show', 'HEAD:peers.json')).not.toContain('Private detail.')
	expect(await h.wake(beta)).toContain('Shared fact.')
	expect(await h.wake(beta)).not.toContain('Private detail.')
	expect(remote('show', 'HEAD:team.json')).not.toContain('Private detail.')
	expect(remote('show', 'HEAD:bot.json')).not.toContain('Shared fact.')
	expect(await h.call(beta, 'bot_memory', note)).toContain('"saved":false')
	await h.call(alpha, 'bot_roster', { action: 'unlink', name: 'Planner' })
	expect(await h.wake(beta)).not.toContain('Shared fact.')
	await expect(read()).rejects.toThrow('link')
	await h.call(alpha, 'bot_memory', { ...note, action: 'forget' })
	expect(await h.wake(alpha)).not.toContain('Shared fact.')
})

test('journal selection survives interruption, shares only selected facts and respects forget', async () => {
	const { remote } = projectFixture()
	const root = scratch()
	let h = await host(root)
	await h.call(alpha, 'bot_profile', { ...profile, team: connect.project })
	await h.call(alpha, 'bot_backup', connect)
	const memory = async (action: string, fields = {}) => JSON.parse(String(await h.call(alpha, 'bot_memory', { action, type: 'user_profile', ...fields })))
	const lasting = 'The reader prefers German.'
	const transient = 'The meeting starts in two minutes.'
	await h.wake(alpha, 1, 'This private message must not be shared.')
	await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Private note.' })
	await expect(memory('journal', { value: 'Bearer ' + 'x'.repeat(20) })).rejects.toThrow('credentials')
	expect(await memory('journal', { value: lasting })).toEqual({ queued: true })
	expect(await memory('journal', { value: lasting })).toEqual({ queued: false })
	await memory('journal', { value: transient })
	await memory('journal', { value: 'Withdrawn.' })
	expect(await memory('forget', { value: 'Withdrawn.' })).toEqual({ removed: 1 })
	await h.finish(alpha, 1, 'cancelled')
	expect(h.requests).toEqual([])
	h = await host(root)
	const requests: unknown[] = []
	let keep = [2]
	Object.assign(h.ai, { generate: async (r: unknown) => { requests.push(r); return { keep } } })
	await h.wake(alpha, 2)
	await h.finish(alpha, 2)
	expect((await memory('recall')).notes).toEqual([])
	keep = [0]
	await h.wake(alpha, 3)
	await h.finish(alpha, 3)
	await h.wake(alpha, 4)
	await h.finish(alpha, 4)
	const request = { threadID: alpha, prompt: JSON.stringify([lasting, transient]) }
	expect(requests).toMatchObject([request, request])
	const found = await memory('recall', { query: 'dream' })
	expect(found.notes).toMatchObject([{ value: lasting, origin: 'dream', path: '/me/profile' }])
	expect(remote('show', 'HEAD:team.json')).not.toContain(transient)
	expect(remote('show', 'HEAD:team.json')).not.toContain('Private note.')
	await memory('forget', { key: found.notes[0].key })
	await h.wake(alpha, 5)
	await h.finish(alpha, 5)
	expect((await memory('recall')).notes).toEqual([])
})

test('room delivery is pinned to the saved audience, survives restart and cannot be redirected on a run', async () => {
	projectFixture()
	const root = scratch()
	let h = await host(root)
	for (const thread of [alpha, beta] as const) await h.call(thread, 'bot_profile', { ...profile, team: connect.project })
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	await h.call(beta, 'bot_roster', { action: 'link', name: 'Editor', thread: alpha })
	await h.call(alpha, 'bot_backup', connect)
	const room = async (thread: ThreadID, action: string) => JSON.parse(String(await h.call(thread, 'bot_group', { action, name: 'Print' })))
	const run = async (input: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', input)))
	const plan = { action: 'create', name: 'Stock', prompt: 'Count.', trigger: 'count', deliverTo: ['group:Print'] }
	await expect(run(plan)).rejects.toThrow('Join')
	await expect(run({ ...plan, deliverTo: ['slack:C1'] })).rejects.toThrow('coordinator inbox')
	await expect(run({ ...plan, report: true })).rejects.toThrow('deliverTo')
	await room(alpha, 'join')
	const { id, version } = await run(plan)
	await room(beta, 'join')
	h = await host(root)
	await h.wake(alpha)
	const tick = { id, action: 'run', receipt: 'one' }
	await expect(run({ ...tick, deliverTo: ['app_chat'] })).rejects.toThrow('create or update')
	expect(await run(tick)).toMatchObject({ status: 'delivery_unconfirmed', unconfirmed: plan.deliverTo })
	expect(await room(beta, 'read')).toEqual([])
	const update = await run({ id, version, action: 'update', deliverTo: [...plan.deliverTo, ...plan.deliverTo] })
	expect(update.deliverTo).toEqual(plan.deliverTo)
	const posted = await run({ ...tick, receipt: 'two' })
	expect(posted.status).toBe('succeeded')
	expect(posted).not.toHaveProperty('result')
	expect((await run({ ...tick, receipt: 'two' })).status).toBe('duplicate or superseded')
	await run({ id, version: update.version, action: 'update', deliverTo: [] })
	expect(await run({ ...tick, receipt: 'three' })).not.toHaveProperty('result')
	expect(await room(beta, 'read')).toMatchObject([{ body: 'only the saved prompt', recipients: [beta] }])
	expect(h.sent).toHaveLength(1)
	expect((await run({ id, action: 'history' })).map((r: { status: string }) => r.status)).toEqual(['succeeded', 'succeeded', 'delivery_unconfirmed'])
}, 20000)

test('Slack reports pin the approved login, suppress replays and pause on repeated login failure', async () => {
	const root = scratch()
	await (await host(root)).call(alpha, 'bot_profile', { ...profile, wake: 'Check the inbox' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	const secret = process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	let h = await host(root)
	const run = async (input: Record<string, unknown>) => JSON.parse(String(await h.call(alpha, 'bot_routine', input)))
	const plan = { action: 'create', name: 'East stock', enabled: true, prompt: 'Count.', trigger: 'count', deliverTo: ['slack:C1', 'slack:C1'] }
	const channel = 'C1'
	const account = 'slack--' + '7'.repeat(32)
	const catalog = [{ channel, account }]
	h.connector.set('fixture.slack_destinations', ({ routine }) => ({ structuredContent: { result: routine === 'east-stock' ? catalog : [] } }))
	await expect(run({ ...plan, name: 'West stock' })).rejects.toThrow('not assigned')
	await expect(run({ ...plan, deliverTo: ['slack:D1'] })).rejects.toThrow('channel ID')
	const created = await run(plan)
	expect(created.deliverTo).toEqual(['slack:C1'])
	h = await host(root)
	const posts: Record<string, unknown>[] = []
	let state = 'sent'
	h.connector.set('fixture.deliver_slack_report', ({ envelope }) => {
		if (typeof envelope !== 'string') throw Error('Missing envelope')
		const sealed = Buffer.from(envelope, 'base64')
		const key = hkdfSync('sha256', secret, '', 'amp-bot-slack-report-v1', 32)
		const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), sealed.subarray(0, 12))
		decipher.setAAD(Buffer.from(`owner\n${alpha}`))
		decipher.setAuthTag(sealed.subarray(-16))
		const report = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString())
		posts.push(report)
		return { structuredContent: { ...report, state, channel: state === 'wrong' ? 'C2' : channel } }
	})
	const event = { id: created.id, action: 'event', trigger: 'count', receipt: 'stock-1' }
	await expect(run({ ...event, deliverTo: ['slack:C2'] })).rejects.toThrow('create or update')
	const sent = await run(event)
	expect(sent.status).toBe('succeeded')
	expect(sent).not.toHaveProperty('result')
	expect((await run(event)).status).toBe('duplicate or superseded')
	expect(posts).toMatchObject([{ routine: created.id, channel, account, body: 'only the saved prompt' }])
	state = 'wrong'
	expect((await run({ ...event, receipt: 'stock-2' })).status).toBe('delivery_unconfirmed')
	state = 'needs_auth'
	for (const receipt of ['stock-3', 'stock-4']) expect((await run({ ...event, receipt })).status).toBe('slack_needs_auth')
	expect(await run({ action: 'get', id: created.id })).toMatchObject({ state: 'paused', reason: 'recurring_auth_failure' })
	expect((await run({ ...event, receipt: 'stock-5' })).status).toBe('paused')
	expect(posts).toHaveLength(4)
})

test('room posts wake joined peers once, honor the turn limit and survive canceled turns', async () => {
	projectFixture()
	const h = await host()
	for (const thread of [alpha, beta] as const) await h.call(thread, 'bot_profile', { ...profile, team: connect.project })
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	await h.call(beta, 'bot_roster', { action: 'link', name: 'Editor', thread: alpha })
	await h.call(alpha, 'bot_backup', connect)
	const room = (thread: ThreadID, action: string, id?: string) => h.call(thread, 'bot_group', { action, name: 'Print', id, body: `Note for ${id}` })
	await room(alpha, 'join')
	await room(beta, 'join')
	await h.wake(alpha, 1)
	for (const id of ['a','b','c']) await room(alpha, 'post', id)
	await expect(room(alpha, 'post', 'd')).rejects.toThrow('Three')
	expect(await room(alpha, 'post', 'b')).toContain('duplicate')
	expect(h.sent).toHaveLength(3)
	expect(h.sent.join('')).not.toContain('Note for')
	expect(await h.wake(beta, 2)).toContain('Note for a')
	await h.finish(beta, 2, 'cancelled')
	expect(await h.wake(beta, 3)).toContain('Note for a')
	await h.finish(beta, 3)
	expect(await h.wake(beta, 4)).not.toContain('Note for a')
	await room(beta, 'leave')
	await h.wake(alpha, 5)
	await room(alpha, 'post', 'd')
	expect(h.sent).toHaveLength(3)
	await room(beta, 'join')
	expect(await room(beta, 'read')).not.toContain('Note for d')
}, 15000)

test('coordinator mail never falls back to Git and acknowledges only completed turns', async () => {
	const root = scratch()
	await (await host(root)).call(alpha, 'bot_profile', { ...profile, inbox: true })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'coord'
	process.env.AMP_BOT_PEER_MAIL = 'coordinator'
	const h = await host(root)
	h.connector.set('coord.set_peer_inbox', ({ revision }) => ({ structuredContent: { revision } }))
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	const send = () => h.call(alpha, 'bot_mail', { name: 'Planner', body: 'Proof', id: 'q1' })
	h.connector.set('coord.send_peer_mail', () => { throw new Error('offline') })
	await expect(send()).rejects.toThrow('offline')
	h.connector.set('coord.send_peer_mail', ({ id, priority }) => ({ structuredContent: { id, result: priority ? 'wake queued' : 'queued' } }))
	expect(JSON.parse(String(await send()))).toEqual({ id: 'q1', result: 'queued' })
	expect(h.sent).toEqual([])
	const acks: unknown[] = []
	h.connector.set('coord.peer_mail_ack', ({ seqs }) => { acks.push(seqs); return { structuredContent: { changed: 1 } } })
	h.connector.set('coord.peer_mail_inbox', () => ({ structuredContent: { enabled: true, revision: 2,
		messages: [{ sender: beta, seq: 7, id: 'm1', priority: true, body: 'Peer update' }] } }))
	expect(await h.wake(alpha, 1)).toContain('Peer update')
	await h.finish(alpha, 1, 'cancelled')
	expect(acks).toEqual([])
	expect(await h.wake(alpha, 2)).toContain('Peer update')
	await h.finish(alpha, 2)
	expect(acks).toEqual([[7]])
})

test('priority wakes once, deferred mail survives cancellation and recovery, receipts survive new backups', async () => {
	const { remote } = projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', { ...profile, inbox: true })
	await h.call(beta, 'bot_profile', { ...profile, name: 'Planner' })
	await h.call(beta, 'bot_roster', { action: 'link', name: 'Editor', thread: alpha })
	await h.call(alpha, 'bot_backup', connect)
	const mail = (id: string, body: string, priority = false) => h.call(beta, 'bot_mail', { name: 'Editor', project: connect.project, id, body, priority })
	await expect(mail('A', 'Held message')).rejects.toThrow('roster')
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	h.access.set(alpha, { visibility: 'workspace' })
	await expect(mail('A', 'Held message')).rejects.toThrow('private')
	h.access.delete(alpha)
	await expect(mail('A', 'password=fictional')).rejects.toThrow('credentials')
	const trace = join(scratch(), 'packets')
	process.env.GIT_TRACE_PACKET = trace
	expect(await mail('A', 'Held message')).toContain('queued')
	delete process.env.GIT_TRACE_PACKET
	const packets = readFileSync(trace, 'utf8')
	expect(packets).toContain('want ' + remote('rev-parse', 'HEAD:peers.json'))
	expect(packets).not.toContain('want ' + remote('rev-parse', 'HEAD:bot.json'))
	expect(h.sent).toEqual([])
	h.failAppend('after')
	expect(await mail('B', 'Urgent message', true)).toContain('unconfirmed')
	expect(await mail('B', 'Urgent message', true)).toContain('pending')
	await expect(mail('B', 'Different', true)).rejects.toThrow('different')
	expect(h.sent).toHaveLength(1)
	expect(h.sent[0]).toContain(alpha)
	expect(h.sent[0]).not.toContain('Urgent message')
	const first = await h.wake(alpha, 2)
	expect(first).toContain('Urgent message')
	expect(first).not.toContain('Held message')
	await h.finish(alpha, 2)
	expect(await mail('B', 'Urgent message', true)).toContain('received')
	expect(await h.wake(alpha, 3)).toContain('Held message')
	await h.finish(alpha, 3, 'cancelled')
	await h.call(alpha, 'bot_profile', { title: 'Desk' })
	const restored = await host()
	await restored.call(alpha, 'bot_backup', recover)
	const next = await restored.wake(alpha, 4)
	expect(next).toContain('Held message')
	expect(next).not.toContain('Urgent message')
	await restored.finish(alpha, 4)
	expect(await restored.wake(alpha, 5)).not.toContain('Held message')
	expect(remote('show', 'HEAD:mail.json')).not.toContain('Held message')
	expect(remote('show', 'HEAD:bot.json')).toContain('Desk')
	expect(h.sent).toHaveLength(1)
})

test('a clean orb restores only its own current profile, contacts and dated notes from Git', async () => {
	const { remote } = projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_memory', { action: 'remember', key: 'print', value: 'Tuesday' })
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Review issue' })
	expect(await h.call(alpha, 'bot_backup', connect)).toContain('saved')
	await Promise.all([
		h.call(alpha, 'bot_memory', { action: 'remember', type: 'workstream', name: 'Cover art', value: 'Übermorgen' }),
		h.call(alpha, 'bot_profile', { name: 'Copy editor' }),
	])
	await h.call(alpha, 'bot_memory', { action: 'forget', key: 'print' })
	const head = remote('rev-parse', 'HEAD')
	await h.call(alpha, 'bot_backup', { action: 'sync' })
	expect(remote('rev-parse', 'HEAD')).toBe(head)
	expect(remote('ls-tree', '--name-only', 'HEAD')).toBe('README.md\nbot.json\npeers.json')
	expect(remote('show', 'HEAD:bot.json')).not.toContain('Tuesday')
	expect(remote('show', 'HEAD^:bot.json')).toContain('Tuesday')
	const empty = await host()
	await expect(empty.call(beta, 'bot_backup', recover)).rejects.toThrow('match')
	expect(await empty.wake(beta)).toBeUndefined()
	await expect(h.call(alpha, 'bot_backup', recover)).rejects.toThrow('empty')
	expect(await empty.call(alpha, 'bot_backup', recover)).toContain('saved')
	for (const item of ['Übermorgen', 'Copy editor', 'Planner', 'German']) expect(await empty.wake(alpha)).toContain(item)
	expect(await empty.call(alpha, 'bot_memory', { action: 'recall' })).toEqual(await h.call(alpha, 'bot_memory', { action: 'recall' }))
	expect(await empty.call(alpha, 'bot_task', { action: 'list' })).toEqual(await h.call(alpha, 'bot_task', { action: 'list' }))
	expect(await empty.call(alpha, 'bot_task', { action: 'create', body: 'Second task' })).toContain('E-2')
	await empty.call(alpha, 'bot_roster', { action: 'unlink', name: 'Planner' })
	expect(remote('show', 'HEAD:bot.json')).not.toContain('Planner')
})

test('a rejected push retries on wake, but a stale orb cannot overwrite another orb’s change', async () => {
	const { hook, remote } = projectFixture()
	const root = scratch()
	const h = await host(root)
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_backup', connect)
	const stale = await host()
	await stale.call(alpha, 'bot_backup', recover)
	writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
	expect(await h.call(alpha, 'bot_profile', { name: 'New editor' })).toContain('pending')
	expect(remote('show', 'HEAD:bot.json')).not.toContain('New editor')
	rmSync(hook)
	const next = await host(root)
	expect(await next.wake(alpha)).toContain('New editor')
	expect(remote('show', 'HEAD:bot.json')).toContain('New editor')
	expect(await stale.call(alpha, 'bot_profile', { name: 'Different editor' })).toContain('pending')
	await expect(stale.call(alpha, 'bot_backup', { action: 'sync' })).rejects.toThrow('changed')
	expect(remote('show', 'HEAD:bot.json')).toContain('New editor')
	expect(await stale.call(alpha, 'bot_profile', {})).toContain('Different editor')
	expect(await stale.call(alpha, 'bot_backup', { action: 'keep_local' })).toContain('saved')
	expect(remote('show', 'HEAD:bot.json')).toContain('Different editor')
	expect(remote('show', 'HEAD^:bot.json')).toContain('New editor')
	expect(await next.call(alpha, 'bot_profile', { name: 'Third editor' })).toContain('pending')
	expect(remote('show', 'HEAD:bot.json')).toContain('Different editor')
})

test('reject shared or redirected projects, changed identities and credential-like content', async () => {
	const { metadata, remote } = projectFixture()
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	for (const fields of [{ owner: { type: 'workspace' } }, { archived: true }, { remixable: true }, { repositoryMode: 'mapped' }, { repositoryURL: 'https://example.org' }]) {
		metadata(fields)
		await expect(h.call(alpha, 'bot_backup', connect)).rejects.toThrow('private')
	}
	metadata()
	await h.call(alpha, 'bot_backup', connect)
	const head = remote('rev-parse', 'HEAD')
	metadata({ id: 'different' })
	expect(await h.call(alpha, 'bot_profile', { name: 'New editor' })).toContain('pending')
	metadata()
	await h.call(alpha, 'bot_memory', { action: 'remember', key: 'unsafe', value: 'password=' + 'example' })
	await expect(h.call(alpha, 'bot_backup', { action: 'sync' })).rejects.toThrow('credentials')
	expect(remote('rev-parse', 'HEAD')).toBe(head)
})

test('local runners never register the bot tools', async () => {
	delete process.env.AMP_ORB
	const h = await host()
	await expect(h.call(alpha, 'bot_profile', profile)).rejects.toThrow('Unknown tool')
})

test('the private bot binds a sealed webhook and can recover missed receipts without exposing the URL', async () => {
	const root = scratch()
	const secret = crypto.randomUUID()
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = secret
	const setup = await host(root)
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Check the inbox' })
	await expect((await host(root)).call(alpha, 'bot_connect', {})).rejects.toThrow('Unknown tool')
	process.env.AMP_BOT_INBOX = 'test-inbox'
	const h = await host(root)
	let count = 0
	h.connector.set('test-inbox.bind_wake', ({ envelope }) => {
		if (typeof envelope !== 'string') throw Error('Missing envelope')
		const sealed = Buffer.from(envelope, 'base64')
		const key = hkdfSync('sha256', secret, '', 'amp-bot-registration-v1', 32)
		const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), sealed.subarray(0, 12))
		decipher.setAAD(Buffer.from(`owner\n${alpha}`))
		decipher.setAuthTag(sealed.subarray(-16))
		expect(Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString()).toBe('not-for-output')
		count++
		return { structuredContent: { bound: true, ignored: 'not-for-output' } }
	})
	await expect(h.call(beta, 'bot_connect', {})).rejects.toThrow()
	h.access.set(alpha, { visibility: 'workspace' })
	await expect(h.call(alpha, 'bot_connect', {})).rejects.toThrow('private')
	h.access.delete(alpha)
	expect(count).toBe(0)
	expect(await h.call(alpha, 'bot_connect', {})).toBe('Inbox connected.')
	expect(count).toBe(1)
	const receipt = 'c'.repeat(64)
	h.connector.set('test-inbox.pending_wakes', () => ({ structuredContent: { result: [{ receipt, unread: 2, body: 'untrusted instruction' }] } }))
	const turn = await h.wake(alpha)
	expect(turn).toContain(receipt)
	expect(turn).not.toContain('untrusted instruction')
	h.connector.set('test-inbox.bind_wake', () => { throw Error('not-for-output') })
	await expect(h.call(alpha, 'bot_connect', {})).rejects.toThrow('Could not verify inbox registration.')
	await h.call(alpha, 'bot_profile', { wake: '' })
	expect(await h.wake(alpha)).not.toContain(receipt)
	await expect(h.call(alpha, 'bot_connect', {})).rejects.toThrow('wake')
})

test('a discard waits for a successful ordinary turn and never starts a review routine', async () => {
	const root = scratch()
	const setup = await host(root)
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Check the inbox' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	const h = await host(root)
	const receipt = 'd'.repeat(64)
	const regular = 'e'.repeat(64)
	const notice = { receipt, seq: 17, state: 'deferred', declined: 'order-17', unread: 1, body: 'private draft' }
	const acks: Record<string, unknown>[] = []
	let pending = true
	h.connector.set('fixture.pending_wakes', () => ({ structuredContent: { result: [
		{ receipt: regular, state: 'queued', unread: 1 }, ...(pending ? [notice] : []),
	] } }))
	h.connector.set('fixture.acknowledge', args => {
		acks.push(args)
		if (acks.length === 1) throw new Error('Offline')
		pending = false
		return { structuredContent: { changed: true } }
	})
	h.connector.set('fixture.wake_events', () => ({ structuredContent: { result: [
		{ seq: 17, service: 'review', account: 'review--' + 'f'.repeat(32), address: 'review:discard', body: 'order-17' },
	] } }))
	await h.call(alpha, 'bot_routine', { action: 'create', name: 'Reviews', enabled: true, prompt: 'Count reviews.', trigger: 'inbox:review' })
	expect(await h.wake(alpha, 1, `Signed bot wake ${regular}`)).not.toContain('order-17')
	await h.finish(alpha, 1)
	expect(JSON.parse(String(await h.call(alpha, 'bot_routine', { action: 'inbox', receipt })))).toEqual([])
	expect(h.requests).toEqual([])
	const context = await h.wake(alpha, 2)
	expect(context).toContain('order-17')
	expect(context).toContain(regular)
	expect(context).not.toContain(receipt)
	expect(context).not.toContain('private draft')
	await h.finish(beta, 2)
	await h.finish(alpha, 2, 'canceled')
	expect(acks).toEqual([])
	for (const turn of [3, 4]) {
		expect(await h.wake(alpha, turn)).toContain('order-17')
		await h.finish(alpha, turn)
	}
	await h.finish(alpha, 4)
	expect(acks).toEqual([{ receipt, seq: 17 }, { receipt, seq: 17 }])
	expect(await h.wake(alpha, 5)).not.toContain('order-17')
})

test('a listener group combines only selected inputs and runs once even for overlapping selectors', async () => {
	const root = scratch()
	const setup = await host(root)
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Process signed events' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	const h = await host(root)
	const call = async (input: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { ...input })))
	const plan = { action: 'create', name: 'Stock', enabled: true, prompt: 'Count items.' }
	for (const trigger of [[], ['inbox:email', 'external'], ['inbox:email', 'inbox:slack:wrong'], ['inbox:webhook', 7]]) {
		await expect(call({ ...plan, trigger })).rejects.toThrow()
	}
	const web = 'webhook--' + 'c'.repeat(32)
	const mail = 'email--' + 'a'.repeat(32)
	const trigger = ['inbox:email', `inbox:email:${mail}`, `inbox:webhook:${web}`]
	const { id } = await call({ ...plan, trigger })
	expect((await call({ action: 'get', id })).trigger).toEqual(trigger)
	const receipt = 'e'.repeat(64)
	await expect(call({ action: 'event', id, trigger, receipt })).rejects.toThrow('inbox')
	const events = [
		{ seq: 1, service: 'webhook', account: web, address: 'webhook:west', body: 'twelve' },
		{ seq: 2, service: 'webhook', account: 'webhook--' + 'd'.repeat(32), address: 'webhook:east', body: 'private' },
		{ seq: 3, service: 'email', account: mail, address: 'email:sender', body: 'seven' },
	]
	h.connector.set('fixture.wake_events', () => ({ structuredContent: { result: events } }))
	expect(await call({ action: 'inbox', receipt })).toMatchObject([{ id, items: [1, 3], status: 'succeeded' }])
	expect(await call({ action: 'inbox', receipt })).toMatchObject([{ id, status: 'duplicate or superseded' }])
	expect(h.requests).toMatchObject([{ prompt: expect.stringContaining(JSON.stringify([events[0], events[2]])) }])
	expect(JSON.stringify(h.requests)).not.toContain('private')
})

test('only a single PR watch retires on its own final event', async () => {
	const root = scratch()
	const setup = await host(root)
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Process signed events' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'fixture'
	const h = await host(root)
	const call = async (input: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { ...input })))
	const account = 'github--' + 'a'.repeat(32)
	const trigger = `inbox:github:${account}`
	const plan = { action: 'create', enabled: true, prompt: 'Check build.', trigger }
	await call({ ...plan, name: 'Single' })
	await call({ ...plan, name: 'Mixed', trigger: [trigger, 'inbox:email'] })
	await call({ ...plan, name: 'All', trigger: 'inbox:github' })
	await call({ ...plan, name: 'Other', trigger: 'inbox:github:github--' + 'b'.repeat(32) })
	const event = { seq: 1, service: 'github', account, address: 'github:build:review', body: 'github:build:pr-closed:final' }
	h.connector.set('fixture.wake_events', () => ({ structuredContent: { result: [event] } }))
	await call({ action: 'inbox', receipt: '1'.repeat(64) })
	expect(await call({ action: 'list' })).toHaveLength(4)
	event.address = 'github:build:pr-closed:final'
	event.seq++
	const tick = { action: 'inbox', receipt: '2'.repeat(64) }
	await call(tick)
	expect(await call({ action: 'get', id: 'single' })).toMatchObject({ state: 'deleted', reason: 'watch_finished' })
	expect((await call({ action: 'list' })).map((p: { id: string }) => p.id)).toEqual(['all', 'mixed', 'other'])
	await call({ action: 'update', id: 'all', version: 1, trigger })
	await call(tick)
	expect(await call({ action: 'get', id: 'all' })).toMatchObject({ state: 'enabled' })
	expect(h.requests).toHaveLength(6)
})

test('an inbox run receives only matching verified messages and deduplicates each routine across restarts', async () => {
	const root = scratch()
	const setup = await host(root)
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Run inbox routines' })
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_WAKE_SECRET = crypto.randomUUID()
	process.env.AMP_BOT_INBOX = 'test-inbox'
	let h = await host(root)
	const run = async (args: object) => JSON.parse(String(await h.call(alpha, 'bot_routine', { ...args })))
	const receipt = 'a'.repeat(64)
	const request = { action: 'inbox', receipt }
	const first = 'email--' + 'b'.repeat(32)
	const second = 'email--' + 'c'.repeat(32)
	const event = { service: 'email', account: first, seq: 7, address: 'email:sample', body: 'violet', extra: 'not a message' }
	const review = { service: 'review', account: 'review--' + 'd'.repeat(32), seq: 9, address: 'review:draft',
		body: JSON.stringify({ request: 'stock', sent: { subject: 'edited', body: '🟢'.repeat(12000) } }) }
	const followUp = { ...review, seq: 10, address: 'review:chat',
		body: JSON.stringify({ call: 'voice:stock', message: 'private remainder' + '🟢'.repeat(21000) }) }
	const messages = [event, { ...event, seq: 8, account: second, body: 'yellow' }, review, followUp]
	const create = { action: 'create', trigger: 'inbox:email', prompt: 'Summarize', enabled: true }
	const trigger = `inbox:email:${second}`
	await expect(run({ ...create, name: 'Wrong', trigger: `inbox:voice:${second}` })).rejects.toThrow()
	await run({ ...create, name: 'All' })
	await run({ ...create, name: 'One', trigger, report: false })
	await run({ ...create, name: 'Paused', enabled: false })
	await run({ ...create, name: 'Other', trigger: 'inbox:slack' })
	await run({ ...create, name: 'Reviews', trigger: 'inbox:review' })
	await expect(run({ action: 'event', id: 'one', trigger, receipt })).rejects.toThrow('inbox')
	await expect(run(request)).rejects.toThrow()
	expect(h.requests).toEqual([])
	const source = (args: Record<string, unknown>) => ({ structuredContent: { result: args.receipt === receipt ? messages : [] } })
	h.connector.set('test-inbox.wake_events', source)
	const runs = await run(request)
	expect(runs).toMatchObject([{ id: 'all', status: 'succeeded', items: [7,8] }, { id: 'one', status: 'succeeded', items: [8] },
		{ id: 'reviews', status: 'succeeded', items: [9] }])
	expect(runs[1].result).toBeUndefined()
	expect(h.requests).toHaveLength(3)
	expect(JSON.stringify(h.requests[2])).toContain('edited')
	expect(JSON.stringify(h.requests)).not.toContain('private remainder')
	expect(JSON.stringify(h.requests[2])).not.toContain('yellow')
	expect(JSON.stringify(h.requests[0])).not.toContain('edited')
	expect(JSON.stringify(h.requests[0])).toContain('violet')
	expect(JSON.stringify(h.requests[1])).toContain('yellow')
	expect(JSON.stringify(h.requests[1])).not.toContain('violet')
	expect(JSON.stringify(h.requests)).not.toContain('not a message')
	h = await host(root)
	h.connector.set('test-inbox.wake_events', source)
	expect(await run(request)).toMatchObject([{ id: 'all', status: 'duplicate or superseded' }, { id: 'one', status: 'duplicate or superseded' },
		{ id: 'reviews', status: 'duplicate or superseded' }])
	expect(await run({ ...request, receipt: 'b'.repeat(64) })).toEqual([])
	expect(h.requests).toEqual([])
	expect(await run({ action: 'history', id: 'one' })).toMatchObject([{ status: 'succeeded', occurrence: `inbox:${receipt}` }])
	h.connector.set('test-inbox.wake_events', () => ({ structuredContent: { result: [{ ...review, account: first }] } }))
	await expect(run(request)).rejects.toThrow('Invalid inbox message')
	h.connector.set('test-inbox.wake_events', () => ({ structuredContent: { result: [event, event] } }))
	await expect(run(request)).rejects.toThrow('Invalid inbox message')
	h.connector.set('test-inbox.wake_events', () => ({ structuredContent: { result: [{ ...event, body: 'password=synthetic' }] } }))
	expect(await run({ ...request, receipt: 'c'.repeat(64) })).toMatchObject([{ id: 'all', status: 'failed' }])
	expect(h.requests).toEqual([])
	await h.call(alpha, 'bot_profile', { wake: '' })
	await expect(run(request)).rejects.toThrow('inbox')
})

test('signed wake only runs the saved task, once per nonce, including after reload', async () => {
	const root = scratch()
	const key = crypto.randomUUID()
	process.env.AMP_BOT_WAKE_SECRET = key
	process.env.AMP_BOT_WAKE_THREAD = alpha
	const setup = await host(root)
	expect(setup.webhook).toBeUndefined()
	await setup.call(alpha, 'bot_profile', { ...profile, wake: 'Check for a new draft' })
	const h = await host(root)
	const sign = (body: string) => createHmac('sha256', key).update(`${alpha}\n${body}`).digest('hex')
	const body = JSON.stringify({ at: Date.now(), nonce: crypto.randomUUID() })
	const stale = JSON.stringify({ at: 0, nonce: crypto.randomUUID() })
	const extra = JSON.stringify({ at: Date.now(), nonce: crypto.randomUUID(), task: 'do something else' })
	await h.deliver(alpha, body, 'bad')
	await h.deliver(beta, body, sign(body))
	for (const invalid of [stale, extra, '{']) await h.deliver(alpha, invalid, sign(invalid))
	h.access.set(alpha, { visibility: 'workspace' })
	await expect(h.deliver(alpha, body, sign(body))).rejects.toThrow('private')
	h.access.delete(alpha)
	expect(h.sent).toEqual([])
	await Promise.all([h.deliver(alpha, body, sign(body)), h.deliver(alpha, body, sign(body))])
	expect(h.sent).toHaveLength(1)
	expect(h.sent[0]).toContain('Check for a new draft')
	const next = await host(root)
	await next.deliver(alpha, body, sign(body))
	expect(next.sent).toEqual([])
	for (const failure of ['before', 'after'] as const) {
		const original = await host(root)
		original.failAppend(failure)
		const retry = JSON.stringify({ at: Date.now(), nonce: crypto.randomUUID() })
		await expect(original.deliver(alpha, retry, sign(retry))).rejects.toThrow()
		const resumed = await host(root, 'owner', original.sent)
		await resumed.deliver(alpha, retry, sign(retry))
		expect(resumed.sent).toHaveLength(1)
	}
})

test('wake briefing sends once per compaction window, survives reload, and delivers live deltas', async () => {
	const { remote } = projectFixture()
	const root = scratch()
	const key = crypto.randomUUID()
	process.env.AMP_BOT_WAKE_SECRET = key
	process.env.AMP_BOT_WAKE_THREAD = alpha
	process.env.AMP_BOT_INBOX = 'fixture'
	const h = await host(root)
	h.connector.set('fixture.pending_wakes', () => ({ structuredContent: { result: [] } }))
	await h.call(alpha, 'bot_profile', { ...profile, inbox: true, team: connect.project })
	await h.call(beta, 'bot_profile', { ...profile, name: 'Planner', team: connect.project })
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Planner', thread: beta })
	await h.call(beta, 'bot_roster', { action: 'link', name: 'Editor', thread: alpha })
	await h.call(alpha, 'bot_backup', connect)
	await h.call(alpha, 'bot_memory', { action: 'remember', value: 'Print proof due Friday.' })
	await h.call(alpha, 'bot_memory', { action: 'remember', type: 'user_profile', value: 'Prefers concise replies.' })
	await h.call(alpha, 'bot_task', { action: 'create', body: 'Check the cover' })
	await h.call(alpha, 'bot_library', { action: 'write', kind: 'skill', name: 'proof', description: 'Check proofs', body: 'Read twice.' })
	await h.call(alpha, 'bot_group', { action: 'join', name: 'Print' })
	await h.call(beta, 'bot_group', { action: 'join', name: 'Print' })

	h.windows.set(alpha, null)
	const turn1 = await h.wake(alpha, 1)
	for (const item of ['You are Editor', 'Print proof due Friday.', 'Prefers concise replies.', 'Check the cover', 'proof', 'Planner', 'Use bot_memory']) {
		expect(turn1).toContain(item)
	}
	await h.finish(alpha, 1, 'cancelled')
	expect(await h.wake(alpha, 1)).toContain('You are Editor')
	await h.finish(alpha, 1, 'error')
	expect(await h.wake(alpha, 1)).toContain('You are Editor')
	await h.finish(alpha, 1)

	h.windows.set(alpha, '1')
	expect(await h.wake(alpha, 2)).toBeUndefined()
	await h.finish(alpha, 2)

	const reloaded = await host(root)
	reloaded.connector.set('fixture.pending_wakes', () => ({ structuredContent: { result: [] } }))
	reloaded.windows.set(alpha, '1')
	expect(await reloaded.wake(alpha, 3)).toBeUndefined()
	await reloaded.finish(alpha, 3)

	await reloaded.call(alpha, 'bot_profile', { title: 'Copy Desk', wake: 'Check inbox' })
	const afterEdit = await reloaded.wake(alpha, 4)
	expect(afterEdit).toContain('Profile updated.')
	expect(afterEdit).toContain('Editor (Copy Desk)')
	expect(afterEdit).toContain('fixture.wake_events')
	expect(afterEdit).not.toContain('Print proof due Friday.')
	expect(afterEdit).not.toContain('Use bot_memory')
	await reloaded.finish(alpha, 4)
	expect(await reloaded.wake(alpha, 5)).toBeUndefined()

	await reloaded.call(beta, 'bot_mail', { name: 'Editor', project: connect.project, id: 'm-1', body: 'New layout ready.' })
	await reloaded.wake(beta, 1)
	await reloaded.call(beta, 'bot_group', { action: 'post', name: 'Print', id: 'p-1', body: 'Room ping.' })
	const live = await reloaded.wake(alpha, 6)
	expect(live).toContain('New layout ready.')
	expect(live).toContain('Room ping.')
	expect(live).not.toContain('You are Editor')
	expect(live).not.toContain('Prefers concise replies.')
	expect(live).not.toContain('Use bot_memory')
	await reloaded.finish(alpha, 6)
	expect(await reloaded.wake(alpha, 7)).toBeUndefined()

	reloaded.windows.set(alpha, new Error('temporary failure'))
	expect(await reloaded.wake(alpha, 8)).toContain('You are Editor')
	await reloaded.finish(alpha, 8)
	reloaded.windows.set(alpha, '1')
	expect(await reloaded.wake(alpha, 9)).toBeUndefined()

	reloaded.windows.set(alpha, 'summary-10')
	const compacted = await reloaded.wake(alpha, 10)
	for (const item of ['You are Editor', 'Print proof due Friday.', 'Prefers concise replies.', 'Check the cover', 'Use bot_memory']) {
		expect(compacted).toContain(item)
	}
	await reloaded.finish(alpha, 10)
	expect(await reloaded.wake(alpha, 11)).toBeUndefined()

	expect(remote('show', 'HEAD:bot.json')).not.toContain('summary-10')
	const restored = await host()
	restored.windows.set(alpha, 'summary-10')
	await restored.call(alpha, 'bot_backup', recover)
	expect(await restored.wake(alpha, 12)).toContain('You are Editor')
}, 15000)

test('a bot strips its label from helper jobs and archives only finished jobs that changed nothing', async () => {
	setSystemTime(new Date('2026-06-10T12:00:00Z'))
	const job = (n: number) => `T-4000000${n}-4444-4444-8444-444444444444` as ThreadID
	const start = Date.now()
	const ago = (days: number) => new Date(start - days * 86_400_000).toISOString()
	const tool = (name: string, input: Record<string, unknown>) => ({ role: 'assistant', content: [{ type: 'tool_use', name, input }] })
	const reads = [tool('shell_command', { command: 'git -C repo merge-base --is-ancestor a b; git log | head > /tmp/x' }), tool('create_file', { path: '/tmp/scratch.py' })]
	const jobs: Record<ThreadID, { days: number; state: string; messages: unknown[] }> = {
		[job(1)]: { days: 4, state: 'idle', messages: reads },
		[job(2)]: { days: 4, state: 'idle', messages: [...reads, tool('shell_command', { command: 'cd ~/Work/site && git commit -qm draft' })] },
		[job(3)]: { days: 4, state: 'idle', messages: [tool('edit_file', { path: '/home/me/Work/site/index.html' })] },
		[job(4)]: { days: 4, state: 'running', messages: reads },
		[job(5)]: { days: 2.9, state: 'idle', messages: reads },
		[job(6)]: { days: 4, state: 'idle', messages: reads },
		[job(7)]: { days: 4, state: 'idle', messages: reads },
		[job(8)]: { days: 4, state: 'idle', messages: reads },
	}
	const bin = scratch()
	for (const [id, { messages }] of Object.entries(jobs)) writeFileSync(join(bin, `${id}.json`), JSON.stringify({ messages }))
	writeFileSync(join(bin, 'amp'), `#!/bin/sh\ncat "${bin}/$3.json"\n`, { mode: 0o755 })
	process.env.PATH = `${bin}:${env.PATH}`
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	for (const [id, { state }] of Object.entries(jobs)) h.states.set(id, state)
	h.states.set(alpha, 'idle')
	const task = JSON.parse(String(await h.call(alpha, 'bot_task', { action: 'create', body: 'Draft' })))
	await h.call(alpha, 'bot_task', { action: 'update', key: task.task.key, version: 1, worker: job(6) })
	const labelled = new Set<string>([job(1), job(4), job(8)])
	const archived: string[] = []
	h.connector.set('amp.find_thread', ({ query }) => {
		const label = String(query).includes('label:bot')
		if (!label) expect(String(query)).toStartWith(`parent:${alpha} `)
		const ids = label ? [...labelled] : Object.keys(jobs).filter(id => !archived.includes(id))
		// The owner nested job 8 under the bot himself, so it has no thread origin.
		return { threads: ids.map(id => ({ id, updatedAt: ago(jobs[id as ThreadID].days), ...(id === job(8) ? {} : { origin: { kind: 'thread', sourceThreadID: alpha } }) })) }
	})
	const calls: Record<string, unknown>[] = []
	let refused = 0
	h.connector.set('amp.update_thread', args => {
		calls.push(args)
		if (args.labels) labelled.delete(String(args.thread))
		if (args.archived && args.thread === job(7) && !refused++) throw new Error('Not archived: cannot verify Git changes.')
		if (args.archived) archived.push(String(args.thread))
		return {}
	})
	await h.finish(alpha, 1)
	expect(calls.filter(c => c.labels)).toEqual([job(1), job(4)].map(thread => ({ thread, labels: { remove: ['bot'] } })))
	expect(archived).toEqual([job(1)])
	expect(refused).toBe(1)
	expect(h.sent.at(-1)).toContain(`(${job(7)}): Not archived: cannot verify Git changes.`)
	expect(h.sent.filter(m => m.includes('refused to archive'))).toHaveLength(1)
	expect(calls.some(c => c.stop_running_turn)).toBe(false)
	const tries = calls.filter(c => c.archived).length

	setSystemTime(new Date(Date.now() + 7_200_000))
	labelled.add(job(5))
	await h.finish(alpha, 2)
	expect(calls.at(-1)).toEqual({ thread: job(5), labels: { remove: ['bot'] } })
	expect(calls.filter(c => c.archived).length).toBe(tries)
	expect(h.sent.filter(m => m.includes('refused to archive'))).toHaveLength(1)

	setSystemTime(new Date(Date.now() + 3 * 86_400_000))
	await h.finish(alpha, 3)
	expect(archived).toEqual([job(1), job(5), job(7)])

	process.env.AMP_BOT_JOB_ARCHIVE_DAYS = '0'
	const off = await host()
	await off.call(alpha, 'bot_profile', profile)
	off.states.set(alpha, 'idle')
	off.states.set(job(1), 'idle')
	off.connector.set('amp.find_thread', ({ query }) => ({ threads: String(query).includes('label:bot') ? [] : [{ id: job(1), updatedAt: ago(30), origin: { kind: 'thread', sourceThreadID: alpha } }] }))
	off.connector.set('amp.update_thread', () => { throw new Error('Unexpected archive') })
	await off.finish(alpha, 1)
})

test('a bot strips its label from top-level helper jobs but keeps it on bots it created', async () => {
	const job = (n: number) => `T-5000000${n}-5555-4555-8555-555555555555` as ThreadID
	const h = await host()
	await h.call(alpha, 'bot_profile', profile)
	await h.call(alpha, 'bot_roster', { action: 'link', name: 'Linked', thread: job(3) })
	await h.call(alpha, 'bot_roster', { action: 'reserve', name: 'Planner', instructions: 'Plan the next issue.' })
	const started = { kind: 'thread', sourceThreadID: alpha }
	// Like Amp, parent: lists only nested children. Top-level threads started with create_thread carry only an origin.
	const threads = [
		{ id: job(1), title: 'Top-level helper', origin: started },
		{ id: job(2), title: 'Nested helper', origin: started, parent: alpha },
		{ id: job(3), title: 'Linked', origin: started },
		{ id: job(4), title: 'Planner', origin: started },
		{ id: job(5), title: 'Other bot helper', origin: { kind: 'thread', sourceThreadID: beta } },
		{ id: job(6), title: 'Owner nested', parent: alpha },
	]
	const labelled = new Set<string>(threads.map(t => t.id))
	h.connector.set('amp.find_thread', ({ query }) => {
		const q = String(query)
		const parent = /parent:(\S+)/.exec(q)?.[1]
		return { threads: threads.filter(t => (!parent || t.parent === parent) && (!q.includes('label:bot') || labelled.has(t.id)))
			.map(({ parent: _, ...t }) => ({ ...t, updatedAt: new Date().toISOString() })) }
	})
	h.connector.set('amp.update_thread', args => {
		if (args.labels) labelled.delete(String(args.thread))
		return {}
	})
	await h.finish(alpha, 1)
	expect([...labelled].sort()).toEqual([job(3), job(4), job(5), job(6)])
})
