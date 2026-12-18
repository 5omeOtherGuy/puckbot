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

type Block = { type: string; text?: string; name?: string; input?: unknown; run?: { status: string; result?: unknown } }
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
	for (const raw of thread.messages) {
		const at = raw.createdAt ?? ''
		const meta = raw.meta ?? {}
		if (raw.role === 'user') {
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
			const call = (block.input ?? {}) as { action?: unknown; name?: unknown }
			if (block.name?.endsWith('bot_routine') && call.action === 'create' && typeof call.name === 'string') messages.push({ kind: 'routine', text: call.name, at })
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
