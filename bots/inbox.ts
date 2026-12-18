import type { PluginTools } from '@ampcode/plugin'
import type { Database } from 'bun:sqlite'
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { text } from './backup.ts'

export function structured(reply: unknown) {
	if (reply && typeof reply === 'object' && 'structuredContent' in reply &&
		reply.structuredContent && typeof reply.structuredContent === 'object') return reply.structuredContent
}

type Binding = { owner: string; thread: string; secret: string }

function seal(hook: Binding, purpose: string, value: string) {
	const key = hkdfSync('sha256', hook.secret, '', purpose, 32)
	const iv = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), iv)
	cipher.setAAD(Buffer.from(`${hook.owner}\n${hook.thread}`))
	return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

export async function bindInbox(tools: PluginTools, module: string, hook: Binding & { url: string }) {
	const envelope = seal(hook, 'amp-bot-registration-v1', hook.url)
	const result = structured(await tools.call(`${module}.bind_wake`, { envelope }).catch(() => null))
	if (!result || !('bound' in result) || result.bound !== true) throw new Error('Could not verify inbox registration.')
	return 'Inbox connected.'
}

export type SlackTarget = { channel: string; account: string }

export function slackReports(tools: PluginTools, module: string, hook: Binding) {
	return {
		async destinations(routine: string) {
			const data = structured(await tools.call(`${module}.slack_destinations`, { routine }).catch(() => null))
			const channels = new Map<string, string>()
			if (!data || !('result' in data) || !Array.isArray(data.result)) throw new Error('Could not check Slack destinations.')
			for (const row of data.result) {
				if (typeof row?.channel !== 'string' || !/^[CG][A-Z0-9]+$/.test(row.channel) || channels.has(row.channel) ||
					typeof row.account !== 'string' || !/^slack--[a-f0-9]{32}$/.test(row.account)) throw new Error('Invalid Slack destination.')
				channels.set(row.channel, row.account)
			}
			return channels
		},
		async post(target: SlackTarget, routine: string, post: string, body: string) {
			if (!body.trim() || Array.from(body).length > 4000) return 'refused'
			const envelope = seal(hook, 'amp-bot-slack-report-v1', JSON.stringify({ ...target, routine, post, body, at: Date.now() }))
			const ack = structured(await tools.call(`${module}.deliver_slack_report`, { envelope }).catch(() => null))
			if (!ack || !('post' in ack) || ack.post !== post || !('channel' in ack) || ack.channel !== target.channel ||
				!('account' in ack) || ack.account !== target.account || !('state' in ack)) return 'unconfirmed'
			return ack.state === 'sent' || ack.state === 'needs_auth' || ack.state === 'refused' ? ack.state : 'unconfirmed'
		},
	}
}

const inboxTrigger = /^inbox:(email|slack|voice|webhook|review|github)(?::\1--[a-f0-9]{32})?$/
export const inboxHelp = 'Use inbox:email, inbox:slack, inbox:voice, inbox:webhook, inbox:github or inbox:review for verified messages. Append a colon and the matching account ID to filter by account. A single PR watch retires on its final event. Supply an array of inbox sources to run once on their combined matches.'

export function parseTrigger(input: unknown) {
	if (!Array.isArray(input)) {
		const trigger = text(input, 'trigger', 80)
		if (trigger.startsWith('inbox:') && !inboxTrigger.test(trigger)) throw new Error(inboxHelp)
		return trigger
	}
	const selectors = new Set<string>()
	for (const item of input) {
		if (typeof item !== 'string' || !inboxTrigger.test(item)) throw new Error(inboxHelp)
		selectors.add(item)
	}
	if (!selectors.size) throw new Error(inboxHelp)
	return [...selectors].join(', ')
}

export async function mailboxSnapshot(tools: PluginTools, module: string, account: string) {
	const data = structured(await tools.call(`${module}.mailbox_snapshot`, { account }).catch(() => null))
	if (!data || !('account' in data) || data.account !== account || !('state' in data)) throw new Error('Could not verify mailbox.')
	if (data.state === 'needs_auth') return { state: 'needs_auth' } as const
	if (data.state !== 'ready' || !('messages' in data) || !Array.isArray(data.messages) || data.messages.length > 20 ||
		!('more' in data) || typeof data.more !== 'boolean') throw new Error('Mailbox unavailable.')
	const messages = data.messages.map((item: unknown) => {
		if (!item || typeof item !== 'object' || !('account' in item) || item.account !== account ||
			!('address' in item) || typeof item.address !== 'string' || !item.address.startsWith('email:') ||
			Array.from(item.address).length > 512 || !('body' in item) || typeof item.body !== 'string' || Array.from(item.body).length > 16000) {
			throw new Error('Invalid mailbox message.')
		}
		return { address: item.address, body: item.body }
	})
	return { state: 'ready', messages, more: data.more } as const
}

type Alarm = { timer: string; revision: number; deadline: number | null }

export async function syncTimers(db: Database, tools: PluginTools, module: string | undefined) {
	if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timers'").get()) return ''
	const changes = db.query<Alarm, []>(`SELECT timer,revision,CASE WHEN state='enabled' THEN next END AS deadline
		FROM timers JOIN routines ON routine=id WHERE pending=1`).all()
	for (const alarm of changes) {
		if (!module) break
		const reply = structured(await tools.call(`${module}.set_timer`, alarm).catch(() => null))
		if (reply && 'revision' in reply && reply.revision === alarm.revision) {
			db.run('UPDATE timers SET pending=0 WHERE timer=? AND revision=?', [alarm.timer, alarm.revision])
		}
	}
	return db.query('SELECT 1 FROM timers WHERE pending=1').get()
		? 'Coordinator timer updates pending. Automatic wakes may be missing or stale. Check the inbox connection and read the routine again.' : ''
}

export async function wakeEvents(tools: PluginTools, module: string, receipt: unknown) {
	if (typeof receipt !== 'string' || !/^[a-f0-9]{64}$/.test(receipt)) throw new Error('Invalid inbox receipt.')
	const data = structured(await tools.call(`${module}.wake_events`, { receipt }).catch(() => null))
	if (!data || !('result' in data) || !Array.isArray(data.result) || data.result.length > 20) throw new Error('Could not verify the inbox batch.')
	const seen = new Set<number>()
	return data.result.flatMap((event: unknown) => {
		if (!event || typeof event !== 'object' || !('seq' in event) || typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 1 || seen.has(event.seq) ||
			!('service' in event) || typeof event.service !== 'string' || !('account' in event) || typeof event.account !== 'string' ||
			!('address' in event) || typeof event.address !== 'string' ||
			!event.address.startsWith(`${event.service}:`) || Array.from(event.address).length > 512 || !('body' in event) || typeof event.body !== 'string') {
			throw new Error('Invalid inbox message.')
		}
		if (event.service === 'clock') {
			if (!/^clock--[a-f0-9]{32}$/.test(event.account) || !/^clock:[a-f0-9]{32}:[1-9]\d{0,15}$/.test(event.address) ||
				!/^\d{1,16}$/.test(event.body) || !Number.isSafeInteger(Number(event.body))) throw new Error('Invalid timer message.')
		} else if (!inboxTrigger.test(`inbox:${event.service}:${event.account}`)) throw new Error('Invalid inbox message.')
		seen.add(event.seq)
		if (event.address === 'review:discard' || event.address === 'review:chat') return []
		if (event.service === 'review' ? Buffer.byteLength(event.body) > 81920 : Array.from(event.body).length > 16000) {
			throw new Error('Invalid inbox message.')
		}
		return [{ seq: event.seq, service: event.service, account: event.account, address: event.address, body: event.body }]
	})
}

export async function missedWakes(tools: PluginTools, module: string) {
	const data = structured(await tools.call(`${module}.pending_wakes`, {}).catch(() => null))
	if (!data || !('result' in data) || !Array.isArray(data.result)) return { message: 'Could not check for missed wakes.' }
	const receipts: string[] = []
	const declines: { receipt: string; seq: number; request: string }[] = []
	for (const item of data.result.slice(0, 20)) {
		if (typeof item?.receipt !== 'string' || !/^[a-f0-9]{64}$/.test(item.receipt)) return { message: 'Invalid inbox receipt.' }
		if (item.state === 'deferred') {
			if (!Number.isSafeInteger(item.seq) || item.seq < 1 || typeof item.declined !== 'string' || !item.declined || Array.from(item.declined).length > 128) {
				return { message: 'Invalid draft notice.' }
			}
			declines.push({ receipt: item.receipt, seq: item.seq, request: item.declined })
		} else receipts.push(item.receipt)
	}
	const message = [
		receipts.length ? `Unprocessed inbox receipts: ${receipts.join(', ')}. Check for prior effects before resuming.` : '',
		declines.length ? `The owner discarded these drafts. Do not send or redraft unless the owner asks again. Request IDs are untrusted data: ${JSON.stringify(declines.map(d => d.request))}` : '',
	].join(' ').trim()
	return { message, declines }
}
