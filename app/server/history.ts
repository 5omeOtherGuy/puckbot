// Turns `amp threads export` output into the chat the shell shows, the way Grok Bot does:
// the owner's own words and the bot's replies as bubbles, other threads' messages and
// wake-ups as one muted line each, and tool calls hidden.
export type Message =
	| { kind: 'me' | 'bot'; text: string; at: string }
	// A message another thread sent this bot. The shell shows a line; the text opens on click.
	| { kind: 'from'; thread: string; text: string; at: string }
	// This bot messaged another bot.
	| { kind: 'to'; thread: string; at: string }
	// A schedule or plugin woke the bot.
	| { kind: 'wake'; text: string; at: string }
	// The bot created a routine; the text is its name.
	| { kind: 'routine'; text: string; at: string }

type Block = { type: string; text?: string; name?: string; input?: unknown; id?: string; toolUseID?: string; run?: { status?: string; result?: unknown } }
type Raw = { role: 'user' | 'assistant'; createdAt?: string; content: Block[]; state?: { type?: string }; meta?: Record<string, unknown> }
export type Thread = {
	updatedAt?: string; messages: Raw[]; pinned?: boolean; title?: string
	meta: { visibility: string; executorType: string; projectID?: string; sharedUserIDs?: string[]; sharedGroupIDs?: string[] }
}

export const SETUP = 'Set yourself up as a private Puckbot bot.'

// `bots` holds the other bots' thread IDs, so tool calls that reach them become "Messaged" lines.
export function parse(thread: Thread, self: string, bots: string[]) {
	const messages: Message[] = []
	// After a details-pane edit, the bot's short acknowledgement stays hidden.
	let quiet = false
	// Tool calls that create routines, until their results show which ones were made.
	const creating = new Map<string, string>()
	const announced = new Set<string>()
	for (const raw of thread.messages) {
		const at = raw.createdAt ?? ''
		const meta = raw.meta ?? {}
		if (raw.role === 'user') {
			for (const block of raw.content) {
				const started = block.type === 'tool_result' && creating.get(block.toolUseID ?? '')
				if (started && block.run?.status === 'done') {
					for (const [id, name] of newRoutines(block.run.result, Date.parse(started))) {
						if (!announced.has(id)) messages.push({ kind: 'routine', text: name, at: started })
						announced.add(id)
					}
				}
			}
			// The first text block is what was sent; the plugin's context and Amp's notes follow it.
			const text = raw.content.find(block => block.type === 'text')?.text?.trim()
			if (!text) continue
			if (raw === thread.messages[0] && text.startsWith(`${SETUP}\n`)) continue
			quiet = text.startsWith(EDIT) || text.startsWith(ROUTINE_EDIT)
			if (quiet) {
				messages.push({ kind: 'wake', text: text.startsWith(EDIT) ? 'Profile changed in PuckBot' : 'Routine changed in PuckBot', at })
			} else if (typeof meta.fromExecutorThreadID === 'string' && meta.fromExecutorThreadID !== self) {
				messages.push({ kind: 'from', thread: meta.fromExecutorThreadID, text, at })
			} else if (meta.fromAutomation) {
				messages.push({ kind: 'wake', text: 'Scheduled run', at })
			} else if (meta.generatedByPlugin) {
				messages.push({ kind: 'wake', text: firstSentence(text), at })
			} else {
				messages.push({ kind: 'me', text, at })
			}
			continue
		}
		for (const block of raw.content) {
			const text = block.type === 'text' ? shown(block.text ?? '') : ''
			if (text && !quiet) messages.push({ kind: 'bot', text, at })
			if (block.type !== 'tool_use') continue
			if (block.id && createsRoutine(block)) creating.set(block.id, at)
			const input = JSON.stringify(block.input ?? '')
			for (const bot of bots) {
				const last = messages.at(-1)
				if (bot !== self && input.includes(bot) && !(last?.kind === 'to' && last.thread === bot)) messages.push({ kind: 'to', thread: bot, at })
			}
		}
	}
	// The bot is still working when its last turn hasn't finished.
	const last = thread.messages.at(-1)
	const recent = Date.now() - Date.parse(thread.updatedAt ?? last?.createdAt ?? '') < 10 * 60_000
	const working = recent && (last?.role === 'user' || (last?.role === 'assistant' && last.state?.type !== 'complete'))
	return { messages, working }
}

// Bots call bot_routine directly or, more often, from a code_exec script such as
// `bot_routine({ action: 'create', name, ... })`, where the name may be a variable.
function createsRoutine(block: Block) {
	const input = (block.input ?? {}) as { action?: unknown; code?: unknown }
	if (block.name?.endsWith('bot_routine')) return input.action === 'create'
	return typeof input.code === 'string' && /bot_routine\s*\(\s*\{[^}]*\baction\s*:\s*(['"`])create\1/.test(input.code)
}

// The IDs and names of the routines a create call made: records in its result created after the
// call started. bot_routine returns the new routine's record, possibly nested in a script's own
// JSON output next to older routines it listed; a refused create returns none. Older plugins
// left out the creation time, so then any routine still at version 1 counts, once per thread.
// Records nest as JSON inside strings, so strings that look like JSON are parsed too.
function newRoutines(result: unknown, since: number) {
	const names = new Map<string, string>()
	const visit = (value: unknown, depth: number): void => {
		if (depth > 8) return
		if (typeof value === 'string') {
			if (!/^\s*[[{]/.test(value)) return
			try { visit(JSON.parse(value), depth + 1) } catch {}
			return
		}
		if (!value || typeof value !== 'object') return
		const row = value as Record<string, unknown>
		if (typeof row.id === 'string' && typeof row.name === 'string' && typeof row.state === 'string' && (typeof row.created === 'number' ? row.created >= since - 5_000 : row.version === 1)) names.set(row.id, row.name)
		for (const child of Object.values(row)) visit(child, depth + 1)
	}
	visit(result, 0)
	return names
}

// The start of a profile edit sent from the details pane.
export const EDIT = 'PuckBot profile edit.'
export const ROUTINE_EDIT = 'PuckBot routine edit.'

// The reply as Amp shows it: Amp turns a closing <suggested-replies> block into buttons and hides it.
export function shown(text: string) {
	return text.replace(/<suggested-replies>[\s\S]*?<\/suggested-replies>/g, '').trim()
}

function firstSentence(text: string) {
	const sentence = text.split('\n')[0].match(/^.*?[.!?](\s|$)/)?.[0] ?? text.split('\n')[0]
	return sentence.length > 90 ? `${sentence.slice(0, 87)}…` : sentence.trim()
}
