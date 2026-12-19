import { expect, test } from 'bun:test'
import { parse } from './history.ts'
import type { Raw } from './threads.ts'

// Shapes from real bot threads: bots call bot_routine from code_exec scripts, and the
// result is the script's text with the routine records nested inside as JSON.
test('a routine a bot creates from a script shows once, by name, and a refused create shows nothing', () => {
	const at = '2026-12-18T22:03:56.245Z'
	const created = Date.parse(at) + 900
	const call = (id: string, code: string): Raw => ({ messageID: `M-${id}`, role: 'assistant', createdAt: at, state: { type: 'complete' }, content: [{ type: 'tool_use', id, name: 'code_exec', input: { code } }] })
	const result = (id: string, value: unknown): Raw => ({ messageID: `M-r${id}`, role: 'user', createdAt: at, content: [{ type: 'tool_result', toolUseID: id, run: { status: 'done', result: JSON.stringify(value) } }] })
	const record = (id: string, name: string, born: number | null) => ({ id, name, prompt: 'Count.', state: 'paused', version: 1, created: born })
	const raws = [
		// The name is a variable, and the script also lists an older routine at version 1.
		call('TU-1', "const name = 'Morning digest'\nconst made = await bot_routine({ action: 'create', name, schedule: '0 9 * * 1-5' })\ntext(JSON.stringify({ made, all: await bot_routine({ action: 'list' }) }))"),
		result('TU-1', { made: record('morning-digest', 'Morning digest', created), all: [record('old-one', 'Old one', created - 86_400_000), record('morning-digest', 'Morning digest', created)] }),
		call('TU-2', "try { await bot_routine({ action: 'create', name: 'Too often', schedule: '* * * * *' }) } catch (e) { text(e.message) }"),
		result('TU-2', 'Error: Runs must be at least five minutes apart.'),
	]
	const lines = parse(raws, 'T-self', []).filter(m => m.kind === 'routine').map(m => m.text)
	expect(lines).toEqual(['Morning digest'])
})
