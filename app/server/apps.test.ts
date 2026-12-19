import { expect, test } from 'bun:test'
import { plugins, servers, skills } from './apps.ts'

// The page is reachable from the phone, so the account behind a connection must never reach it.
test('connectors pass on status and counts, never account labels, and only Amp reconnect links', () => {
	const raw = { servers: [
		{ id: 'a', name: 'Linear', url: 'https://mcp.linear.app/mcp', authType: 'oauth', enabled: true, connected: true, connectionExpiresAt: null, lastCheckAt: null,
			lastCheckResult: { status: 'ok', toolCount: 81 }, connectionAccountLabel: 'owner@example.com', connectionScopes: ['read'], headers: [{ name: 'x-key' }],
			oauthConnectionURL: 'https://ampcode.com/auth/mcp/a/oauth' },
		{ id: 'b', name: 'Other', url: 'https://mcp.other.dev/mcp', authType: 'oauth', enabled: true, connected: false, connectionExpiresAt: null, lastCheckAt: null,
			oauthConnectionURL: 'https://evil.example/auth' },
	] }
	const list = servers(JSON.stringify(raw))
	expect(JSON.stringify(list)).not.toContain('example.com')
	expect(JSON.stringify(list)).not.toContain('x-key')
	expect(list.map(s => [s.host, s.tools, s.reconnect])).toEqual([['mcp.linear.app', 81, 'https://ampcode.com/auth/mcp/a/oauth'], ['mcp.other.dev', 0, null]])
})

test('plugin skills and checked-out packs join their plugin; Amp skills and the owner skills are listed apart', () => {
	const found = plugins('✓ pstack (User Plugins) active\n  events: agent.start\n  command: pstack: Run skill…\n✓ subagent (User Plugins) active\n  tool: subagent\n')
	const rest = skills(JSON.stringify({ skills: [
		{ name: 'pstack:arena', description: 'Spawn candidates', source: 'plugin' },
		{ name: 'browser-use', description: 'Use websites', source: 'global-official' },
		{ name: 'html-artifacts', description: 'HTML pages', source: 'global-user' },
		// A checkout of the pstack pack in the owner's skills folder belongs to the pstack plugin, once per name.
		{ name: 'arena', description: 'Spawn candidates', source: 'user-agents', baseDir: 'file:///home/u/.agents/skills/pstack/skills/arena' },
		{ name: 'why', description: 'Design rationale', source: 'user-agents', baseDir: 'file:///home/u/.agents/skills/pstack/skills/why' },
		{ name: 'babysit-pr', description: 'Watch a PR', source: 'user-agents', baseDir: 'file:///home/u/.agents/skills/babysit-pr' },
		{ name: 'lint', description: 'Lint pack', source: 'user-agents', baseDir: 'file:///home/u/.agents/skills/other-pack/skills/lint' },
	] }), found)
	expect(found.map(p => [p.name, p.tools, p.commands, p.skills.map(k => k.name)])).toEqual([['pstack', [], ['pstack: Run skill…'], ['arena', 'why']], ['subagent', ['subagent'], [], []]])
	expect([rest.official.map(k => k.name), rest.mine.map(k => k.name)]).toEqual([['browser-use'], ['html-artifacts', 'babysit-pr', 'lint']])
})
