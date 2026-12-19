// Amp's HTTP Threads API (https://ampcode.com/api/external) with the owner's personal access token
// in AMP_THREADS_TOKEN, scoped to amp.api:threads:write, threads.meta:read and threads.contents:read.
// The token stays in this process: it is never logged, stored or sent to the page.
const base = 'https://ampcode.com/api/v2'
const token = process.env.AMP_THREADS_TOKEN ?? ''

export type AgentState = { state: 'working' | 'idle' | 'awaiting_approval' | 'error'; updatedAt: string }
export type Metadata = {
	id: string; title?: string; updatedAt: string; projectID?: string; archived?: boolean; pinned?: boolean; labels?: string[]
	agentState?: AgentState; stats?: { messageCount: number }
}
// Amp documents only messageID, messageVersion, createdAt and authorUserID as stable. Content blocks match
// `amp threads export`. Messages don't say which thread, schedule or plugin sent them (history.ts reads
// that from the text) and have no finished state; authorUserID marks the messages a person wrote.
export type Raw = { messageID: string; role: 'user' | 'assistant'; createdAt?: string; content: Block[]; authorUserID?: string }
export type Block = { type: string; text?: string; name?: string; input?: unknown; id?: string; toolUseID?: string; run?: { status?: string; result?: unknown } }

export class ApiError extends Error {
	constructor(readonly status: number, message: string) {
		super(message)
	}
}

// Retries network failures, 429 and 5xx with backoff. Only requests that are safe to repeat set retry:
// reads, and posts that carry their own messageID.
async function call<T>(method: string, path: string, body?: unknown, retry = method === 'GET'): Promise<T> {
	if (!token) throw new ApiError(0, 'AMP_THREADS_TOKEN is not set')
	for (let attempt = 1; ; attempt++) {
		let status = 0
		let detail = ''
		let wait = 0
		try {
			const response = await fetch(`${base}${path}`, {
				method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
				headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			})
			const text = await response.text()
			if (response.ok) return (text ? JSON.parse(text) : {}) as T
			status = response.status
			detail = text
			wait = Number(response.headers.get('retry-after')) * 1000 || 0
		} catch (error) {
			detail = String(error instanceof Error ? error.message : error)
		}
		if (!retry || !(status === 0 || status === 429 || status >= 500) || attempt >= 4) {
			throw new ApiError(status, `${method} ${path.split('?')[0]} ${status || 'failed'}: ${detail.slice(0, 200)}`)
		}
		await Bun.sleep(Math.min(wait || 1000 * 2 ** attempt, 30_000))
	}
}

export const metadata = (thread: string) => call<Metadata>('GET', `/threads/${thread}/metadata`)

// What the token may do. Amp returns the owner's user ID and the token's scopes, and no name or email.
export const actor = () => call<{ actor: { type: string; scopes: string[] } }>('GET', '/actor')

// Amp queues the message behind a running turn. The same messageID never adds a second message,
// so a timed-out post is retried with it.
export const post = (thread: string, message: string, messageID: string) =>
	call<unknown>('POST', `/threads/${thread}/messages`, { message, messageID }, true)

// Pins a thread. Needs amp.api:threads.meta:write.
export const pin = (thread: string) => call<unknown>('PATCH', `/experimental/threads/${thread}`, { pinned: true }, true)

// Not idempotent: a retry after a timeout could start a second thread, so this never retries.
export const create = (body: { project: string; title: string; labels: string[]; visibility: 'private'; message: string }) =>
	call<{ thread: { id: string; url: string } }>('POST', '/threads', body)

// A stable message ID for a PuckBot job, so every retry of one job posts the same message. Amp doesn't
// mark messages posted with a token as the owner's, so the IDs start with OWN_POST to show that they are.
export const OWN_POST = 'M-PuckBot'
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export function messageID(key: string) {
	let n = BigInt(`0x${new Bun.CryptoHasher('sha256').update(key).digest('hex')}`)
	let id = OWN_POST
	while (id.length < 24) {
		id += alphabet[Number(n % 62n)]
		n /= 62n
	}
	return id
}

// A thread's messages, oldest first. After the first full read, each read starts at the page that held
// the newest messages and replaces messages by ID, so a reply that is still being written gets updated.
export class Messages {
	raws: Raw[] = []
	private cursor?: string

	constructor(readonly thread: string) {}

	async read() {
		const index = new Map(this.raws.map((raw, i) => [raw.messageID, i]))
		let cursor = this.cursor
		for (;;) {
			const page = await call<{ messages: Raw[]; nextCursor?: string }>('GET', `/threads/${this.thread}/messages?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
			if (!page.messages.length) break
			for (const raw of page.messages) {
				const at = index.get(raw.messageID)
				if (at === undefined) index.set(raw.messageID, this.raws.push(raw) - 1)
				else this.raws[at] = raw
			}
			this.cursor = cursor
			if (!page.nextCursor) break
			cursor = page.nextCursor
		}
		return this.raws
	}
}

// What followed the message at `index`, up to the next message with text: tool results and the
// assistant's turn. `followed` says another message came after it.
function replyTo(raws: Raw[], index: number) {
	const after = raws.slice(index + 1)
	const next = after.findIndex(raw => raw.role === 'user' && raw.content.some(block => block.type === 'text'))
	return { reply: next < 0 ? after : after.slice(0, next), followed: next >= 0 }
}

// Whether the turn that answers the message at `index` is over: the reply ends in an assistant message
// that calls no tool, and either another message followed it or Amp reported the agent idle after that
// message started. agentState trails the agent by about 10 seconds, so an older state proves nothing.
export function answered(raws: Raw[], index: number, agent?: AgentState) {
	const { reply, followed } = replyTo(raws, index)
	const last = reply.at(-1)
	if (last?.role !== 'assistant' || last.content.some(block => block.type === 'tool_use')) return false
	return followed || (agent?.state === 'idle' && Date.parse(agent.updatedAt) >= Date.parse(last.createdAt ?? ''))
}

// Waits for the turn that answers the message at `find(raws)`, calling onReply with the reply's assistant
// messages that are finished, because another message followed them or the turn is over. Throws when the agent stops on an error or after `limit` ms.
export async function waitForReply(messages: Messages, find: (raws: Raw[]) => number, onReply: (reply: Raw[]) => void, limit = 30 * 60_000) {
	const deadline = Date.now() + limit
	for (;;) {
		await Bun.sleep(2_000)
		const [meta, raws] = await Promise.all([metadata(messages.thread), messages.read()])
		const index = find(raws)
		if (index >= 0) {
			const done = answered(raws, index, meta.agentState)
			const { reply } = replyTo(raws, index)
			onReply(reply.filter((raw, i) => raw.role === 'assistant' && (done || i < reply.length - 1)))
			if (done) return meta
			const agent = meta.agentState
			if (agent?.state === 'error' && Date.parse(agent.updatedAt) >= Date.parse(raws[index].createdAt ?? '')) {
				throw new Error('The bot stopped on an error. Amp may retry it; check the thread in Amp.')
			}
		}
		if (Date.now() > deadline) throw new Error('No reply yet. Check the thread in Amp.')
	}
}
