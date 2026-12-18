'use strict'
const $ = (selector) => document.querySelector(selector)
const view = $('#view'),
	notice = $('#notice'),
	menu = $('#menu')
const pages = {
	activity: ['Activity', 'M2 12h5l3-8 4 16 3-8h5'],
	routines: ['Routines', 'M4 10a8 8 0 1 1 1 7M4 4v6h6M12 8v5l3 1'],
	library: ['Library', 'M4 4v16M8 4v16M12 4v16M16 5l4 15'],
	skills: ['Skills', 'M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z'],
	computer: ['Computer', 'M3 4h18v13H3zM12 17v4M8 21h8'],
	members: ['Members', 'M3 20v-1a6 6 0 0 1 12 0v1M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4a4 4 0 0 1 0 7M18 14q4 1 4 6'],
	profile: ['Profile', 'M9 4H4v16h16v-5M18 3l3 3-10 10-4 1 1-4Z'],
	instructions: ['Instructions', 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h4'],
	notifications: ['Notifications', 'M4 17q2-2 2-8a6 6 0 1 1 12 0q0 6 2 8ZM10 20q2 3 4 0'],
	'auto-review': ['Auto-review', 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5ZM8 12l3 3 5-6'],
}
let data
function add(parent, tag, text = '', className = '') {
	const element = document.createElement(tag)
	element.className = className
	element.textContent = text
	parent.append(element)
	return element
}
function toggle(open) {
	$('aside').classList.toggle('open', open)
	menu.setAttribute('aria-expanded', String(open))
	menu.textContent = open ? 'Close' : 'Menu'
}
menu.onclick = () => toggle(!$('aside').classList.contains('open'))
for (const [key, [label, path]] of Object.entries(pages)) {
	const link = add($('#nav'), 'a')
	link.href = '#' + key
	link.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`
	link.append(label)
	link.onclick = () => toggle(false)
}
function chat(link, thread) {
	link.href = 'https://ampcode.com/threads/' + encodeURIComponent(thread)
	link.target = '_amp'
}
function row(name, detail, status) {
	const line = add(view, 'div', '', 'item')
	const left = add(line, 'div')
	add(left, 'strong', name)
	if (detail) add(left, 'small', detail)
	if (status) {
		const color = ['completed', 'succeeded', 'enabled'].includes(status)
			? 'ok'
			: ['failed', 'review', 'paused'].includes(status)
				? 'warn'
				: ''
		add(line, 'span', status.replaceAll('_', ' '), `state ${color}`)
	}
	return left
}
function list(title, items, empty, render) {
	add(view, 'h3', title)
	if (!items.length) add(view, 'p', empty, 'empty')
	for (const item of items) render(item)
}
function preferences(key) {
	const bot = data.profile
	const form = add(view, 'form')
	function field(parent, name, label, type, values) {
		const wrap = add(parent, 'div')
		const title = add(wrap, 'label', label)
		const input = add(wrap, values ? 'select' : type === 'textarea' ? 'textarea' : 'input')
		input.id = input.name = title.htmlFor = name
		if (values) {
			for (const value of values) input.add(new Option(value[0].toUpperCase() + value.slice(1), value))
			input.value = bot[name] || values[0]
		} else if (type === 'checkbox') {
			input.type = type
			input.checked = Boolean(bot[name])
			title.prepend(input)
		} else {
			input.maxLength = name === 'publicDescription' ? 140 : 80
			input.required = name === 'name'
			input.value = bot[name] || ''
		}
		return input
	}
	if (key === 'profile') {
		field(form, 'name', 'Name')
		field(form, 'title', 'Role')
		const grid = add(form, 'div', '', 'grid')
		field(grid, 'shape', 'Avatar', '', data.shapes)
		field(grid, 'color', 'Color', '', data.colors)
		field(form, 'publicDescription', 'Directory description', 'textarea')
		field(form, 'zone', 'Time zone').placeholder = 'Europe/Berlin'
		field(form, 'hidden', 'Hide from the bot directory', 'checkbox')
		add(form, 'p', 'Your Amp sidebar and existing schedules keep their own settings.')
	} else if (key === 'notifications') {
		field(form, 'notify', 'Request updates from this bot', 'checkbox')
		add(form, 'p', 'This preference guides the bot. Amp controls push notifications on each device.')
	} else {
		add(form, 'p', 'Keep drafts for review, or use existing account rules when they apply.', 'prose')
		const select = field(form, 'drafting', 'Review outgoing messages', '', ['always', 'rules'])
		select.options[1].text = 'Follow account rules'
		add(
			form,
			'p',
			'Changing this preference grants no permissions. Without a matching rule, review the draft before sending.',
			'prose',
		)
	}
	const line = add(form, 'div', '', 'line')
	const submit = add(line, 'button', 'Save changes')
	submit.type = 'submit'
	const result = add(line, 'span')
	result.role = 'status'
	const revision = data.revision
	form.onsubmit = async (event) => {
		event.preventDefault()
		if (submit.disabled) return
		const patch = {}
		for (const input of form.elements)
			if (input.name) patch[input.name] = input.type === 'checkbox' ? input.checked : input.value
		submit.disabled = true
		result.textContent = 'Saving…'
		try {
			const response = await fetch('/profile', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json', 'If-Match': revision },
				body: JSON.stringify(patch),
			})
			if (response.status === 409) result.textContent = 'The profile changed elsewhere. Refresh before editing.'
			else if (response.status === 422)
				result.textContent = 'Check the name and time zone. Keep credentials out of profiles.'
			else if (!response.ok) throw new Error()
			else {
				data = await response.json()
				render()
				notice.textContent =
					data.backup.state === 'pending' ? 'Saved in this orb. Ask the bot to sync its backup.' : 'Changes saved.'
			}
		} catch {
			result.textContent = 'Could not confirm the save. Refresh to check.'
		} finally {
			submit.disabled = false
		}
	}
}
function render() {
	if (!data) return
	const hash = location.hash.slice(1)
	const key = Object.hasOwn(pages, hash) ? hash : 'activity'
	const bot = data.profile
	const date = (value) =>
		new Date(value).toLocaleString(undefined, { timeZone: bot.zone, dateStyle: 'medium', timeStyle: 'short' })
	document.title = `${bot.name} | ${pages[key][0]}`
	$('h1').textContent = bot.name
	$('#role').textContent = bot.title || 'Private bot'
	$('#avatar').dataset.color = bot.color || 'blue'
	$('#avatar').dataset.shape = bot.shape || 'circle'
	$('#backup').textContent = {
		saved: 'Backup up to date',
		disconnected: 'No backup connected',
		pending: 'Backup pending',
	}[data.backup.state]
	chat($('#chat'), data.thread)
	for (const link of $('#nav').children) {
		if (link.hash === '#' + key) link.setAttribute('aria-current', 'page')
		else link.removeAttribute('aria-current')
	}
	$('h2').textContent = pages[key][0]
	view.replaceChildren()
	notice.textContent = ''
	if (key === 'activity') {
		const active = data.tasks.filter((task) => !['completed', 'canceled'].includes(task.status))
		const taskRow = (task) => {
			const left = row(task.body, task.key, task.status)
			if (task.worker) chat(add(left, 'a', 'Open worker'), task.worker)
		}
		list('Open tasks', active, 'No open tasks. Ask the bot to track work in chat.', taskRow)
		list('Recent runs', data.runs, 'No routine has run yet.', (run) => {
			const left = row(run.name, `${date(run.started)} · ${run.timing}`, run.status)
			if (run.result) {
				const details = add(left, 'details')
				add(details, 'summary', 'Result')
				add(details, 'div', run.result, 'prose')
			}
		})
		list(
			'Closed tasks',
			data.tasks.filter((task) => !active.includes(task)),
			'No closed tasks.',
			taskRow,
		)
	} else if (key === 'routines') {
		list('Saved in this bot', data.routines, 'Ask the bot to save a schedule or inbox trigger in chat.', (r) => {
			const left = row(r.name, r.trigger || `${r.cron} · ${r.zone}`, r.state)
			if (r.next && r.state === 'enabled') add(left, 'small', 'Next due: ' + date(r.next))
			if (r.reason) add(left, 'small', r.reason.replaceAll('_', ' '))
		})
		add(view, 'p', 'Amp manages wake times separately. Check the schedule in chat before relying on it.', 'prose')
	} else if (key === 'library' || key === 'skills') {
		const kind = key === 'skills' ? 'skill' : 'page'
		list(
			kind === 'skill' ? 'Private skills' : 'Saved pages',
			data.library.filter((entry) => entry.kind === kind),
			`Ask the bot to save a ${kind} in chat.`,
			(item) => {
				const details = add(add(view, 'div', '', 'item'), 'details')
				add(details, 'summary', item.name)
				add(details, 'small', item.description)
				const body = add(details, 'div', '', 'prose')
				details.ontoggle = async () => {
					if (!details.open) return
					body.textContent = 'Loading…'
					try {
						const response = await fetch('/entry?' + new URLSearchParams({ kind, name: item.name }))
						body.textContent = (await response.json()).body
					} catch {
						body.textContent = 'Could not load this entry. Close and reopen it to retry.'
					}
				}
			},
		)
	} else if (key === 'computer') {
		row('Private orb', 'Default computer for this bot.', 'online')
		row('Backup', data.backup.project || 'No project connected', data.backup.state)
		row(
			'Shared workspace',
			bot.team ? `Team ${bot.team}. Check that the shared computer is online before use.` : 'No team connected.',
		)
		add(
			view,
			'p',
			'For a local app, name the computer in chat. The bot checks the connection before starting work.',
			'prose',
		)
	} else if (key === 'members') {
		list('Linked bots', data.members, 'Ask this bot to link another private bot.', (member) => {
			const left = row(member.name, member.thread ? '' : 'Waiting for a thread')
			if (member.thread) chat(add(left, 'a', 'Open chat'), member.thread)
		})
	} else if (key === 'instructions') {
		add(view, 'div', bot.instructions, 'prose')
		add(view, 'p', 'Ask the bot in chat to change its instructions.', 'prose')
	} else preferences(key)
}
async function load() {
	$('#reload').disabled = true
	try {
		const response = await fetch('/details')
		if (!response.ok) throw new Error()
		data = await response.json()
		render()
	} catch {
		notice.textContent = 'Could not load this bot. Reopen the portal as its owner and refresh.'
	} finally {
		$('#reload').disabled = false
	}
}
$('#reload').onclick = load
window.onhashchange = () => {
	render()
	$('h2').focus({ preventScroll: true })
	window.scrollTo(0, 0)
}
load()
