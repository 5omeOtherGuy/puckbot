// Connect apps: the owner's remote MCP servers, Amp plugins and skills, which every bot uses,
// read with the same Amp CLI as the rest of the server. Nothing here passes on account labels,
// headers, file paths or credentials; Reconnect is Amp's own page, opened in the owner's browser.

export type Server = {
	id: string; name: string; host: string; auth: string; enabled: boolean; connected: boolean
	expires: string | null; status: string; tools: number; checked: string | null; reconnect: string | null; tool: string[]
}
export type Skill = { name: string; description: string }
export type Plugin = { name: string; source: string; state: string; tools: string[]; commands: string[]; events: string[]; skills: Skill[] }
// official: the skills Amp itself ships; mine: the owner's own skills outside plugins.
export type Apps = { servers: Server[]; plugins: Plugin[]; official: Skill[]; mine: Skill[]; error: string; read: string }
// writes: null when the server doesn't say whether the tool only reads.
export type Tool = { name: string; title: string; description: string; writes: boolean | null }

type Raw = {
	id: string; name: string; url: string; authType: string; enabled: boolean; connected: boolean; connectionExpiresAt: string | null
	lastCheckAt: string | null; lastCheckResult?: { status?: string; toolCount?: number }; oauthConnectionURL?: string | null; toolNamePreview?: string[]
}

export function servers(json: string): Server[] {
	return ((JSON.parse(json) as { servers?: Raw[] }).servers ?? []).map(s => ({
		id: s.id, name: s.name, host: new URL(s.url).host, auth: s.authType, enabled: s.enabled, connected: s.connected,
		expires: s.connectionExpiresAt, status: s.lastCheckResult?.status ?? 'unknown', tools: s.lastCheckResult?.toolCount ?? 0, checked: s.lastCheckAt,
		// Only Amp's own connect page, never another address.
		reconnect: s.oauthConnectionURL?.startsWith('https://ampcode.com/auth/mcp/') ? s.oauthConnectionURL : null,
		tool: s.toolNamePreview ?? [],
	}))
}

// `amp plugins list` prints "✓ name (Source) active" per plugin, then indented
// "tool: x", "command: x" and "events: a, b" lines.
export function plugins(text: string): Plugin[] {
	const list: Plugin[] = []
	for (const line of text.split('\n')) {
		const head = /^\S*\s*([\w.-]+) \(([^)]+)\) (.+)$/.exec(line)
		if (head && !line.startsWith(' ')) {
			list.push({ name: head[1], source: head[2], state: head[3].trim(), tools: [], commands: [], events: [], skills: [] })
			continue
		}
		const item = /^\s+(tool|command|events): (.+)$/.exec(line)
		const last = list.at(-1)
		if (!item || !last) continue
		if (item[1] === 'tool') last.tools.push(item[2])
		else if (item[1] === 'command') last.commands.push(item[2])
		else last.events.push(...item[2].split(', '))
	}
	return list
}

// `amp skill list --json`: plugin skills are named "plugin:skill" and join their plugin. A skill
// pack checked out in a skills folder (`.../skills/pstack/skills/arena`) lists each skill as the
// owner's own; when a plugin has the pack's name, those skills join that plugin instead.
export function skills(json: string, list: Plugin[]) {
	const rows = (JSON.parse(json) as { skills?: { name: string; description?: string; source?: string; baseDir?: string }[] }).skills ?? []
	const mine: Skill[] = []
	const official: Skill[] = []
	const join = (plugin: Plugin, skill: Skill) => { if (!plugin.skills.some(k => k.name === skill.name)) plugin.skills.push(skill) }
	for (const row of rows) {
		const skill = { name: row.name, description: row.description ?? '' }
		const [plugin, name] = row.name.includes(':') ? row.name.split(/:(.*)/) : ['', '']
		const owner = row.source === 'plugin' && list.find(p => p.name === plugin)
		const pack = /\/skills\/([^/]+)\/skills\/[^/]+\/?$/.exec(row.baseDir ?? '')?.[1]
		const packOwner = row.source !== 'plugin' && row.source !== 'global-official' && list.find(p => p.name === pack)
		if (owner) join(owner, { ...skill, name })
		else if (packOwner) join(packOwner, skill)
		else if (row.source === 'global-official') official.push(skill)
		else if (row.source !== 'plugin') mine.push(skill)
	}
	return { official, mine }
}

// One page of `amp mcp remote --personal tools <id> --json`; MCP marks tools that only read.
export function tools(json: string) {
	const page = JSON.parse(json) as { total?: number; tools?: { name: string; title?: string; description?: string; annotations?: { readOnlyHint?: boolean } }[] }
	return {
		total: page.total ?? 0,
		tools: (page.tools ?? []).map(t => ({ name: t.name, title: t.title ?? t.name, description: (t.description ?? '').split('\n')[0].slice(0, 200), writes: typeof t.annotations?.readOnlyHint === 'boolean' ? !t.annotations.readOnlyHint : null })),
	}
}
