import { expect, test } from 'bun:test'
import { answered, messageID, type AgentState, type Raw } from './threads.ts'

// A retried job must post the same message: the ID is Amp's idempotency key.
test('one job always gets the same valid message ID, and another job a different one', () => {
	const id = messageID('T-1:job-1')
	expect(id).toMatch(/^M-PuckBot[0-9A-Za-z]{15}$/)
	expect(messageID('T-1:job-1')).toBe(id)
	expect(messageID('T-1:job-2')).not.toBe(id)
})

// agentState trails the agent by about 10 s, so an idle state from before the message proves nothing.
test('a reply counts as finished only after an assistant message without a tool call and a newer idle state or a later message', () => {
	const sent: Raw = { messageID: 'M-s', role: 'user', createdAt: '2026-12-19T10:00:00Z', content: [{ type: 'text', text: 'hi' }] }
	const toolCall: Raw = { messageID: 'M-a', role: 'assistant', createdAt: '2026-12-19T10:00:05Z', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'TU-1' }] }
	const result: Raw = { messageID: 'M-r', role: 'user', createdAt: '2026-12-19T10:00:06Z', content: [{ type: 'tool_result', toolUseID: 'TU-1' }] }
	const reply: Raw = { messageID: 'M-b', role: 'assistant', createdAt: '2026-12-19T10:00:10Z', content: [{ type: 'text', text: 'yo' }] }
	// Reported idle after the message was sent but before the reply started: still the previous turn.
	const stale: AgentState = { state: 'idle', updatedAt: '2026-12-19T10:00:02Z' }
	const fresh: AgentState = { state: 'idle', updatedAt: '2026-12-19T10:00:20Z' }
	expect(answered([sent], 0, fresh)).toBe(false)
	expect(answered([sent, toolCall], 0, fresh)).toBe(false)
	expect(answered([sent, toolCall, result], 0, fresh)).toBe(false)
	expect(answered([sent, toolCall, result, reply], 0, stale)).toBe(false)
	expect(answered([sent, toolCall, result, reply], 0, fresh)).toBe(true)
	expect(answered([sent, reply, { ...sent, messageID: 'M-n' }], 0, stale)).toBe(true)
})
