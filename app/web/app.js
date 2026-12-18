// PuckBot shell: bots, history and live replies come from the PuckBot server on this computer.
const $ = id => document.getElementById(id)
const state = { open: HOME, details: false, query: '', pick: 0 }
let bots = []
const bot = id => bots.find(b => b.id === id)
// Per bot: history from the server, plus the sends it doesn't contain yet.
const chats = {}
// decided: cards answered on this page, with the result. cardNodes: each card's element, kept across redraws.
const chatFor = id => chats[id] ??= { jobs: new Map(), decided: new Map(), cardNodes: new Map() }
const seen = JSON.parse(localStorage.puckbotSeen || '{}')
const unread = b => b.replies > (seen[b.id] ?? b.replies)
function markSeen(b, replies = b.replies) { seen[b.id] = replies; localStorage.puckbotSeen = JSON.stringify(seen) }

function puck(b, cls = '') {
	const img = document.createElement('img')
	img.className = `puck ${cls}`
	img.src = `${PUCK_BASE}${PUCKS[puckFor(b)]}.webp`
	img.alt = ''
	return img
}

function el(tag, props = {}, ...children) {
	const node = Object.assign(document.createElement(tag), props)
	node.append(...children.filter(Boolean))
	return node
}

// A small Markdown renderer for bot replies. Everything is escaped first; links must be http(s).
function md(source) {
	const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
	const inline = s => s.split(/(`[^`]+`)/).map((part, i) => i % 2 ? `<code>${esc(part.slice(1, -1))}</code>` : esc(part)
		.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
		.replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,:;!?]|$)/g, '$1<i>$2</i>')
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)(?: &quot;amp-portal&quot;)?\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')).join('')
	const out = []
	const lines = source.split('\n')
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]
		const fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
		if (fence) {
			const code = []
			for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) code.push(lines[i])
			out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
		} else if (/^\s*\|/.test(line)) {
			const rows = []
			for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim())
			i--
			out.push(`<pre class="table">${esc(rows.join('\n'))}</pre>`)
		} else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
			const ordered = /^\s*\d+\./.test(line)
			const items = []
			for (; i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) items.push(`<li>${inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''))}</li>`)
			i--
			out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`)
		} else if (/^#{1,6}\s/.test(line)) {
			out.push(`<p><b>${inline(line.replace(/^#+\s*/, ''))}</b></p>`)
		} else if (line.trim()) {
			const para = [line]
			while (i + 1 < lines.length && lines[i + 1].trim() && !/^\s*(`{3,}|~{3,}|\||[-*]\s|\d+\.\s|#{1,6}\s)/.test(lines[i + 1])) para.push(lines[++i])
			out.push(`<p>${para.map(inline).join('<br>')}</p>`)
		}
	}
	const node = document.createElement('div')
	node.className = 'md'
	node.innerHTML = out.join('')
	return node
}

function renderSidebar() {
	const home = bot(HOME) ?? bots[0]
	$('home').hidden = !home
	if (!home) return void $('roster').replaceChildren()
	$('home').replaceChildren(puck(home), home.name)
	$('home').toggleAttribute('aria-current', state.open === home.id)
	$('home').onclick = () => select(home.id)
	$('home').oncontextmenu = e => menu(e, home)
	const rows = bots.filter(b => b !== home).map(b => {
		const row = el('button', { className: 'row', onclick: () => select(b.id), oncontextmenu: e => menu(e, b) },
			puck(b), el('div', {}, el('b', { textContent: b.name }), el('span', { textContent: b.preview.split('\n')[0].replace(/[*`#]/g, '') })),
			(unread(b) || b.cards) && state.open !== b.id ? el('i', { className: 'dot', ariaLabel: b.cards ? 'Needs your decision' : 'Unread' }) : null)
		row.toggleAttribute('aria-current', state.open === b.id)
		return el('li', {}, row)
	})
	rows.push(el('li', {}, el('div', { className: 'hidden-head' }, el('span', { textContent: 'Hidden Bots' }), el('span', { textContent: '0' }))))
	$('roster').replaceChildren(...rows)
}

// The thread's name for "Message from" lines, with a Puck when it is one of the bots.
function sender(thread, names) {
	const peer = bots.find(b => b.thread === thread)
	return peer ? [puck(peer, 'mini'), peer.name] : [names[thread] ?? 'another thread']
}
function bubble(m, b, names = {}) {
	if (m.kind === 'me') return [el('li', { className: 'bubble me', textContent: m.text })]
	if (m.kind === 'wake' || m.kind === 'closed') return [el('li', { className: 'line', textContent: m.text })]
	if (m.kind === 'from' || m.kind === 'to') return [el('li', { className: 'line' },
		el('button', { className: 'link', onclick: () => openConversation(b, m.thread) }, m.kind === 'from' ? 'Message from ' : 'Messaged ', ...sender(m.thread, names)))]
	return [el('li', { className: 'bubble' }, md(m.text))]
}

// Owner desk cards: drafts, approvals and questions the coordinator holds for this bot.
const cardKey = item => `${item.kind}:${item.id}`
function cardTitle(item) {
	if (item.kind === 'draft') return item.service === 'slack' ? 'Slack reply' : `Email to ${item.destination}`
	if (item.kind === 'calendar') return `Add to ${item.calls[0].calendar}`
	if (item.kind === 'approval') return item.tool
	if (item.kind === 'choice') return item.prompt
	if (item.kind === 'connect') return 'Email connection check'
	if (item.kind === 'unavailable') return `Draft from ${item.sender}`
	return 'Delivery check'
}
function cardNode(b, chat, item) {
	const key = cardKey(item)
	if (chat.cardNodes.has(key)) return chat.cardNodes.get(key)
	const node = el('li', { className: 'card' })
	const actions = el('div', { className: 'actions' })
	const error = el('p', { className: 'error', role: 'alert' })
	const field = (label, input) => { node.append(el('label', {}, el('span', { textContent: label }), input)); return input }
	const facts = pairs => node.append(el('dl', {}, ...pairs.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: typeof v === 'string' ? v : JSON.stringify(v) })])))
	const button = (label, payload, style = '') => actions.append(el('button', { className: style, textContent: label, onclick: () => decide(b, chat, item, node, payload()) }))
	const p = text => node.append(el('p', { textContent: text }))
	node.append(el('h3', { textContent: item.kind === 'draft' ? (item.service === 'slack' ? 'Send this Slack reply?' : 'Send this email?') : cardTitle(item) }))
	switch (item.kind) {
		case 'draft': {
			const slack = item.service === 'slack'
			facts([['From', item.sender], [slack ? 'Thread' : 'To', item.destination], ['File', item.attachment]])
			const subject = slack ? null : field('Subject', el('input', { value: item.subject, maxLength: 512 }))
			const body = field('Message', el('textarea', { value: item.body, maxLength: slack ? 4000 : 12000, rows: Math.min(10, item.body.split('\n').length + 1) }))
			let remember
			if (!slack && !item.attachment) {
				remember = el('input', { type: 'checkbox' })
				node.append(el('label', { className: 'check' }, remember, el('span', { textContent: `Don't ask again when I ask ${b.name} for mail from ${item.sender} to ${item.destination}. Drafts the bot starts still come here.` })))
			}
			button('Discard', () => ({ action: 'discard' }), 'danger')
			button(slack ? 'Reply in thread' : 'Send', () => ({ action: 'send', subject: subject?.value ?? '', body: body.value, remember: !!remember?.checked }), 'go')
			break
		}
		case 'approval':
			for (const call of item.calls) facts(Object.entries(call).map(([k, v]) => [k[0].toUpperCase() + k.slice(1), v]))
			button('Decline', () => ({ action: 'deny', tool: item.tool }), 'danger')
			if (item.calls.length === 1) button('Always allow', () => ({ action: 'remember', tool: item.tool }))
			button('Allow once', () => ({ action: 'allow', tool: item.tool }), 'go')
			if (item.calls.length === 1) p('Always allow saves a rule for this exact target, and only for requests you make.')
			break
		case 'calendar': {
			p('No invitations go out. This request expires after 20 minutes.')
			const edits = item.calls.map(call => {
				const range = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).formatRange(new Date(call.start), new Date(call.end))
				node.append(el('strong', { textContent: `${range} UTC` }))
				return { title: field('Title', el('input', { value: call.title, maxLength: 256 })), notes: field('Notes', el('textarea', { value: call.notes, maxLength: 2000 })) }
			})
			button('Decline', () => ({ action: 'deny', tool: item.tool }), 'danger')
			button(edits.length === 1 ? 'Save event' : `Save ${edits.length} events`, () => ({ action: 'save_calendar', edits: edits.map(e => ({ title: e.title.value, notes: e.notes.value })) }), 'go')
			break
		}
		case 'choice':
			button('Skip', () => ({ action: 'choice', choice: 'skipped' }), 'danger')
			for (const choice of item.options) button(choice, () => ({ action: 'choice', choice }))
			break
		case 'connect': {
			const accounts = Object.entries(item.options)
			p(accounts.length > 1 ? 'Pick the account to check. No email is sent.' : `Check that ${accounts[0][1]} can sign in. No email is sent.`)
			for (const [choice, sender] of accounts) button(accounts.length > 1 ? sender : 'Check connection', () => ({ action: 'connect', choice }), accounts.length > 1 ? '' : 'go')
			break
		}
		case 'unavailable':
			p(`Reconnect ${item.sender} before this can be sent.`)
			button('Discard', () => ({ action: 'discard' }), 'danger')
			break
		case 'unconfirmed':
			p(`Check ${item.sender} for request ${item.id}. ${b.name} won't send it again.`)
			break
	}
	node.append(actions, error)
	chat.cardNodes.set(key, node)
	return node
}
// The server forwards the decision to the desk once and never retries it.
async function decide(b, chat, item, node, payload) {
	const controls = node.querySelectorAll('button,input,textarea')
	controls.forEach(c => { c.disabled = true })
	const error = node.querySelector('.error')
	error.textContent = ''
	try {
		const response = await fetch(`/api/${b.id}/cards`, {
			method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ id: item.id, ...payload }),
		})
		const result = await response.json()
		if (!response.ok) {
			error.textContent = result
			controls.forEach(c => { c.disabled = false })
			return
		}
		chat.decided.set(cardKey(item), result)
		node.classList.add('done')
		node.querySelector('.actions').replaceChildren(el('span', { textContent: result }))
	} catch {
		error.textContent = 'Connection lost. Reload to check the result before trying again.'
		controls.forEach(c => { c.disabled = false })
	}
	if (b.id === state.open) renderChat()
}

function renderChat() {
	const b = bot(state.open)
	$('composer').hidden = !b
	$('pill').disabled = !b
	// With no bots, phones show the welcome screen in place of the empty list.
	if (!b) { document.body.classList.add('open'); return void welcome() }
	document.documentElement.style.setProperty('--bot', settings.accent === 'black' ? 'light-dark(#1c1c1c, #f5f5f5)' : ACCENTS[puckFor(b)])
	$('pill').replaceChildren(puck(b), b.name)
	$('input').placeholder = `Message ${b.name}`
	const chat = chats[b.id]
	const scroll = $('scroll')
	const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80
	if (!chat?.loaded) {
		$('messages').replaceChildren(el('li', { className: 'line thinking', textContent: 'Loading history' }))
		return
	}
	// Cards closed before this page opened, or elsewhere, are one grey line at the time they closed.
	const timeline = [...chat.messages]
	for (const c of chat.closed ?? []) {
		if (chat.decided.has(cardKey(c.card))) continue
		const i = timeline.findIndex(m => m.at > c.at)
		timeline.splice(i < 0 ? timeline.length : i, 0, { kind: 'closed', text: `${cardTitle(c.card)} · ${c.result}`, at: c.at })
	}
	const items = timeline.flatMap(m => bubble(m, b, chat.names))
	for (const job of chat.jobs.values()) {
		if (job.edit) {
			items.push(el('li', { className: `line${job.error ? ' error' : job.state === 'done' ? '' : ' thinking'}`,
				textContent: job.error ? `Couldn't change the profile: ${job.error}` : job.state === 'done' ? 'Profile changed in PuckBot' : `${b.name} is saving a profile change` }))
			continue
		}
		items.push(...bubble({ kind: 'me', text: job.text }, b))
		for (const text of job.blocks) items.push(...bubble({ kind: 'bot', text }, b))
		if (job.error) items.push(el('li', { className: 'line error', textContent: `Couldn't send: ${job.error}` }))
		else if (job.state === 'queued') items.push(el('li', { className: 'line', textContent: `Waiting for ${b.name} to finish the last message` }))
		else if (job.state === 'thinking') items.push(el('li', { className: 'line thinking', textContent: `${b.name} is thinking` }))
	}
	// A turn started from Amp, a routine or another bot.
	if (chat.working && ![...chat.jobs.values()].some(job => job.state !== 'done')) items.push(el('li', { className: 'line thinking', textContent: `${b.name} is thinking` }))
	// Cards decided here stay where they were, greyed out; open cards come last.
	for (const key of chat.decided.keys()) if (chat.cardNodes.has(key)) items.push(chat.cardNodes.get(key))
	for (const item of chat.cards ?? []) if (!chat.decided.has(cardKey(item))) items.push(cardNode(b, chat, item))
	// Card nodes are reused, so text typed into a card survives this redraw; keep its focus too.
	const focused = document.activeElement
	$('messages').replaceChildren(...items)
	if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true })
	if (atBottom || chat.jump) { scroll.scrollTop = scroll.scrollHeight; chat.jump = false }
}

// Details pane: the bot's profile, tasks, memory and library from its backup, plus the Puck picker.
const info = {}
async function loadDetails(id) {
	const response = await fetch(`/api/${id}/details`).catch(() => null)
	info[id] = { ...info[id], ...(response?.ok ? await response.json() : { error: 'The PuckBot server is not reachable.' }), loaded: true }
	if (state.details && state.open === id) renderDetails()
	if (!$('modal').hidden && tab === 'Bot' && state.open === id) renderSettings()
}
// The edit form is kept across redraws, so text typed into it survives live updates.
let editForm
function startEdit(b) {
	const d = info[b.id]?.details
	const name = el('input', { value: d?.name ?? b.name, maxLength: 80, ariaLabel: 'Name' })
	const title = el('input', { value: d?.title ?? '', maxLength: 80, ariaLabel: 'Label', placeholder: 'Label, for example Research' })
	const error = el('p', { className: 'error', role: 'alert' })
	editForm = el('form', { className: 'edit', onsubmit: async e => {
		e.preventDefault()
		const edit = {}
		if (name.value.trim() && name.value.trim() !== (d?.name ?? b.name)) edit.name = name.value.trim()
		if (title.value.trim() !== (d?.title ?? '')) edit.title = title.value.trim()
		if (!Object.keys(edit).length) { editForm = null; return renderDetails() }
		const response = await fetch(`/api/${b.id}/profile`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify(edit) }).catch(() => null)
		if (!response?.ok) { error.textContent = "Couldn't send the change. Check the name and try again."; return }
		info[b.id] = { ...info[b.id], saving: (await response.json()).id }
		editForm = null
		renderDetails()
	} },
		el('label', {}, el('span', { textContent: 'Name' }), name),
		el('label', {}, el('span', { textContent: 'Label' }), title),
		el('div', { className: 'actions' },
			el('button', { type: 'button', textContent: 'Cancel', onclick: () => { editForm = null; renderDetails() } }),
			el('button', { className: 'go', textContent: 'Save' })),
		el('p', { className: 'note', textContent: `${b.name} saves the change in a short turn and uses it from its next turn on.` }),
		error)
	editForm.dataset.bot = b.id
	renderDetails()
	name.focus()
}

function renderDetails() {
	const pane = $('details')
	pane.hidden = !state.details
	document.body.classList.toggle('info', state.details)
	if (!state.details) return
	const b = bot(state.open)
	const data = info[b.id]
	if (!data) loadDetails(b.id)
	const d = data?.details
	const current = puckFor(b)
	const tab = state.tab ?? 'Activity'
	const tabButton = name => el('button', { textContent: name, role: 'tab', ariaSelected: String(tab === name), onclick: () => { state.tab = name; renderDetails() } })
	const item = (title, sub, ...rest) => el('div', { className: 'item' }, el('div', {}, title, sub ? el('small', { textContent: sub }) : null), ...rest)
	const when = at => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
	const head = el('div', { className: 'profile' }, puck(b),
		el('h2', {}, b.name, el('button', { className: 'round edit-name', ariaLabel: 'Edit name and label', title: 'Edit name and label', disabled: !d || !!data?.saving, onclick: () => startEdit(b) }, svg('M4 20h4L19 9l-4-4L4 16z'))),
		d?.title ? el('span', { className: 'label', textContent: d.title }) : null,
		data?.saving ? el('span', { className: 'label thinking', textContent: `${b.name} is saving the change` }) : null,
		el('div', { className: 'tabs', role: 'tablist' }, tabButton('Activity'), tabButton('Library')))
	const sections = []
	if (editForm?.dataset.bot !== b.id) editForm = null
	if (editForm) sections.push(editForm)
	if (tab === 'Activity') {
		sections.push(el('h4', { textContent: 'Puck' }),
			el('div', { className: 'group pucks' }, ...Object.keys(PUCKS).map(id => {
				const option = el('button', { title: id, ariaLabel: id, onclick: () => { choosePuck(b, id); render() } }, puck({ puck: id }))
				option.setAttribute('aria-pressed', String(id === current))
				return option
			})))
		if (d) {
			sections.push(el('h4', { textContent: 'Tasks' }),
				el('div', { className: 'group' }, ...(d.tasks.length ? d.tasks.slice(0, 8).map(t => item(t.body, `${t.key} · ${t.status}`)) : [item('No open tasks')]),
					...(d.tasks.length > 8 ? [item(`${d.tasks.length - 8} more open`)] : []),
					...(d.done ? [item(`${d.done} done`, 'Completed or canceled')] : [])),
				el('h4', { textContent: 'Memory' }),
				el('div', { className: 'group' }, item(`${d.memory} ${d.memory === 1 ? 'note' : 'notes'}`, 'Change them by asking in chat'),
					...(d.contacts.length ? [item(d.contacts.join(', '), 'Linked bots')] : [])),
				el('h4', { textContent: 'Instructions' }),
				el('div', { className: 'group' }, el('details', { className: 'item instructions' }, el('summary', { textContent: d.instructions.split('\n')[0] }), el('p', { textContent: d.instructions }))))
		}
		sections.push(el('h4', { textContent: 'Thread' }),
			el('div', { className: 'group' }, item(b.thread, 'Copy conversation ID',
				el('button', { className: 'round', ariaLabel: 'Copy conversation ID', onclick: () => navigator.clipboard?.writeText(b.thread) }, svg('M8 8h12v12H8zM4 16V4h12')))))
	} else if (d) {
		sections.push(el('div', { className: 'group library' }, ...(d.library.length
			? d.library.map(e => item(e.name, `${e.kind === 'skill' ? 'Skill' : 'Page'} · ${e.description}`))
			: [item('Nothing in the library yet', 'Skills and pages the bot saves show here')])))
	}
	const note = !data?.loaded ? 'Loading from the backup'
		: !data.connected ? `Ask ${b.name} to connect a private project with bot_backup. Then use Add a bot → Use an existing bot thread instead to enter this thread ID and the backup URL.`
		: data.error && !d ? `Couldn't read the backup: ${data.error}`
		: `From the backup ${b.name} saved ${when(d.saved)}. Routines and the bot's computer show here once PuckBot can read them.`
	const focused = document.activeElement
	pane.replaceChildren(
		el('button', { className: 'round close', ariaLabel: 'Close details', onclick: toggleDetails }, svg('M6 6l12 12M18 6 6 18')),
		head, ...sections, el('p', { className: 'later', textContent: note }))
	if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true })
}

function svg(d) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
	node.setAttribute('viewBox', '0 0 24 24')
	node.innerHTML = `<path d="${d}"/>`
	return node
}

function render() { renderSidebar(); renderChat(); renderDetails() }

function select(id) {
	state.open = id
	$('convo').hidden = true
	if (chats[id]) chats[id].jump = true
	document.body.classList.add('open')
	connect(id)
	render()
	if (matchMedia('(min-width: 701px)').matches) $('input').focus()
}

// Everything this bot and another thread said to each other, like Grok Bot's bot-to-bot view.
async function openConversation(b, thread) {
	const sheet = $('convo')
	const head = el('header', {},
		el('button', { className: 'round', ariaLabel: 'Back to chat', onclick: () => { sheet.hidden = true } }, svg('m14 6-6 6 6 6')),
		el('div', { className: 'pill' }, puck(b), b.name, el('span', { className: 'muted', textContent: ' and ' }), ...sender(thread, chats[b.id]?.names ?? {})))
	const list = el('ol', {}, el('li', { className: 'line thinking', textContent: 'Loading' }))
	sheet.replaceChildren(head, el('div', { className: 'scroll' }, list))
	sheet.hidden = false
	const { entries } = await (await fetch(`/api/${b.id}/conversation?with=${encodeURIComponent(thread)}`)).json()
	// The same notice sent several times in a row shows once, with a count.
	const groups = []
	for (const entry of entries) {
		const last = groups.at(-1)
		if (last && last.thread === entry.thread && last.text === entry.text) last.count++
		else groups.push({ ...entry, count: 1 })
	}
	const when = at => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
	list.replaceChildren(...(groups.length ? groups : [{ empty: true }]).map(entry => entry.empty
		? el('li', { className: 'line', textContent: 'No messages between them yet' })
		: el('li', { className: 'entry' },
			el('div', { className: 'who' }, ...sender(entry.thread, { [entry.thread]: entry.name }),
				el('time', { textContent: entry.count > 1 ? `${when(entry.at)} · ${entry.count} times` : when(entry.at) })),
			el('div', { className: 'bubble' }, md(entry.text)))))
	sheet.querySelector('.scroll').scrollTop = 1e9
}

function toggleDetails() { if (bot(state.open)) { state.details = !state.details; renderDetails() } }

// The open bot's history and live events. Other bots refresh through the sidebar poll.
let source
async function load(id) {
	const response = await fetch(`/api/${id}/messages`)
	if (!response.ok) throw new Error(`history ${response.status}`)
	const { messages, through, working, names, cards, closed } = await response.json()
	const chat = chatFor(id)
	Object.assign(chat, { messages, working, names, cards, closed })
	for (const [key, job] of chat.jobs) if (job.doneAt && job.doneAt <= through) chat.jobs.delete(key)
	if (!chat.loaded) chat.jump = true
	chat.loaded = true
	chat.through = Math.max(chat.through ?? 0, through)
	return through
}
async function connect(id) {
	source?.close()
	if (!id) return
	const through = await load(id).catch(() => 0)
	if (id !== state.open) return
	render()
	source = new EventSource(`/api/${id}/events?since=${chats[id]?.through ?? through}`)
	source.onmessage = message => onEvent(id, JSON.parse(message.data))
}
function onEvent(id, e) {
	const chat = chatFor(id)
	if (e.type === 'history') return void load(id).then(render)
	if (e.type === 'details') {
		refreshBots().then(render).catch(() => {})
		if (info[id]) loadDetails(id)
		return
	}
	if (e.type === 'cards') {
		Object.assign(chat, { cards: e.cards, closed: e.closed })
		const b = bot(id)
		if (b) b.cards = e.cards.length
		return void render()
	}
	const job = chat.jobs.get(e.msg) ?? { text: '', blocks: [], tools: [], state: 'queued' }
	chat.jobs.set(e.msg, job)
	if (e.type === 'queued') Object.assign(job, { text: e.text, edit: e.edit })
	else if (e.type === 'thinking') job.state = 'thinking'
	else if (e.type === 'tool') job.tools.push(e.name)
	else if (e.type === 'block') job.blocks.push(e.text)
	else if (e.type === 'done') { job.state = 'done'; job.doneAt = e.seq }
	else if (e.type === 'error') { job.state = 'done'; job.error = e.error; job.doneAt = e.seq }
	if (job.edit && job.state === 'done' && info[id]?.saving) { info[id].saving = undefined; loadDetails(id) }
	if (id === state.open) renderChat()
}

async function send(text) {
	const id = state.open
	const response = await fetch(`/api/${id}/messages`, {
		method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ id: crypto.randomUUID(), text }),
	}).catch(error => ({ ok: false, statusText: String(error) }))
	const chat = chatFor(id)
	if (!response.ok) {
		chat.jobs.set(crypto.randomUUID(), { text, blocks: [], tools: [], state: 'done', error: response.statusText || 'the server refused it' })
		renderChat()
	}
	chat.jump = true
}

// Sidebar: names, previews and unread dots for every bot.
async function refreshBots() {
	const response = await fetch('/api/')
	state.release = response.headers.get('x-puckbot-version') ?? ''
	const list = await response.json()
	for (const b of list) {
		const known = bot(b.id)
		if (known) Object.assign(known, b)
		else bots.push(b)
		if (seen[b.id] === undefined) markSeen(b)
		if (!b.puck && PUCKS[earlierPucks[b.id]]) await choosePuck(bot(b.id), earlierPucks[b.id])
	}
	for (const id in earlierPucks) delete earlierPucks[id]
	delete localStorage.puckbotPucks
	if (!bot(state.open) && bots[0]) state.open = (bot(HOME) ?? bots[0]).id
	if (bot(state.open)) markSeen(bot(state.open))
	renderSidebar()
}

function menu(event, b) {
	event.preventDefault()
	const items = [
		['Pin', 'M12 17v5M8 3h8l-1 6 3 4H6l3-4z', null],
		['Move to new section', 'M4 6h6l2 2h8v10H4z', null],
		['Mark as unread', 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z', b.id === state.open ? null : () => markSeen(b, b.replies - 1)],
		['New window', 'M4 7h12v12H4zM8 3h12v12', null], '-',
		['Rename Bot', 'M4 20h4L19 9l-4-4L4 16z', null], '-',
		['Copy conversation ID', 'M8 8h12v12H8zM4 16V4h12', () => navigator.clipboard?.writeText(b.thread)], '-',
		['Hide from sidebar', 'M3 3l18 18M10.6 6.1A9 9 0 0 1 21 12a10 10 0 0 1-2.3 3M6.6 6.6A10 10 0 0 0 3 12a9 9 0 0 0 11.4 5.9', null],
		['Delete', 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', null, 'danger'],
	]
	showMenu(items, event.clientX, event.clientY)
}

// Items: '-' for a divider, ['sub', text] for a muted line, or [label, icon path, action, class].
function showMenu(items, x, y, above = false) {
	$('menu').replaceChildren(...items.map(item => item === '-' ? el('hr')
		: item[0] === 'sub' ? el('span', { className: 'sub', textContent: item[1] })
		: el('button', {
			className: item[3] || '', role: 'menuitem', disabled: !item[2],
			onclick: () => { closeMenu(); item[2](); render() },
		}, svg(item[1]), item[0])))
	$('menu').hidden = false
	const box = $('menu').getBoundingClientRect()
	$('menu').style.left = `${Math.min(x, innerWidth - box.width - 8)}px`
	$('menu').style.top = `${above ? Math.max(8, y - box.height - 8) : Math.min(y, innerHeight - box.height - 8)}px`
}

const project = 'https://github.com/5omeOtherGuy/puckbot'
const changelog = `${project}/blob/main/CHANGELOG.md`
// Account menu, in Grok Bot's order. Items PuckBot has no equivalent for stay visible but disabled.
function accountMenu(event) {
	event.stopPropagation()
	if (!$('menu').hidden) return closeMenu()
	const box = $('account').getBoundingClientRect()
	showMenu([
		['sub', 'Amp account · usage in Amp settings'],
		'-',
		['Get the iOS App', 'M8 3h8v18H8zM11 18h2', null],
		['Changelog', 'M6 4h12v16H6zM9 8h6M9 12h6M9 16h4', () => window.open(changelog, '_blank', 'noopener,noreferrer')],
		['Keyboard shortcuts', 'M3 7h18v10H3zM7 11h1M11 11h1M15 11h1M8 14h8', openShortcuts],
		'-',
		['Settings', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4', () => openSettings('General')],
		['Add account', 'M12 5v14M5 12h14', null],
		['Sign out', 'M15 12H4M8 8l-4 4 4 4M14 4h6v16h-6', null, 'danger'],
	], box.left, box.top, true)
}

// Settings, with Grok Bot's six tabs. v1 fills General and Bot; the rest say what comes later.
// General settings belong to this device, as in Grok Bot; the Bot tab changes the bot itself.
const settings = Object.assign({ theme: '', accent: 'bot', ctrlEnter: false, spell: true }, JSON.parse(localStorage.puckbotSettings || '{}'))
delete settings.zone
function save() { localStorage.puckbotSettings = JSON.stringify(settings); applySettings() }
function applySettings() {
	document.documentElement.style.colorScheme = settings.theme
	document.body.classList.toggle('mono', settings.accent === 'black')
	$('input').spellcheck = settings.spell
}
const ZONES = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])]
// The zone is the bot's default for new routines. Changing it is one short bot turn, like a name edit.
async function setZone(b, zone) {
	const response = await fetch(`/api/${b.id}/profile`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ zone }) }).catch(() => null)
	if (response?.ok) info[b.id] = { ...info[b.id], saving: (await response.json()).id, zoneError: '' }
	else info[b.id] = { ...info[b.id], zoneError: "Couldn't send the change. Try again." }
	renderSettings()
	renderDetails()
}
const TABS = [
	['General', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v2M12 19v2M3 12h2M19 12h2'],
	['Account', 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20a8 8 0 0 1 16 0'],
	['Usage', 'M6 20V12M12 20V5M18 20v-9'],
	['Bot', 'M5 8h14v11H5zM12 4v4M9 13h.01M15 13h.01'],
	['Permissions', 'M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6z'],
	['Vault', 'M4 4h16v16H4zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z'],
]
let tab = 'General'
function openSettings(name = tab) { closeMenu(); tab = name; $('modal').hidden = false; renderSettings() }
function closeSettings() { $('modal').hidden = true }
// A settings row: its label (with keys or a note under it) and one control.
const keys = (...names) => names.map(name => el('kbd', { textContent: name }))
function row(label, control, sub) {
	return el('div', {}, el('label', {}, ...[label].flat(), sub ? el('small', { textContent: sub }) : null), control)
}
function select_(label, value, options, onchange, { disabled = false, sub } = {}) {
	const input = el('select', { ariaLabel: [label].flat().filter(x => typeof x === 'string').join(' '), disabled, onchange: e => onchange(e.target.value) },
		...options.map(([v, text]) => el('option', { value: v, textContent: text, selected: v === value })))
	return row(label, el('span', { className: 'pick' }, input), sub)
}
function toggle(label, on, onchange, ariaLabel = label) {
	const button = el('button', { className: `toggle${on ? ' on' : ''}`, role: 'switch', ariaChecked: String(on), ariaLabel, onclick: () => onchange(!on) })
	return row(label, button)
}
function updates() {
	const title = el('span', { textContent: `Version ${state.release || 'unknown'}` })
	const status = el('small', { role: 'status', textContent: 'Checking GitHub for updates…' })
	const link = el('a', { href: changelog, target: '_blank', rel: 'noopener noreferrer', textContent: 'Changelog' })
	fetch('/api/?updates').then(async response => {
		if (!response.ok) throw new Error()
		const { version, update } = await response.json()
		title.textContent = `Version ${version}`
		status.textContent = update ? `${update} is available. Stop PuckBot and run ./update.sh in the puckbot folder.` : 'No newer release on GitHub.'
		if (update) {
			link.href = `${project}/releases/tag/v${update}`
			link.textContent = 'Release notes'
		}
	}).catch(() => { status.textContent = 'Couldn’t check GitHub. Try again later.' })
	return el('div', { className: 'set updates' }, row([title, status], link))
}
function renderSettings() {
	const b = bot(state.open)
	const data = b && info[b.id]
	if (b && tab === 'Bot' && !data) loadDetails(b.id)
	const zone = data?.details?.zone ?? ''
	const zoneNote = data?.saving ? `${b.name} is saving the change`
		: data?.zoneError || (data?.details ? `For ${b.name}'s new routines` : data?.error || 'Loading from the backup')
	// Grok Bot actions PuckBot can't do yet stay visible but disabled, as in the account menu.
	const pill = (text, danger) => el('button', { className: `pill-button${danger ? ' danger' : ''}`, textContent: text, disabled: true })
	const pages = {
		General: () => [
			el('h5', { textContent: 'Appearance' }),
			el('div', { className: 'set' },
				select_('Theme', settings.theme, [['', 'Follow system'], ['light', 'Light'], ['dark', 'Dark']], v => { settings.theme = v; save() }),
				select_('Accent', settings.accent, [['bot', 'Bot color'], ['black', 'Black']], v => { settings.accent = v; save(); render() }),
				select_('Language', '', [['', 'English']], () => {}, { disabled: true })),
			el('h5', { textContent: 'Input' }),
			el('div', { className: 'set' },
				toggle('Check spelling while typing', settings.spell, v => { settings.spell = v; save(); renderSettings() }),
				toggle(['Send message with', ...keys('Ctrl', 'Enter')], settings.ctrlEnter, v => { settings.ctrlEnter = v; save(); renderSettings() }, 'Send message with Ctrl+Enter'),
				select_('Microphone', '', [['', 'System default']], () => {}, { disabled: true })),
			el('h5', { textContent: 'Updates' }),
			updates(),
		],
		Bot: () => !b ? [el('p', { className: 'later', textContent: 'Add a bot first.' })] : [
			el('h5', { textContent: 'Personalization' }),
			el('div', { className: 'set' },
				select_('Time zone', zone, [['', 'Not set'], ...(zone && !ZONES.includes(zone) ? [zone] : []).concat(ZONES).map(z => [z, z.replaceAll('_', ' ')])],
					v => setZone(b, v), { disabled: !data?.details || !!data?.saving, sub: zoneNote }),
				row('Import memory from another AI assistant', pill('Import'))),
			el('h5', { textContent: 'Cloud computer' }),
			el('div', { className: 'set' },
				row('Update computer', pill('Update'), 'Installed apps are removed. Files and logins stay.'),
				row('Reset computer', pill('Reset', true), 'Restores your last snapshot. Recent changes may be lost.')),
		],
	}
	const later = {
		Account: 'Your Amp account. Sign-in, profile photo and extra accounts come after v1.',
		Usage: 'Usage lives in Amp settings for now.',
		Permissions: 'Approvals arrive as cards in chat. Review mode and custom rules come after v1.',
		Vault: 'Secrets stay on the computer that runs PuckBot. A vault page comes later.',
	}
	const dialog = $('modal').firstElementChild
	// A redraw keeps the page's scroll position; once the title scrolls away, it moves into a centred bar.
	const before = dialog.querySelector('.page')
	const page = el('div', { className: 'page' }, el('h2', { textContent: tab }), ...(pages[tab] ? pages[tab]() : [el('p', { className: 'later', textContent: later[tab] })]))
	const bar = el('div', { className: 'bar', textContent: tab })
	page.onscroll = () => bar.classList.toggle('shown', page.scrollTop > 40)
	dialog.replaceChildren(
		el('nav', {}, ...TABS.map(([name, icon]) => {
			const button = el('button', { onclick: () => { tab = name; renderSettings() } }, svg(icon), name)
			button.toggleAttribute('aria-current', name === tab)
			return button
		})),
		page, bar,
		el('button', { className: 'round close', ariaLabel: 'Close settings', onclick: closeSettings }, svg('M6 6l12 12M18 6 6 18')),
	)
	// On the phone the tabs are a scrolling strip; keep the open one in view.
	dialog.querySelector('nav [aria-current]').scrollIntoView({ block: 'nearest', inline: 'nearest' })
	if (before?.dataset.tab === tab) page.scrollTop = before.scrollTop
	page.dataset.tab = tab
	page.onscroll()
}
function closeMenu() { $('menu').hidden = true }

// First run: no bots yet, so explain where a bot comes from and offer to add one.
function welcome() {
	$('pill').replaceChildren('PuckBot')
	$('messages').replaceChildren(el('li', { className: 'welcome' },
		el('h2', { textContent: 'Add your first bot' }),
		el('p', { textContent: 'Give it a name and a job. PuckBot starts a private, pinned Amp thread for it, and you chat with it here or in Amp.' }),
		el('button', { className: 'go', textContent: 'Add a bot', onclick: openAdd })))
}

// Add a bot: a name, its Amp thread and, optionally, its backup project for the details pane.
function openAdd() {
	closeMenu()
	const form = $('add').firstElementChild
	const field = (label, name, placeholder, required = true) => el('label', {}, label, el('input', { name, placeholder, required, maxLength: name === 'name' ? 40 : 200 }))
	const error = el('p', { className: 'error', hidden: true })
	const submit = el('button', { className: 'go', textContent: 'Add bot' })
	const job = el('textarea', { name: 'job', required: true, rows: 3, maxLength: 2000, placeholder: 'Plan my week, keep my reading list and remind me of deadlines.' })
	const existing = el('details', {}, el('summary', { textContent: 'Use an existing bot thread instead' }),
		field('Amp thread URL or ID', 'thread', 'https://ampcode.com/threads/T-…', false),
		field('Backup project (optional, fills the details pane)', 'backup', 'https://ampcode.com/@you/bot', false))
	const note = el('p', { textContent: 'A new bot gets a private, pinned Amp thread in an orb. Setup takes about a minute. Setup and messages count toward your Amp bill.' })
	existing.querySelector('summary').onclick = e => {
		e.preventDefault()
		existing.open = !existing.open
		job.disabled = job.parentElement.hidden = note.hidden = existing.open
		existing.querySelector('[name=thread]').required = existing.open
		error.hidden = true
	}
	form.replaceChildren(
		el('h2', { textContent: 'Add a bot' }),
		el('button', { type: 'button', className: 'round close', ariaLabel: 'Close', onclick: closeAdd }, svg('M6 6l12 12M18 6 6 18')),
		field('Name', 'name', 'Primary'),
		el('label', {}, 'Job', job), existing, note,
		error, submit)
	form.onsubmit = async e => {
		e.preventDefault()
		submit.disabled = true
		submit.textContent = 'Setting up…'
		error.hidden = true
		const body = Object.fromEntries(new FormData(form))
		if (!existing.open) { delete body.thread; delete body.backup }
		const response = await fetch('/api/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify(body) }).catch(() => null)
		submit.disabled = false
		submit.textContent = 'Add bot'
		if (!response?.ok) {
			error.textContent = response ? await response.text() : 'The PuckBot server is not reachable.'
			error.hidden = false
			return
		}
		const added = await response.json()
		delete info[added.id]
		closeAdd()
		await refreshBots()
		select(added.id)
	}
	$('add').hidden = false
	form.querySelector('input').focus()
}
function closeAdd() { $('add').hidden = true }

// Ctrl+/ lists Grok Bot's shortcuts in its order and wording. The ones PuckBot doesn't have yet are greyed out.
function openShortcuts() {
	closeMenu()
	const send = settings.ctrlEnter ? ['Send', [['Enter']], 'for new line', [['Ctrl', 'Enter']]] : ['Send', [['Shift', 'Enter']], 'for new line', [['Enter']]]
	const columns = [
		[['Essentials', [['Search', [['Ctrl', 'K'], ['Ctrl', 'Shift', 'F']], 'or'], ['New Bot', [['Ctrl', 'N']]], [send[0], send[3], , true, send[1], send[2]],
			['Go to Bot', [['Ctrl', '1–9']], , false], ['Compact sidebar', [['Ctrl', 'B']], , false], ['Settings', [['Ctrl', ',']]], ['Keyboard shortcuts', [['Ctrl', '/']]]]],
		 ['Chat', [['Focus chat', [['Ctrl', 'I']]], ['Find in chat', [['Ctrl', 'F']], , false], ['Mark as unread / read', [['Ctrl', 'Alt', 'U']], , false],
			['Dictate', [['Ctrl', 'D']], , false, null, 'Hold to talk'], ['Add selection to chat', [['Ctrl', 'L']], , false]]]],
		[['Navigation', [['Previous / next Bot', [['Alt', '↑'], ['Alt', '↓']], '/'], ['Back / forward', [['Ctrl', '['], ['Ctrl', ']']], '/', false],
			['Switch Bots', [['Ctrl', 'Tab']], , false, null, 'Hold Ctrl']]],
		 ['Panels', [['Details', [['Ctrl', 'Alt', 'B']]], ['Skills', [['Ctrl', 'Shift', 'W']], , false], ['Connect apps', [['Ctrl', 'Shift', 'M']], , false]]],
		 ['Pages', [['Comment on the page', [['Ctrl', 'Shift', 'C']], , false]]],
		 ['Window', [['Zoom', [['Ctrl', '+'], ['Ctrl', '−'], ['Ctrl', '0']], '/'], ['Full screen', [['F11']]]]]],
	]
	const line = ([label, groups, joiner, works = true, inline, hint]) => el('li', { className: works ? '' : 'off' },
		el('span', {}, label, ...(inline ? [' ', ...keys(...inline.flat()), ' '] : []), hint ? el('small', { textContent: ` ${hint}` }) : null),
		el('span', {}, ...groups.flatMap((group, i) => [i ? el('small', { textContent: ` ${joiner} ` }) : null, ...keys(...group)]).filter(Boolean)))
	$('keys').firstElementChild.replaceChildren(
		el('h2', { textContent: 'Keyboard shortcuts' }),
		el('button', { className: 'round close', ariaLabel: 'Close', onclick: closeShortcuts }, svg('M6 6l12 12M18 6 6 18')),
		...columns.map(sections => el('div', {}, ...sections.flatMap(([title, rows]) => [el('h5', { textContent: title }), el('ul', {}, ...rows.map(line))]))))
	$('keys').hidden = false
}
function closeShortcuts() { $('keys').hidden = true }

function paletteItems() {
	const q = state.query.toLowerCase()
	const actions = [
		{ label: 'Add a bot', run: openAdd },
		{ label: 'Open details', run: toggleDetails },
		{ label: 'Settings', run: () => openSettings('General') },
		{ label: 'Settings: Bot', run: () => openSettings('Bot') },
		{ label: 'Keyboard shortcuts', run: openShortcuts },
		{ label: 'Theme: Light', run: () => { settings.theme = 'light'; save() } },
		{ label: 'Theme: Dark', run: () => { settings.theme = 'dark'; save() } },
		{ label: 'Theme: Follow system', run: () => { settings.theme = ''; save() } },
	]
	return [...bots.map(b => ({ label: b.name, bot: b, run: () => select(b.id) })), ...actions].filter(i => i.label.toLowerCase().includes(q))
}
function renderPalette() {
	const items = paletteItems()
	state.pick = Math.min(state.pick, Math.max(items.length - 1, 0))
	$('results').replaceChildren(...items.map((item, i) => {
		const button = el('button', { onclick: () => { closePalette(); item.run() } }, item.bot ? puck(item.bot) : null, item.label)
		button.setAttribute('aria-selected', String(i === state.pick))
		return el('li', {}, button)
	}))
}
function openPalette() { state.query = ''; state.pick = 0; $('query').value = ''; $('palette').hidden = false; renderPalette(); $('query').focus() }
function closePalette() { $('palette').hidden = true }

$('composer').onsubmit = e => {
	e.preventDefault()
	const text = $('input').value.trim()
	if (!text) return
	$('input').value = ''
	grow()
	$('composer').classList.remove('typing')
	$('send').disabled = true
	$('send').ariaLabel = 'Start voice chat'
	send(text)
}
// The composer grows with its text up to about eight lines, then scrolls.
function grow() {
	const input = $('input')
	input.style.height = 'auto'
	input.style.height = `${Math.min(input.scrollHeight, 184)}px`
	$('composer').classList.toggle('tall', input.scrollHeight > 30)
}
$('input').oninput = () => {
	grow()
	const typing = Boolean($('input').value.trim())
	$('composer').classList.toggle('typing', typing)
	$('send').disabled = !typing
	$('send').ariaLabel = typing ? 'Send' : 'Start voice chat'
}
// Enter sends and Shift+Enter starts a new line; with the Ctrl+Enter setting, Ctrl+Enter sends and Enter starts a new line.
$('input').onkeydown = e => {
	if (e.key !== 'Enter' || e.isComposing) return
	const ctrl = e.ctrlKey || e.metaKey
	if (settings.ctrlEnter ? ctrl : !e.shiftKey) { e.preventDefault(); $('composer').requestSubmit() }
}
$('account').onclick = accountMenu
$('new').onclick = openAdd
$('add').onclick = e => { if (e.target === $('add')) closeAdd() }
$('modal').onclick = e => { if (e.target === $('modal')) closeSettings() }
$('pill').onclick = toggleDetails
$('back').onclick = () => { document.body.classList.remove('open'); state.details = false; renderDetails() }
$('search').onclick = openPalette
$('query').oninput = () => { state.query = $('query').value; state.pick = 0; renderPalette() }
$('palette').onclick = e => { if (e.target === $('palette')) closePalette() }
$('keys').onclick = e => { if (e.target === $('keys')) closeShortcuts() }
document.addEventListener('click', e => { if (!$('menu').contains(e.target)) closeMenu() })

document.addEventListener('keydown', e => {
	const ctrl = e.ctrlKey || e.metaKey
	if (!$('palette').hidden) {
		const items = paletteItems()
		if (e.key === 'Escape') closePalette()
		else if (e.key === 'ArrowDown') { state.pick = (state.pick + 1) % items.length; renderPalette() }
		else if (e.key === 'ArrowUp') { state.pick = (state.pick - 1 + items.length) % items.length; renderPalette() }
		else if (e.key === 'Enter' && items[state.pick]) { closePalette(); items[state.pick].run() }
		else return
		e.preventDefault()
		return
	}
	if (e.key === 'Escape') { closeMenu(); closeSettings(); closeShortcuts(); closeAdd(); $('convo').hidden = true }
	else if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') openAdd()
	else if (ctrl && e.key === ',') openSettings()
	else if (ctrl && e.key === '/') $('keys').hidden ? openShortcuts() : closeShortcuts()
	else if (ctrl && (e.key.toLowerCase() === 'k' || (e.shiftKey && e.key.toLowerCase() === 'f'))) openPalette()
	else if (ctrl && e.altKey && e.key.toLowerCase() === 'b') toggleDetails()
	else if (ctrl && !e.altKey && e.key.toLowerCase() === 'i') $('input').focus()
	else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
		const ids = bots.map(b => b.id)
		const i = ids.indexOf(state.open) + (e.key === 'ArrowDown' ? 1 : -1)
		select(ids[(i + ids.length) % ids.length])
	} else return
	e.preventDefault()
})

applySettings()
refreshBots().then(() => { connect(state.open); render() }).catch(() => { $('messages').replaceChildren(el('li', { className: 'line error', textContent: 'The PuckBot server is not reachable.' })) })
setInterval(() => refreshBots().catch(() => {}), 3000)
