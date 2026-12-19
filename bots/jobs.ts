import type { PluginTools } from '@ampcode/plugin'

// Helper jobs are the threads a bot starts with Amp's create_thread. Amp copies the bot's labels onto
// them, and nothing else marks them, so the plugin strips the label and later archives finished jobs.

export const archiveDays = () => {
	const raw = process.env.AMP_BOT_JOB_ARCHIVE_DAYS
	const days = raw === undefined || raw.trim() === '' ? 3 : Number(raw)
	return Number.isFinite(days) && days >= 0 ? days : 3
}

type Child = { id: string; title?: string; updatedAt?: string; origin?: { kind?: string; sourceThreadID?: string } }
type Block = { type?: string; name?: string; input?: { command?: unknown; path?: unknown } }
type Transcript = { messages?: { role?: string; content?: Block[] }[] }

const writeTools = new Set(['edit_file', 'create_file', 'apply_patch', 'undo_edit', 'Task', 'subagent'])
const gitWrite = /\bgit\b[^|;&\n]*\s(commit|stash|merge|rebase|cherry-pick|revert|am|apply|pull)(?![\w-])/
const fileEdit = /(^|[\s;&|(])(sed\s+-i|perl\s+-pi|patch)\s/
const scratch = (path: unknown) => typeof path === 'string' && /^\/(var\/)?tmp\//.test(path)

// A job may hold unpushed work if it edited files outside /tmp, delegated, or ran Git commands that create
// commits, stashes or applied patches. Amp cannot check Git for jobs that start outside a checkout.
export function changedFiles(transcript: Transcript) {
	for (const message of transcript.messages ?? []) {
		if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue
			if (writeTools.has(String(block.name)) && !scratch(block.input?.path)) return true
			const command = block.name === 'shell_command' && typeof block.input?.command === 'string' ? block.input.command : ''
			if ((gitWrite.test(command) || fileEdit.test(command)) && !scratch(/^\s*cd\s+(\S+)/.exec(command)?.[1])) return true
		}
	}
	return false
}

// The origin marks the threads this bot started. Threads a person or another thread nested under the bot have a
// different origin, so they are left alone. Amp's parent: filter lists only nested children, so a top-level job is
// found by its label instead.
async function children(tools: PluginTools, bot: string, query: string) {
	const found: Child[] = []
	let cursor: string | undefined
	do {
		const page = await tools.call('amp.find_thread', { query, limit: 100, ...(cursor ? { cursor } : {}) }) as { threads?: Child[]; hasMore?: boolean; nextCursor?: string }
		found.push(...(page?.threads ?? []).filter(t => t.origin?.kind === 'thread' && t.origin.sourceThreadID === bot))
		cursor = page?.hasMore ? page.nextCursor : undefined
	} while (cursor)
	return found
}

export type JobCheck = { kept?: boolean; refusedAt?: number }

export async function tidyJobs(tools: PluginTools, bot: string, options: {
	openTask: (thread: string) => boolean
	// A bot this bot created through bot_roster is a top-level thread it started too. It keeps its label.
	isBot: (job: Child) => boolean
	transcript: (thread: string) => Promise<Transcript>
	memory: Map<string, JobCheck>
	now?: number
	archive?: boolean
}) {
	const result = { unlabeled: [] as string[], archived: [] as string[], kept: [] as string[], refused: [] as { id: string; title: string; reason: string }[] }
	for (const job of await children(tools, bot, 'label:bot archived:false')) {
		if (options.isBot(job)) continue
		await tools.call('amp.update_thread', { thread: job.id, labels: { remove: ['bot'] } })
		result.unlabeled.push(job.id)
	}
	const days = archiveDays()
	if (!options.archive || days === 0) return result
	const now = options.now ?? Date.now()
	const period = days * 86_400_000
	for (const job of await children(tools, bot, `parent:${bot} archived:false pinned:false`)) {
		const seen = options.memory.get(job.id)
		if (seen?.kept || (seen?.refusedAt && now - seen.refusedAt < period)) continue
		if (!job.updatedAt || now - Date.parse(job.updatedAt) < period || options.openTask(job.id)) continue
		const status = await tools.call('amp.get_thread_status', { thread: job.id }) as {
			agentState?: { state?: string }; awaitingUserInput?: unknown; metadata?: { archived?: boolean; pinned?: boolean; viewerOwnsThread?: boolean }
		}
		if (status?.agentState?.state !== 'idle' || status.awaitingUserInput || status.metadata?.archived !== false ||
			status.metadata.pinned || status.metadata.viewerOwnsThread !== true) continue
		const changed = await options.transcript(job.id).then(changedFiles, () => null)
		if (changed !== false) {
			if (changed) options.memory.set(job.id, { kept: true })
			result.kept.push(job.id)
			continue
		}
		try {
			// Never stop a turn. Amp refuses jobs it cannot check, such as "cannot verify Git changes".
			await tools.call('amp.update_thread', { thread: job.id, archived: true })
			result.archived.push(job.id)
		} catch (error) {
			options.memory.set(job.id, { refusedAt: now })
			result.refused.push({ id: job.id, title: job.title ?? job.id, reason: error instanceof Error ? error.message : String(error) })
		}
	}
	return result
}

export function refusalNotice(refused: { id: string; title: string; reason: string }[]) {
	const lines = refused.map(job => `- "${job.title}" (${job.id}): ${job.reason}`)
	return `Amp refused to archive these finished helper jobs:\n${lines.join('\n')}\nTell the owner which jobs could not be archived and why. Do not retry or change them. The plugin tries again after another archive period.`
}
