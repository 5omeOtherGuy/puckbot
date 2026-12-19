// PuckBot shell: bots, history and live replies come from the PuckBot server on this computer.
const $ = id => document.getElementById(id)
// open: the bot whose chat is showing; ?bot= opens another one, as Grok Bot's New window does.
const state = { open: new URLSearchParams(location.search).get('bot') ?? HOME, details: false, query: '', pick: 0, showHidden: false, back: [], forward: [] }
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

// Keep the same Puck mid-step when the sidebar polls or a reply redraws the chat.
const portraits = new WeakMap()
function portrait(b, place) {
	const look = puckFor(b)
	if (portraits.get(b)?.look !== look) portraits.set(b, { look })
	return portraits.get(b)[place] ??= el('span', { className: 'portrait' }, puck(b))
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
const front = { x: 0, y: 0 }
// Only turning follows the pointer. Other poses are finishing their walk back.
const poses = new Map()
let turning, aimFrame, touchReset

// All the 263 × 320 portraits share a round body above the legs. Wrap the
// artwork around it, shortening the far cheek without shrinking the silhouette.
function drawTurn(ctx, img, turn) {
	ctx.drawImage(img, 28, 0)
	if (!turn) return
	for (let y = 13; y < 237; y += 4) {
		const radius = Math.round(Math.sqrt(114 ** 2 - (y + 2 - 125) ** 2))
		const cheek = Math.min(86, Math.floor(radius * 0.84))
		const shift = Math.round(turn * Math.min(39, radius * 0.39))
		const left = -cheek + Math.round(shift * (turn > 0 ? 1 : 0.42))
		const right = cheek + Math.round(shift * (turn < 0 ? 1 : 0.42))
		const strip = (a, b, start, end) => {
			if (end > start) ctx.drawImage(img, 132 + a, y, b - a, 4, 160 + start, y, end - start, 4)
		}
		strip(-radius, -cheek, -radius, left)
		strip(-cheek, 0, left, shift)
		strip(0, cheek, shift, right)
		strip(cheek, radius, right, radius)
	}
	const shade = ctx.createRadialGradient(160 + turn * 50, 102, 48, 160 + turn * 25, 110, 159)
	shade.addColorStop(0, 'transparent')
	shade.addColorStop(1, `rgb(5 3 10 / ${Math.abs(turn) * 0.42})`)
	ctx.globalCompositeOperation = 'source-atop'
	ctx.fillStyle = shade
	ctx.fillRect(0, 0, 320, 320)
	ctx.globalCompositeOperation = 'source-over'
}

// Build a strip once, on first approach. Only the browser's animation runs
// during a step. The centre frame is the original, untouched portrait.
function turnSheet(img, size) {
	const pixels = Math.ceil(size * Math.min(devicePixelRatio, 3))
	const sheet = el('canvas', { className: 'puck', width: 9 * pixels, height: pixels, ariaHidden: 'true' })
	const ctx = sheet.getContext('2d')
	ctx.imageSmoothingQuality = 'high'
	const view = el('canvas', { width: 320, height: 320 }).getContext('2d')
	for (let i = 0; i < 9; i++) {
		view.clearRect(0, 0, 320, 320)
		drawTurn(view, img, (i - 4) / 4)
		ctx.drawImage(view.canvas, i * pixels, 0, pixels, pixels)
	}
	img.replaceWith(sheet)
	return sheet
}

function facing(x, y, size) {
	return {
		transform: `translate(${x * 4}%, ${y * 7}%) rotate(${x * 4}deg) perspective(${size * 1.35}px) rotateX(${-y * 22}deg) rotateY(${x * 25}deg)`,
		objectPosition: `${50 + Math.round(x * 4) * 12.5}% 50%`,
	}
}

// Commit to one stiff-legged step. Only reconsider the destination once the
// other foot lands, even if the pointer has doubled back in the meantime.
function stepToward(pose) {
	const { img, x, y, size, foot, target } = pose
	const dx = target.x - x, dy = target.y - y
	const distance = Math.hypot(dx, dy)
	if (target === front && !distance) {
		poses.delete(img)
		return
	}
	if (target !== front && distance < 0.18) return
	const steps = Math.ceil(distance / 0.52)
	pose.x = steps === 1 ? target.x : x + dx / steps
	pose.y = steps === 1 ? target.y : y + dy / steps
	pose.foot = -foot
	const from = facing(x, y, size), to = facing(pose.x, pose.y, size)
	const lifted = { rotate: `${foot * 10}deg`, translate: `${foot * 10}% -3%` }
	const planted = { rotate: '0deg', translate: '0 0' }
	const frames = Math.abs(Math.round(x * 4) - Math.round(pose.x * 4))
	img.style.transform = pose.x || pose.y ? to.transform : ''
	img.style.objectPosition = to.objectPosition
	pose.step = img.animate([
		{ ...from, ...planted, easing: 'ease-out' },
		{ ...from, ...lifted, offset: 0.32, easing: frames ? `steps(${frames + 1}, jump-none)` : 'linear' },
		{ ...to, ...lifted, offset: 0.58, easing: 'ease-in' },
		{ ...to, ...planted, offset: 0.83 },
		{ ...to, ...planted },
	], foot > 0 ? 300 : 340)
	pose.step.onfinish = () => {
		if (poses.get(img) !== pose) return
		pose.step = null
		stepToward(pose)
	}
}

function faceFront() {
	if (!turning) return
	turning.target = front
	if (!turning.step) stepToward(turning)
	turning = null
}

function restPucks() {
	cancelAnimationFrame(aimFrame)
	clearTimeout(touchReset)
	for (const { img, step } of poses.values()) {
		step?.cancel()
		img.style.transform = ''
		img.style.objectPosition = ''
	}
	poses.clear()
	turning = null
}

// Keep the current Puck through small gaps, or pick the nearest in open space.
function nearbyPortrait(e) {
	let nearest, best = Infinity
	for (const frame of document.querySelectorAll('.portrait')) {
		const { left, top, width, height } = frame.getBoundingClientRect()
		if (!width || top + height < 0 || top > innerHeight) continue
		const distance = Math.hypot(e.clientX - left - width / 2, e.clientY - top - height * 0.4)
		if (turning?.img === frame.firstChild && distance <= width + 115) return frame
		if (distance <= width + 75 && distance < best) {
			nearest = frame
			best = distance
		}
	}
	return nearest
}

function followPointer(e) {
	if (reducedMotion.matches || !e.isPrimary) return
	const touch = e.pointerType === 'touch'
	const row = e.target.closest('.home, #roster .row, #pill, .profile')
	const openingChat = touch && row?.matches('.home, .row')
	cancelAnimationFrame(aimFrame)
	clearTimeout(touchReset)
	aimFrame = requestAnimationFrame(() => {
		// On phones the tap replaces the roster with the chat before this frame.
		const owner = openingChat && $('pill').offsetWidth ? $('pill') : row
		const frame = owner?.querySelector('.portrait') ?? e.target.closest('.portrait') ?? nearbyPortrait(e)
		if (!frame) return faceFront()
		const { left, top, width, height } = frame.getBoundingClientRect()
		if (!width) return faceFront()
		const dx = e.clientX - left - width / 2, dy = e.clientY - top - height * 0.4
		let img = frame.firstChild
		if (turning?.img !== img) {
			faceFront()
			if (img instanceof HTMLImageElement) {
				if (!img.naturalWidth) return
				img = turnSheet(img, width)
			}
			turning = poses.get(img) ?? { img, ...front, foot: dx < 0 ? -1 : 1 }
			poses.set(img, turning)
		}
		const scale = Math.max(Math.hypot(dx, dy), width * 0.65)
		turning.target = { x: dx / scale, y: dy / scale }
		turning.size = width
		if (!turning.step) stepToward(turning)
		if (touch) touchReset = setTimeout(faceFront, 950)
	})
}
document.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') followPointer(e) })
document.addEventListener('pointerup', e => { if (e.pointerType === 'touch') followPointer(e) })
document.documentElement.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') restPucks() })
document.addEventListener('pointercancel', restPucks)
$('roster').addEventListener('scroll', restPucks)
$('details').addEventListener('scroll', restPucks)
$('manage').addEventListener('scroll', restPucks)
window.addEventListener('resize', restPucks)
window.addEventListener('blur', restPucks)
reducedMotion.addEventListener('change', restPucks)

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

// Sidebar sections from the server, in order; the entry with an empty ID is Unassigned. Which
// sections are collapsed belongs to this device. naming: the section whose name is being edited.
let sections = []
let savingSections = 0
const collapsed = new Set(JSON.parse(localStorage.puckbotCollapsed || '[]'))
// redrawing: the sidebar is being rebuilt, which moves the name field and blurs it without the user leaving it.
let namer, dragging, redrawing = false
const ICON_FOLDER = 'M4 6h6l2 2h8v10H4z'
const ICON_NEW_SECTION = 'M4 6h6l2 2h8v4M4 6v12h9M18 14v6M15 17h6'
const ICON_PIN = 'M12 17v5M8 3h8l-1 6 3 4H6l3-4z'
// The sidebar's order: home, pinned bots in the order they were pinned, then each section's bots.
function layout() {
	const home = bot(HOME) ?? bots[0]
	const shown = bots.filter(b => b !== home && !b.hidden)
	const pinned = shown.filter(b => b.pinned).sort((a, c) => a.pinned - c.pinned)
	const listed = shown.filter(b => !b.pinned)
	return { home, pinned, listed, groups: sections.map(s => ({ s, bots: listed.filter(b => (b.section ?? '') === s.id) })) }
}
function renderSidebar() {
	const { home, pinned, listed, groups } = layout()
	$('home').hidden = !home
	if (!home) return void $('roster').replaceChildren()
	$('home').replaceChildren(portrait(home, 'sidebar'), el('span', { textContent: home.name }))
	$('home').toggleAttribute('aria-current', state.open === home.id)
	$('home').onclick = () => select(home.id)
	$('home').oncontextmenu = e => menu(e, home)
	const dot = b => (unread(b) || b.cards) && state.open !== b.id ? el('i', { className: 'dot', ariaLabel: b.cards ? 'Needs your decision' : 'Unread' }) : null
	// Pinned bots sit beside home as large Pucks; hovering one shows its name and latest message.
	$('top').replaceChildren($('home'), ...pinned.map(b => {
		const tile = el('button', { className: 'home', onclick: () => { $('peek').hidden = true; select(b.id) }, oncontextmenu: e => menu(e, b) }, portrait(b, 'pinned'), el('span', { textContent: b.name }), dot(b))
		tile.toggleAttribute('aria-current', state.open === b.id)
		tile.onmouseenter = () => {
			const box = tile.getBoundingClientRect()
			$('peek').replaceChildren(el('b', {}, puck(b, 'mini'), b.name), el('span', { textContent: b.preview.split('\n')[0].replace(/[*`#]/g, '') }))
			Object.assign($('peek').style, { left: `${box.right + 8}px`, top: `${box.top + 8}px` })
			$('peek').hidden = false
		}
		tile.onmouseleave = () => { $('peek').hidden = true }
		return tile
	}))
	// With sections, bots can be dragged onto a section's header, rows or empty placeholder.
	const drop = id => ({
		ondragover: e => { if (dragging) { e.preventDefault(); e.currentTarget.classList.add('drop') } },
		ondragleave: e => e.currentTarget.classList.remove('drop'),
		ondrop: e => { e.preventDefault(); e.currentTarget.classList.remove('drop'); const b = bot(dragging); dragging = undefined; if (b && b.section !== id) setPref(b, { section: id }) },
	})
	const row = (b, id) => {
		const button = el('button', { className: 'row', title: b.name, onclick: () => select(b.id), oncontextmenu: e => menu(e, b),
			draggable: id !== undefined, ondragstart: e => { dragging = b.id; e.dataTransfer.setData('text/plain', b.name) }, ondragend: () => { dragging = undefined } },
			portrait(b, 'sidebar'), el('div', {}, el('b', { textContent: b.name }), el('span', { textContent: b.preview.split('\n')[0].replace(/[*`#]/g, '') })), dot(b))
		button.toggleAttribute('aria-current', state.open === b.id)
		return el('li', id === undefined ? {} : drop(id), button)
	}
	const typing = namer && document.activeElement === namer
	redrawing = true
	const head = s => {
		if (s.id && state.naming === s.id) {
			if (namer?.dataset.id !== s.id) {
				namer = el('input', { className: 'section-name', value: s.name, maxLength: 40, ariaLabel: 'Section name',
					onkeydown: e => { if (e.key === 'Enter') nameSection(s.id, e.target.value); else if (e.key === 'Escape') { e.stopPropagation(); nameSection(s.id) } },
					onblur: e => { if (!redrawing) nameSection(s.id, e.target.value) } })
				namer.dataset.id = s.id
				requestAnimationFrame(() => { namer?.focus(); namer?.select() })
			}
			return el('li', {}, namer)
		}
		const open = !collapsed.has(s.id)
		return el('li', drop(s.id), el('button', {
			className: 'section-head', ariaExpanded: String(open), oncontextmenu: e => sectionMenu(e, s),
			onclick: () => { open ? collapsed.add(s.id) : collapsed.delete(s.id); localStorage.puckbotCollapsed = JSON.stringify([...collapsed]); renderSidebar() },
		}, el('span', { textContent: s.id ? s.name : 'Unassigned' }), svg(open ? 'm6 9 6 6 6-6' : 'm9 6 6 6-6 6')))
	}
	const list = sections.length ? groups.flatMap(({ s, bots: mine }) => [head(s),
		...(collapsed.has(s.id) ? [] : mine.length ? mine.map(b => row(b, s.id)) : s.id ? [el('li', { className: 'empty', textContent: 'Drag Bots here', ...drop(s.id) })] : [])])
		: listed.map(b => row(b))
	const hidden = bots.filter(b => b !== home && b.hidden)
	// Hidden Bots: a header with the count that opens the list, as in Grok Bot.
	const hiddenHead = el('button', { className: 'hidden-head', ariaExpanded: String(state.showHidden), onclick: () => { state.showHidden = !state.showHidden; renderSidebar() } },
		el('span', {}, 'Hidden Bots', state.showHidden ? svg('m6 9 6 6 6-6') : null), state.showHidden ? null : el('span', { textContent: String(hidden.length) }))
	$('roster').replaceChildren(...list, el('li', {}, hiddenHead), ...(state.showHidden ? hidden.map(b => row(b)) : []))
	redrawing = false
	$('roster').oncontextmenu = e => { if (e.target === $('roster')) { e.preventDefault(); showMenu([['Create section', ICON_NEW_SECTION, () => createSection(0)]], e.clientX, e.clientY) } }
	if (typing) namer.focus()
}
async function saveSections(list) {
	sections = list
	savingSections++
	renderSidebar()
	const response = await fetch('/api/sections', { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ sections: list }) }).catch(() => null)
	savingSections--
	if (response?.ok) sections = await response.json()
	for (const b of bots) if (!sections.some(s => s.id && s.id === b.section)) b.section = ''
	renderSidebar()
}
// A new section starts as "New section" with its name selected, as in Grok Bot; b moves into it.
async function createSection(index, b) {
	const id = Math.random().toString(36).slice(2, 12)
	const list = sections.length ? [...sections] : [{ id: '', name: '' }]
	list.splice(index, 0, { id, name: 'New section' })
	state.naming = id
	if (b) b.section = id
	await saveSections(list)
	if (b) await setPref(b, { section: id })
}
// Without a name, the edit is cancelled and the section keeps its old one.
function nameSection(id, name) {
	if (state.naming !== id) return
	state.naming = null
	namer = undefined
	const s = sections.find(x => x.id === id)
	if (s && name?.trim() && name.trim() !== s.name) saveSections(sections.map(x => x === s ? { ...x, name: name.trim() } : x))
	else renderSidebar()
}
function sectionMenu(event, s) {
	event.preventDefault()
	const i = sections.indexOf(s)
	const move = by => { const list = [...sections]; list.splice(i + by, 0, ...list.splice(i, 1)); saveSections(list) }
	showMenu([
		...(s.id ? [['Rename', 'M4 20h4L19 9l-4-4L4 16z', () => { state.naming = s.id }]] : []),
		['Move up', 'M12 19V5M6 11l6-6 6 6', i > 0 ? () => move(-1) : null],
		['Move down', 'M12 5v14M6 13l6 6 6-6', i < sections.length - 1 ? () => move(1) : null], '-',
		...(s.id ? [['Delete', 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', () => ask(`Delete “${s.name}”`, 'Its Bots move to Unassigned. No Bots are deleted.', 'Delete', () => {
			collapsed.delete(s.id)
			saveSections(sections.filter(x => x !== s))
		}), 'danger'], '-'] : []),
		['Create section', ICON_NEW_SECTION, () => createSection(i + 1)],
	], event.clientX, event.clientY)
}
// Grok Bot's small confirmation: a title, what happens, Cancel and a red action.
function ask(title, text, label, run) {
	const close = () => { $('ask').hidden = true }
	$('ask').firstElementChild.className = 'box'
	$('ask').firstElementChild.replaceChildren(el('h2', { textContent: title }), el('p', { textContent: text }),
		el('div', {}, el('button', { className: 'pill-button', textContent: 'Cancel', onclick: close }), el('button', { className: 'pill-button danger', textContent: label, onclick: () => { close(); run() } })))
	$('ask').onclick = e => { if (e.target === $('ask')) close() }
	$('ask').hidden = false
	$('ask').querySelector('.danger').focus()
}
// Grok Bot's Send feedback form. PuckBot's feedback goes to a public GitHub issue, so Send fills one
// in for you to check and post, and the conversation ID stays out unless you tick it.
function sendFeedback() {
	const b = bot(state.open)
	const close = () => { $('ask').hidden = true }
	const check = (label, note) => {
		const box = el('input', { type: 'checkbox' })
		return [box, el('label', { className: 'check' }, box, el('span', {}, label, el('small', { textContent: note })))]
	}
	const [convo, convoRow] = check('Include current conversation ID', 'The issue is public, so anyone can read the ID.')
	const [device, deviceRow] = check('Include additional device diagnostics', 'Adds your browser, screen and window size, and PuckBot version.')
	convo.disabled = !b
	const send = el('button', { className: 'pill-button primary', textContent: 'Send feedback', disabled: true, onclick: () => {
		const lines = [text.value.trim()]
		if (convo.checked) lines.push('', `Conversation ID: ${b.thread}`)
		if (device.checked) lines.push('', `Browser: ${navigator.userAgent}`, `Screen: ${screen.width}×${screen.height} at ${devicePixelRatio}x, window ${innerWidth}×${innerHeight}`, `PuckBot: ${state.release || 'unknown'}`)
		window.open(`${project}/issues/new?body=${encodeURIComponent(lines.join('\n'))}`, '_blank', 'noopener,noreferrer')
		close()
	} })
	const text = el('textarea', { placeholder: 'What happened? What did you expect?', ariaLabel: 'Feedback', oninput: () => { send.disabled = !text.value.trim() } })
	$('ask').firstElementChild.className = 'box feedback'
	$('ask').firstElementChild.replaceChildren(
		el('h2', { textContent: 'Send feedback' }),
		el('button', { className: 'round close', type: 'button', ariaLabel: 'Close', onclick: close }, svg('M6 6l12 12M18 6 6 18')),
		el('p', { textContent: "We value all feedback, whether it's a bug, an idea, or a question. Send opens a GitHub issue you can check before posting." }),
		text, convoRow, deviceRow,
		el('div', {}, el('button', { className: 'pill-button', textContent: 'Cancel', onclick: close }), send))
	$('ask').onclick = e => { if (e.target === $('ask')) close() }
	$('ask').hidden = false
	text.focus()
}

// The thread's name for "Message from" lines, with a Puck when it is one of the bots.
function sender(thread, names) {
	const peer = bots.find(b => b.thread === thread)
	return peer ? [puck(peer, 'mini'), peer.name] : [names[thread] ?? 'another thread']
}
// key: the message's place in the bot's history, which reactions are saved under. Unsent messages have none.
function bubble(m, b, names = {}, key) {
	if (m.kind === 'me') {
		// A reply starts with a Markdown quote; show the quote above the words.
		const [, quoted, rest] = m.text.match(/^((?:> .*(?:\n|$))+)\n*([\s\S]*)$/) ?? [, '', m.text]
		return [actions(el('li', { className: 'bubble me' }, quoted ? el('blockquote', { textContent: quoted.replace(/^> /gm, '').trim() }) : null, rest), b, m, key)]
	}
	if (m.kind === 'wake' || m.kind === 'closed') return [el('li', { className: 'line', textContent: m.text })]
	if (m.kind === 'routine') return [el('li', { className: 'line' }, 'Created routine ', el('span', { className: 'routine' }, svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2'), m.text))]
	if (m.kind === 'from' || m.kind === 'to') return [el('li', { className: 'line' },
		el('button', { className: 'link', onclick: () => openConversation(b, m.thread) }, m.kind === 'from' ? 'Message from ' : 'Messaged ', ...sender(m.thread, names)))]
	return [actions(el('li', { className: 'bubble' }, md(m.text)), b, m, key)]
}

// Grok Bot's message actions: react, reply and more, beside the bubble on hover. A reaction sits on the bubble's edge.
const EMOJI = ['👍', '👎', '❤️', '😂', '🎉']
function actions(li, b, m, key) {
	const reaction = key && chatFor(b.id).reactions?.[key]
	li.append(el('div', { className: 'acts' },
		key ? el('button', { ariaLabel: 'React', title: 'React', onclick: e => reactPicker(e, b, key) }, svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01')) : null,
		el('button', { ariaLabel: 'Reply', title: 'Reply', onclick: () => quote(m.text) }, svg('M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-2')),
		el('button', { ariaLabel: 'More', title: 'More', onclick: e => {
			e.stopPropagation()
			const box = e.currentTarget.getBoundingClientRect()
			place(showItems([['Copy', 'M8 8h12v12H8zM4 16V4h12', () => navigator.clipboard?.writeText(m.text)],
				...(m.id ? [['Copy request ID', 'M8 8h12v12H8zM4 16V4h12', () => navigator.clipboard?.writeText(m.id)]] : [])]), box.left, box.bottom + 6)
		} },
			svg('M5 12h.01M12 12h.01M19 12h.01'))))
	if (reaction) {
		li.classList.add('reacted')
		li.append(el('button', { className: 'reaction', textContent: reaction, title: 'Remove reaction', onclick: () => react(b, key, '') }))
	}
	// Phones have no hover: a tap shows the actions.
	li.onclick = e => { if (matchMedia('(hover: none)').matches && !e.target.closest('a, button')) li.classList.toggle('touched') }
	return li
}
function reactPicker(event, b, key) {
	event.stopPropagation()
	const current = chatFor(b.id).reactions?.[key]
	$('menu').replaceChildren(el('div', { className: 'emoji' }, ...EMOJI.map(emoji => {
		const button = el('button', { textContent: emoji, ariaLabel: emoji, onclick: () => { closeMenu(); react(b, key, emoji === current ? '' : emoji) } })
		button.setAttribute('aria-pressed', String(emoji === current))
		return button
	})))
	$('menu').hidden = false
	const box = event.currentTarget.getBoundingClientRect()
	place($('menu'), box.left - 8, box.bottom + 8)
}
// Reactions are saved on the PuckBot server for every device. The bot doesn't see them.
async function react(b, key, emoji) {
	const chat = chatFor(b.id)
	chat.reactions = { ...chat.reactions }
	if (emoji) chat.reactions[key] = emoji
	else delete chat.reactions[key]
	renderChat()
	await fetch(`/api/${b.id}/prefs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ react: { key, emoji } }) }).catch(() => null)
}
// Grok Bot's time lines read like "Tue, Dec 15 5:27 PM".
function stamp(at) {
	const date = new Date(at)
	const day = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })
	return `${day} ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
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
	$('pill').replaceChildren(portrait(b, 'chat'), b.name)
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
	// A grey time line starts each day and follows any hour-long pause; a message's key counts the messages before it at the same time.
	const items = []
	const counts = {}
	let last
	for (const m of timeline) {
		const t = m.at ? Date.parse(m.at) : NaN
		if (t && (!last || new Date(t).toDateString() !== new Date(last).toDateString() || t - last > 3_600_000)) {
			items.push(el('li', { className: 'line day', textContent: stamp(m.at) }))
		}
		if (t) last = t
		const key = (m.kind === 'me' || m.kind === 'bot') && m.at ? `${m.at}:${counts[m.at] = (counts[m.at] ?? 0) + 1}` : undefined
		items.push(...bubble(m, b, chat.names, key))
	}
	for (const job of chat.jobs.values()) {
		if (job.edit) {
			items.push(el('li', { className: `line${job.error ? ' error' : job.state === 'done' ? '' : ' thinking'}`,
				textContent: job.error ? `Couldn't change the ${job.edit}: ${job.error}` : job.state === 'done' ? `${job.edit === 'routine' ? 'Routine' : 'Profile'} changed in PuckBot` : `${b.name} is saving a ${job.edit} change` }))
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
	if (state.manage && state.open === id) renderManage()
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

// When a routine runs, in words for the common cron shapes, such as "Weekdays at 9:00".
function runsWhen(r) {
	if (r.trigger) return r.trigger.startsWith('inbox:') ? 'When new mail or events arrive' : 'When an event arrives'
	const [min, hour, day, month, week] = (r.cron ?? '').split(' ')
	const zone = r.zone && r.zone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? ` (${r.zone})` : ''
	const at = /^\d+$/.test(min) && /^\d+$/.test(hour) ? ` at ${hour}:${min.padStart(2, '0')}` : ''
	const days = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays']
	if (/^\*\/\d+$/.test(min) && hour === '*' && day === '*' && month === '*' && week === '*') return `Every ${min.slice(2)} minutes`
	if (/^\d+$/.test(min) && hour === '*' && day === '*' && month === '*' && week === '*') return 'Every hour'
	if (/^\d+$/.test(min) && /^\*\/\d+$/.test(hour) && day === '*' && month === '*' && week === '*') return `Every ${hour.slice(2)} hours`
	if (at && day === '*' && month === '*') {
		if (week === '*') return `Every day${at}${zone}`
		if (week === '1-5') return `Weekdays${at}${zone}`
		if (/^[0-7](,[0-7])*$/.test(week)) return `${week.split(',').map(n => days[n]).join(', ')}${at}${zone}`
	}
	if (at && /^\d+$/.test(day) && /^\d+$/.test(month) && week === '*') {
		return `${new Date(2000, month - 1, day).toLocaleDateString([], { month: 'short', day: 'numeric' })}${at}${zone}`
	}
	return r.cron ? `${r.cron}${zone}` : ''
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
	const head = el('div', { className: 'profile' }, portrait(b, 'profile'),
		el('h2', {}, b.name, el('button', { className: 'round edit-name', ariaLabel: 'Edit name and label', title: 'Edit name and label', disabled: !d || !!data?.saving, onclick: () => startEdit(b) }, svg('M4 20h4L19 9l-4-4L4 16z'))),
		d?.title ? el('span', { className: 'label', textContent: d.title }) : null,
		data?.saving ? el('span', { className: 'label thinking', textContent: `${b.name} is saving the change` }) : null,
		el('div', { className: 'tabs', role: 'tablist' }, tabButton('Activity'), tabButton('Library')))
	const sections = []
	if (editForm?.dataset.bot !== b.id) editForm = null
	if (editForm) sections.push(editForm)
	if (tab === 'Activity') {
		// Grok Bot's order: routines, then the bot's computer. Routines come from the backup, so a
		// bot whose plugin doesn't list them yet looks like a bot without any.
		const clock = () => svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2')
		const routines = d?.routines ?? []
		const flip = async (r, enabled) => {
			const response = await fetch(`/api/${b.id}/routine`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ id: r.id, enabled }) }).catch(() => null)
			info[b.id] = { ...info[b.id], ...(response?.ok ? { saving: (await response.json()).id, routineError: '' } : { routineError: `Couldn't send the change to ${b.name}.` }) }
			renderDetails()
		}
		const awake = b.working || chats[b.id]?.working
		sections.push(el('h4', { textContent: 'Routines' }),
			el('div', { className: 'group routines' }, ...(routines.length
				? routines.map(r => {
					const on = r.state === 'enabled'
					return el('div', { className: 'item' }, el('span', { className: 'chip' }, clock()), el('div', {}, r.name, el('small', { textContent: `${runsWhen(r)}${on ? '' : ' · Paused'}` })),
						el('button', { className: `toggle${on ? ' on' : ''}`, role: 'switch', ariaChecked: String(on), ariaLabel: `${r.name} on`, disabled: !!data?.saving, onclick: () => flip(r, !on) }))
				})
				: [el('div', { className: 'item' }, el('span', { className: 'chip' }, clock()), el('div', {}, 'No routines yet', el('small', { textContent: `Ask ${b.name} in chat to create one` })))])),
			...(data?.routineError ? [el('p', { className: 'error', role: 'alert', textContent: data.routineError })] : []),
			el('h4', { textContent: 'Computer' }),
			el('div', { className: 'group' }, el('div', { className: 'item' },
				el('div', {}, "Bot's computer", el('small', { textContent: [awake ? 'Awake' : 'Asleep', data?.size].filter(Boolean).join(' · ') })),
				el('span', { className: `screen${awake ? ' awake' : ''}`, ariaHidden: 'true' }, puck(b)))),
			el('h4', { textContent: 'Puck' }),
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
		: `From the backup ${b.name} saved ${when(d.saved)}.`
	const focused = document.activeElement
	pane.replaceChildren(
		el('button', { className: 'round manage-open', ariaLabel: 'Manage', title: 'Manage', onclick: () => openManage() }, svg(ICONS.gear)),
		el('button', { className: 'round close', ariaLabel: 'Close details', onclick: toggleDetails }, svg('M6 6l12 12M18 6 6 18')),
		head, ...sections, el('p', { className: 'later', textContent: note }))
	if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true })
}

// Connect apps: Grok Bot's plugin catalog, filled with what the bots use through Amp: remote MCP
// servers as connectors, and Amp plugins and skills, shown as Pucks. The server never sends
// account names. Connect, Reconnect and new connectors open Amp's own pages; Uninstall waits.
const AMP_SETTINGS = 'https://ampcode.com/settings'
const apps = { page: 'top', key: null, query: '', chip: 'All', more: {}, data: null, tools: {} }
const CATEGORIES = { linear: 'Productivity', deepwiki: 'Developer tools' }
const plural = (n, word) => n ? `${n} ${word}${n === 1 ? '' : 's'}` : ''
function appList() {
	const d = apps.data
	if (!d) return []
	const skills = (list, more = []) => [plural(more[0], 'tool'), plural(more[1], 'command'), plural(list.length, 'skill')].filter(Boolean).join(', ')
	return [
		...d.servers.map(s => ({ key: `mcp:${s.id}`, name: s.name, server: s, category: CATEGORIES[s.name.toLowerCase()] ?? 'Connectors',
			state: s.connected && s.enabled ? 'connected' : 'connect', counts: '1 connector', description: `${plural(s.tools, 'tool')} from ${s.host}` })),
		...d.plugins.map(p => ({ key: `plugin:${p.name}`, name: p.name, plugin: p, skills: p.skills, category: 'Amp plugins',
			state: p.state === 'active' ? 'added' : 'off', counts: skills(p.skills, [p.tools.length, p.commands.length]) || 'Plugin', description: `${skills(p.skills, [p.tools.length, p.commands.length]) || 'Amp plugin'} from ${p.source}` })),
		...(d.official.length ? [{ key: 'amp', name: 'Amp', skills: d.official, category: 'Amp plugins', state: 'added', counts: plural(d.official.length, 'skill'), description: "Skills that come with Amp" }] : []),
	]
}
// Connectors get a letter tile, as Grok Bot shows apps without a logo; Amp plugins get a Puck.
function appIcon(item, cls = '') {
	if (item.server) return el('span', { className: `tile letter ${cls}`, textContent: item.name[0].toUpperCase() })
	const ids = Object.keys(PUCKS)
	let hash = 0
	for (const char of item.key === 'amp' ? 'classic' : item.name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
	return el('span', { className: `tile ${cls}` }, puck({ puck: item.key === 'amp' ? 'classic' : ids[hash % ids.length] }))
}
function appState(item) {
	const tick = svg('m5 12 4 4 10-10')
	if (item.state === 'connected') return el('span', { className: 'ok' }, tick, 'Connected')
	if (item.state === 'added') return el('span', { className: 'ok added' }, tick, 'Added')
	if (item.server?.reconnect) return el('a', { className: 'pill-button', href: item.server.reconnect, target: '_blank', rel: 'noopener', textContent: 'Connect', onclick: e => e.stopPropagation() })
	return el('span', { className: 'ok off', textContent: 'Off' })
}
async function loadApps(fresh = false) {
	const response = await fetch(`/api/apps${fresh ? '?fresh' : ''}`).catch(() => null)
	apps.data = response?.ok ? await response.json() : { servers: [], plugins: [], official: [], mine: [], error: 'The PuckBot server is not reachable.' }
	if (!$('apps').hidden) renderApps()
}
function openApps(page = 'top') {
	closeMenu()
	Object.assign(apps, { page, key: null, query: '', chip: 'All', more: {} })
	$('apps').hidden = false
	loadApps(!apps.data)
	renderApps()
	if (page === 'top') $('apps').querySelector('.search input')?.focus()
}
function closeApps() { $('apps').hidden = true }
function openApp(key) {
	Object.assign(apps, { page: 'app', key, more: {} })
	renderApps()
	const item = appList().find(i => i.key === key)
	if (item?.server && !apps.tools[item.server.id]) {
		fetch(`/api/apps?tools=${encodeURIComponent(item.server.id)}`).then(r => r.ok ? r.json() : { tools: [], error: 'not found' }).catch(() => ({ tools: [], error: 'unreachable' }))
			.then(result => { apps.tools[item.server.id] = result; if (apps.key === key) renderApps() })
	}
}
function renderApps() {
	const box = $('apps').firstElementChild
	const items = appList()
	const close = el('button', { className: 'round close', ariaLabel: 'Close', onclick: closeApps }, svg('M6 6l12 12M18 6 6 18'))
	const appRow = item => el('div', { className: 'app', role: 'button', tabIndex: 0, onclick: () => openApp(item.key), onkeydown: e => { if (e.key === 'Enter') openApp(item.key) } },
		appIcon(item), el('div', { className: 'text' }, el('b', { textContent: item.name }), el('small', { textContent: apps.page === 'manage' ? item.counts : item.description })), appState(item))
	const loading = !apps.data ? [el('p', { className: 'later', textContent: 'Loading your apps' })] : apps.data.error ? [el('p', { className: 'later', textContent: `Couldn't read your apps: ${apps.data.error}` })] : []
	// Redraws keep the scroll position and the cursor in the search field.
	const focused = document.activeElement
	const searching = !!focused?.closest?.('#apps .search')
	const keep = box.dataset.page === apps.page && box.dataset.key === String(apps.key) ? box.querySelector('.scroll')?.scrollTop ?? 0 : 0
	const scroller = el('div', { className: 'scroll' })
	const bar = el('div', { className: 'bar' })
	scroller.onscroll = () => bar.classList.toggle('shown', scroller.scrollTop > 60)

	if (apps.page === 'app') {
		const item = items.find(i => i.key === apps.key)
		if (!item) { apps.page = 'top'; return renderApps() }
		bar.textContent = item.name
		const s = item.server
		const group = (title, count, ...rows) => [el('h5', {}, title, count === undefined ? null : el('span', { className: 'count', textContent: String(count) })), el('div', { className: 'set' }, ...rows)]
		const line = (icon, title, sub, ...rest) => el('div', { className: 'line-item' }, icon ? svg(icon) : null, el('div', { className: 'text' }, el('span', { textContent: title }), sub ? el('small', { textContent: sub }) : null), ...rest)
		const listed = (name, rows, shown = 5) => apps.more[name] || rows.length <= shown + 1 ? rows : [...rows.slice(0, shown), el('div', { className: 'more' }, el('button', { textContent: `${rows.length - shown} more`, onclick: () => { apps.more[name] = true; renderApps() } }))]
		const book = 'M4 5a2 2 0 0 1 2-2h5v17H6a2 2 0 0 0-2 2zM20 5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2z'
		const plug = 'M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0zM12 16v5'
		const sections = []
		if (s?.auth === 'oauth') {
			sections.push(...group('Accounts', undefined, el('div', { className: 'line-item' }, el('div', { className: 'text' }, el('span', { textContent: 'default' })),
				el('span', { className: s.connected ? 'status good' : 'status', textContent: s.connected ? 'Connected' : 'Not connected' }),
				s.reconnect ? el('a', { className: 'pill-button', href: s.reconnect, target: '_blank', rel: 'noopener', textContent: s.connected ? 'Reconnect' : 'Connect' }) : null)))
		}
		if (s) {
			sections.push(...group('Apps', 1, line(plug, s.name.toLowerCase(), 'Connector')))
			const list = apps.tools[s.id]
			const writes = list?.tools.filter(t => t.writes === true) ?? []
			const reads = list?.tools.filter(t => t.writes === false) ?? []
			const unmarked = list?.tools.filter(t => t.writes === null) ?? []
			const perm = (name, tools) => {
				const open = !!apps.more[`perm:${name}`]
				return [el('div', { className: 'line-item perm' },
					el('button', { className: 'expand', ariaExpanded: String(open), onclick: () => { apps.more[`perm:${name}`] = !open; renderApps() } }, svg(open ? 'm6 9 6 6 6-6' : 'm9 6 6 6-6 6'), el('b', { textContent: name }), el('span', { className: 'count', textContent: String(tools.length) })),
					el('span', { className: 'pick' }, el('select', { disabled: true, ariaLabel: `${name} permission` }, el('option', { textContent: 'Always allow' })))),
					...(open ? tools.map(t => line(null, t.title, t.description)) : [])]
			}
			sections.push(...(list ? group('Tool permissions', undefined, ...(list.error && !list.tools.length ? [line(null, "Couldn't list the tools", list.error)] : [['Writes', writes], ['Reads', reads], ['Not marked', unmarked]].filter(([, tools]) => tools.length).flatMap(([name, tools]) => perm(name, tools))))
				: group('Tool permissions', undefined, line(null, 'Loading tools'))),
				el('p', { className: 'note', textContent: 'Bots use these tools as your Amp settings allow.' }))
		}
		if (item.plugin?.tools.length) sections.push(...group('Tools', item.plugin.tools.length, ...listed('tools', item.plugin.tools.map(t => line(plug, t, 'Tool')))))
		if (item.plugin?.commands.length) sections.push(...group('Commands', item.plugin.commands.length, ...listed('commands', item.plugin.commands.map(c => line(null, c, 'Command palette')))))
		if (item.skills?.length) sections.push(...group('Skills', item.skills.length, ...listed('skills', item.skills.map(k => line(book, k.name, k.description)))))
		const info = [
			['Capabilities', s ? plural(s.tools, 'tool') : item.counts],
			['Developer', s ? s.host.replace(/^mcp\./, '') : item.key === 'amp' ? 'Amp' : 'You'],
			['Category', item.category],
			...(s ? [['Website', s.host.replace(/^mcp\./, '')]] : []),
			['Availability', item.plugin?.source ?? (s ? 'Personal' : 'Built in')],
			...(s?.checked ? [['Last checked', new Date(s.checked).toLocaleDateString([], { dateStyle: 'medium' })]] : []),
		]
		sections.push(...group('Information', undefined, ...info.map(([k, v]) => el('div', { className: 'line-item' }, el('div', { className: 'text', textContent: k }), el('span', { className: 'value', textContent: v })))))
		scroller.append(
			el('div', { className: 'hero' }, appIcon(item, 'big'), el('h2', { textContent: item.name }),
				item.key === 'amp' ? null : el('button', { className: 'pill-button', disabled: true, title: 'Remove it in Amp settings', textContent: 'Uninstall' })),
			el('p', { className: 'about', textContent: s ? `Remote MCP server at ${s.host}. Your bots use its tools through Amp.` : item.key === 'amp' ? 'The skills Amp itself ships. Every bot can load them.' : `Amp plugin from ${item.plugin.source}. Your bots run it in every turn.` }),
			...sections)
		box.replaceChildren(el('div', { className: 'top' }, el('button', { className: 'round', ariaLabel: 'Back', onclick: () => { apps.page = apps.from ?? 'top'; renderApps() } }, svg('m14 6-6 6 6 6')), close), bar, scroller)
	} else if (apps.page === 'manage') {
		apps.from = 'manage'
		bar.textContent = 'Manage'
		const mine = apps.data?.mine ?? []
		scroller.append(el('h2', { textContent: 'Manage plugins and skills' }), ...loading,
			el('h5', { textContent: 'Installed' }), el('div', { className: 'grid' }, ...items.map(appRow)),
			el('h5', { textContent: 'Private skills' }),
			el('div', { className: 'set' }, ...(mine.length ? mine.map(k => el('div', { className: 'line-item' }, svg('M4 5a2 2 0 0 1 2-2h5v17H6a2 2 0 0 0-2 2zM20 5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2z'), el('div', { className: 'text' }, el('span', { textContent: k.name }), el('small', { textContent: k.description }))))
				: [el('div', { className: 'line-item' }, el('div', { className: 'text' }, el('span', { textContent: 'No private skills yet' })))])))
		box.replaceChildren(el('div', { className: 'top' }, el('button', { className: 'crumb', onclick: () => { apps.page = 'top'; renderApps() } }, svg('m14 6-6 6 6 6'), 'Connect apps'), close), bar, scroller)
	} else {
		apps.from = 'top'
		const q = apps.query.trim().toLowerCase()
		const installed = items.filter(i => i.state === 'connected' || i.state === 'added')
		const input = el('input', { value: apps.query, placeholder: 'Search across apps and skills', ariaLabel: 'Search across apps and skills',
			oninput: e => { apps.query = e.target.value; renderApps() }, onkeydown: e => { if (e.key === 'Escape' && apps.query) { e.stopPropagation(); apps.query = ''; renderApps() } } })
		const matches = q ? items.filter(i => [i.name, i.description, ...(i.skills ?? []).map(k => k.name), ...(i.plugin?.tools ?? [])].some(t => t.toLowerCase().includes(q))) : []
		const search = el('div', { className: 'searchrow' },
			el('label', { className: 'search' }, svg('M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM16 16l4 4'), input,
				q ? el('button', { type: 'button', className: 'clear', textContent: 'Clear', onclick: () => { apps.query = ''; renderApps() } }) : null),
			el('a', { className: 'pill-button ext', href: AMP_SETTINGS, target: '_blank', rel: 'noopener' }, 'Amp settings', svg('M7 17 17 7M9 7h8v8')),
			q ? el('div', { className: 'results' }, el('h6', { textContent: 'Plugins' }), ...(matches.length
				? matches.map(i => el('button', { className: 'result', onclick: () => openApp(i.key) }, appIcon(i, 'small'), el('span', { textContent: i.name }), svg('m9 6 6 6-6 6')))
				: [el('p', { className: 'later', textContent: 'No apps or skills match' })])) : null)
		const categories = [...new Set(items.map(i => i.category))]
		const chips = el('div', { className: 'chips' }, ...['All', ...categories].map(c => el('button', { textContent: c, ariaPressed: String(apps.chip === c), onclick: () => { apps.chip = c; renderApps() } })))
		const shown = apps.chip === 'All' ? categories : [apps.chip]
		scroller.append(
			el('div', { className: 'head' }, el('h2', { textContent: 'Connect apps' }),
				el('button', { className: 'connected', onclick: () => { apps.page = 'manage'; renderApps() } },
					el('span', { className: 'stack' }, ...installed.slice(0, 4).map(i => appIcon(i, 'mini'))), `${installed.length} connected`, svg('m9 6 6 6-6 6'))),
			search, chips, ...loading,
			...shown.flatMap(c => [el('h5', { textContent: c }), el('div', { className: 'grid' }, ...items.filter(i => i.category === c).map(appRow))]),
			el('div', { className: 'custom' }, el('a', { className: 'pill-button', href: AMP_SETTINGS, target: '_blank', rel: 'noopener', textContent: 'Add a custom connector' })))
		box.replaceChildren(close, scroller)
	}
	box.dataset.page = apps.page
	box.dataset.key = String(apps.key)
	scroller.scrollTop = keep
	scroller.onscroll()
	if (searching) { const input = box.querySelector('.search input'); input?.focus(); input?.setSelectionRange(input.value.length, input.value.length) }
	else if (focused?.isConnected) focused.focus({ preventScroll: true })
}

// Manage: Grok Bot's full-width page for one bot, in place of the chat. The banner takes the bot's color.
// General shows the accounts the bot was told it uses; Knowledge shows its saved skills and pages.
function openManage(manageTab = 'General') {
	state.manage = true
	state.manageTab = manageTab
	state.details = false
	if (!info[state.open]) loadDetails(state.open)
	render()
}
function closeManage() { state.manage = false; render(); $('input').focus() }
// Puts a request for the open bot in the message box, ready to finish and send.
function askChat(text) {
	closeManage()
	$('input').value = text
	$('input').oninput()
}
// The description is edited in place, as in Grok Bot: click it, type, Enter saves and Escape cancels.
function describe(b, input) {
	const d = info[b.id]?.details
	const value = input.value.trim()
	state.describing = false
	if (!d || value === d.description) return renderManage()
	fetch(`/api/${b.id}/profile`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ publicDescription: value }) })
		.then(async response => {
			if (response.ok) info[b.id] = { ...info[b.id], saving: (await response.json()).id, manageError: '' }
			else info[b.id] = { ...info[b.id], manageError: "Couldn't send the change. Keep it under 140 characters." }
			renderManage()
		})
		.catch(() => { info[b.id] = { ...info[b.id], manageError: "Couldn't reach the PuckBot server." }; renderManage() })
}
function renderManage() {
	const page = $('manage')
	page.hidden = !state.manage
	document.body.classList.toggle('managing', !!state.manage)
	if (!state.manage) return
	const b = bot(state.open)
	if (!b) return
	const data = info[b.id]
	const d = data?.details
	const tab = state.manageTab ?? 'General'
	const tabButton = name => el('button', { textContent: name, role: 'tab', ariaSelected: String(tab === name), onclick: () => { state.manageTab = name; renderManage() } })
	const row = (icon, title, sub, ...rest) => el('div', { className: 'item' }, icon, el('div', {}, title, sub ? el('small', { textContent: sub }) : null), ...rest)
	let description
	if (state.describing) {
		description = el('input', { className: 'describe', value: d?.description ?? '', maxLength: 140, ariaLabel: 'One-line description', placeholder: 'Add a one-line description',
			onkeydown: e => { if (e.key === 'Enter') describe(b, e.target); else if (e.key === 'Escape') { e.stopPropagation(); state.describing = false; renderManage() } },
			onblur: e => { if (state.describing) describe(b, e.target) } })
	} else {
		description = el('button', { className: `describe${d?.description ? '' : ' empty'}`, disabled: !d || !!data?.saving,
			textContent: data?.saving ? `${b.name} is saving the change` : d?.description || 'Add a one-line description',
			onclick: () => { state.describing = true; renderManage(); page.querySelector('input.describe')?.focus() } })
	}
	const sections = []
	const plug = 'M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0zM12 16v5'
	const book = 'M4 5a2 2 0 0 1 2-2h5v17H6a2 2 0 0 0-2 2zM20 5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2z'
	// Grok Bot's Add menu. Bots save skills themselves, so both items hand the request to the chat.
	const add = () => el('button', { className: 'pill-button add-menu', onclick: e => {
		e.stopPropagation()
		const box = e.currentTarget.getBoundingClientRect()
		const mine = apps.data?.mine ?? []
		const menu = showItems([
			['New skill', 'M4 20h4L19 9l-4-4L4 16z', () => askChat('Save a new skill: ')],
			['Add from your skills', book, mine.length ? mine.map(k => [k.name, book, () => askChat(`Save my skill "${k.name}" to your library.`)]) : null],
		])
		place(menu, box.right - menu.offsetWidth, box.bottom + 6)
	} }, 'Add', svg('m6 9 6 6 6-6'))
	if (!d) {
		sections.push(el('p', { className: 'later', textContent: !data?.loaded ? 'Loading from the backup' : data.error || `${b.name} has no backup PuckBot can read.` }))
	} else if (tab === 'General') {
		// The accounts the bot was told it uses, then Grok Bot's note that your own connectors count too.
		const accounts = d.accounts.split(/[,;\n]+/).map(a => a.trim()).filter(Boolean)
		sections.push(el('h4', {}, "Bot's connectors", el('button', { className: 'aside', textContent: 'Connect apps', onclick: () => openApps() })),
			el('div', { className: 'group' },
				...accounts.map(a => row(el('span', { className: 'chip' }, svg(plug)), a, 'Account the bot uses')),
				row(el('span', { className: 'chip' }, svg(plug)), 'Your own connectors are also used by this Bot')))
	} else {
		const skills = d.library.filter(e => e.kind === 'skill')
		const pages = d.library.filter(e => e.kind === 'page')
		sections.push(el('h4', {}, 'Skills', skills.length ? add() : null),
			el('div', { className: 'group' }, ...(skills.length
				? skills.map(e => row(el('span', { className: 'chip' }, svg(book)), e.name, e.description))
				: [row(el('span', { className: 'chip' }, svg(book)), 'No saved skills yet', 'Skills teach this Bot how to handle repeated tasks', add())])))
		if (pages.length) sections.push(el('h4', { textContent: 'Pages' }),
			el('div', { className: 'group' }, ...pages.map(e => row(el('span', { className: 'chip' }, svg('M6 3h9l4 4v14H6zM14 3v5h5')), e.name, e.description))))
		// Every bot also uses the owner's skills, Amp's built-in ones and those from plugins, as Connect apps lists them.
		apps.data ?? (apps.loading ??= loadApps().then(renderManage))
		const counts = apps.data && [apps.data.mine.length, apps.data.official.length, apps.data.plugins.reduce((n, p) => n + p.skills.length, 0)]
		sections.push(el('p', { className: 'note' }, counts
			? `${b.name} can use ${counts[0] + counts[1] + counts[2]} more skills: ${counts[0]} of your own, ${counts[1]} built in, and ${counts[2]} from connected apps · `
			: `${b.name} can also use your skills and those from connected apps · `,
			el('button', { className: 'link', textContent: 'Manage skills', onclick: () => openApps('manage') })))
	}
	const focused = document.activeElement
	page.style.setProperty('--banner', ACCENTS[puckFor(b)])
	page.replaceChildren(
		el('div', { className: 'top' },
			el('button', { className: 'share', disabled: true, textContent: 'Share' }),
			el('button', { className: 'round shut', ariaLabel: 'Close', title: 'Close', onclick: closeManage }, svg('M6 6l12 12M18 6 6 18'))),
		el('div', { className: 'banner' }),
		el('div', { className: 'body' },
			portrait(b, 'manage'),
			el('h1', { textContent: b.name }),
			description,
			el('p', { className: 'private' }, svg('M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z'), 'Private to you'),
			data?.manageError ? el('p', { className: 'error', role: 'alert', textContent: data.manageError }) : null,
			el('div', { className: 'tabs', role: 'tablist' }, tabButton('General'), tabButton('Knowledge')),
			...sections,
			d ? el('p', { className: 'later', textContent: `From the backup ${b.name} saved ${new Date(d.saved).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` }) : null))
	if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true })
}

function svg(d) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
	node.setAttribute('viewBox', '0 0 24 24')
	node.innerHTML = `<path d="${d}"/>`
	return node
}

function render() { renderSidebar(); renderChat(); renderDetails(); renderManage() }

// The bots in sidebar order: home first, then the visible rows. Ctrl+1–9 and Alt+↑/↓ follow it.
const order = () => {
	const { home, pinned, listed, groups } = layout()
	return [home, ...pinned, ...(sections.length ? groups.flatMap(g => collapsed.has(g.s.id) ? [] : g.bots) : listed)].filter(Boolean)
}
function select(id, how = 'go') {
	// Back and forward (Ctrl+[ and Ctrl+]) step through the bots opened before, like a browser.
	if (id !== state.open && how === 'go') { state.back.push(state.open); state.forward = [] }
	state.open = id
	history.replaceState(null, '', id === HOME ? '/' : `/?bot=${encodeURIComponent(id)}`)
	$('convo').hidden = true
	state.manage = false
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
	const { messages, through, working, names, cards, closed, reactions } = await response.json()
	const chat = chatFor(id)
	Object.assign(chat, { messages, working, names, cards, closed, reactions })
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
	if (e.type === 'reactions') {
		chat.reactions = e.reactions
		return void (id === state.open && renderChat())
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
	const [response, saved] = await Promise.all([fetch('/api/'), fetch('/api/sections').catch(() => null)])
	state.release = response.headers.get('x-puckbot-version') ?? ''
	state.voices = (response.headers.get('x-puckbot-dictation') ?? '').split(',').filter(Boolean)
	state.live = response.headers.get('x-puckbot-live') ?? ''
	showDictate()
	const list = await response.json()
	if (saved?.ok && !savingSections) sections = await saved.json()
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

// Sidebar choices live on the server, so the phone and the desktop agree.
async function setPref(b, change) {
	Object.assign(b, change)
	renderSidebar()
	const response = await fetch(`/api/${b.id}/prefs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify(change) }).catch(() => null)
	if (response?.ok) Object.assign(b, await response.json())
	renderSidebar()
}
// Unread here means "the newest reply is unseen", as Grok Bot's Mark as unread does.
const toggleUnread = b => (unread(b) ? markSeen(b) : markSeen(b, b.replies - 1))
function rename(b) {
	select(b.id)
	state.details = true
	state.tab = 'Activity'
	startEdit(b)
}
function menu(event, b) {
	event.preventDefault()
	const home = b.id === (bot(HOME) ?? bots[0])?.id
	const items = [
		// Pinned bots have no Move to, as in Grok Bot; home can't be pinned.
		...(b.hidden ? [] : b.pinned ? [['Unpin', ICON_PIN, () => setPref(b, { pinned: false })]] : [
			['Pin', ICON_PIN, home ? null : () => setPref(b, { pinned: true })],
			home ? ['Move to new section', ICON_NEW_SECTION, null]
				: !sections.length ? ['Move to new section', ICON_NEW_SECTION, () => createSection(0, b)]
				: ['Move to', ICON_FOLDER, [
					...sections.map(s => [s.id ? s.name : 'Unassigned', b.section === s.id ? 'm5 12 5 5 9-10' : ICON_FOLDER, () => { if (b.section !== s.id) setPref(b, { section: s.id }) }]),
					'-', ['Create section', ICON_NEW_SECTION, () => createSection(0, b)]]],
		]),
		[unread(b) ? 'Mark as read' : 'Mark as unread', 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z', b.replies ? () => toggleUnread(b) : null],
		['New window', 'M4 7h12v12H4zM8 3h12v12', () => open(`/?bot=${encodeURIComponent(b.id)}`, '_blank', 'noopener')], '-',
		...(b.pinned && !b.hidden ? [] : [['Rename Bot', 'M4 20h4L19 9l-4-4L4 16z', () => rename(b)], '-']),
		['Copy conversation ID', 'M8 8h12v12H8zM4 16V4h12', () => navigator.clipboard?.writeText(b.thread)], '-',
		b.hidden ? ['Show in sidebar', 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', () => setPref(b, { hidden: false })]
			: ['Hide from sidebar', 'M3 3l18 18M10.6 6.1A9 9 0 0 1 21 12a10 10 0 0 1-2.3 3M6.6 6.6A10 10 0 0 0 3 12a9 9 0 0 0 11.4 5.9', home ? null : () => setPref(b, { hidden: true })],
		['Delete', 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', null, 'danger'],
	]
	showMenu(items, event.clientX, event.clientY)
}

// Items: '-' for a divider, ['sub', text] for a muted line, or [label, icon path, action, class].
function showMenu(items, x, y, above = false) { place(showItems(items), x, y, above) }
// An action that is itself a list of items opens a second menu beside the item, on hover or click.
const menuNodes = items => items.map(item => item === '-' ? el('hr')
	: item[0] === 'sub' ? el('span', { className: 'sub', textContent: item[1] })
	: Array.isArray(item[2]) ? submenu(item)
	: el('button', {
		className: item[3] || '', role: 'menuitem', disabled: !item[2],
		onclick: () => { closeMenu(); item[2](); render() },
	}, svg(item[1]), item[0]))
function submenu([label, icon, items]) {
	const button = el('button', { className: 'more', role: 'menuitem', ariaHasPopup: 'menu' }, svg(icon), label, svg('m9 6 6 6-6 6'))
	button.onclick = button.onmouseenter = e => {
		e.stopPropagation()
		if ($('menu').querySelector('.submenu')?.dataset.for === label) return
		$('menu').querySelector('.submenu')?.remove()
		const sub = el('div', { className: 'submenu', role: 'menu' }, ...menuNodes(items))
		sub.dataset.for = label
		sub.style.top = `${button.offsetTop - 6}px`
		$('menu').append(sub)
		// Near the window's right edge, the second menu opens to the left instead.
		if (sub.getBoundingClientRect().right > innerWidth - 8) sub.classList.add('left')
	}
	return button
}
function showItems(items) {
	$('menu').replaceChildren(...menuNodes(items))
	for (const item of $('menu').querySelectorAll(':scope > button:not(.more)')) item.onmouseenter = () => $('menu').querySelector('.submenu')?.remove()
	$('menu').hidden = false
	return $('menu')
}
function place(node, x, y, above = false) {
	const box = node.getBoundingClientRect()
	node.style.left = `${Math.max(8, Math.min(x, innerWidth - box.width - 8))}px`
	node.style.top = `${above ? Math.max(8, y - box.height - 8) : Math.min(y, innerHeight - box.height - 8)}px`
}

const project = 'https://github.com/5omeOtherGuy/puckbot'
const changelog = `${project}/blob/main/CHANGELOG.md`
// Account menu, in Grok Bot's order. Items PuckBot has no equivalent for stay visible but disabled.
function accountMenu(event) {
	event.stopPropagation()
	if (!$('menu').hidden) return closeMenu()
	if (!usageData) loadUsage()
	const box = $('account').getBoundingClientRect()
	const menu = showItems([
		['Amp' + (usageData?.bots ? ` · ${dollars(usageData.bots.reduce((n, r) => n + (r.usage?.cost ?? 0), 0))} since Monday` : ''), 'M4 18a8 8 0 1 1 16 0M12 18l4-5', () => openSettings('Usage')],
		'-',
		['Get the iOS App', 'M8 3h8v18H8zM11 18h2', null],
		['Changelog', 'M6 4h12v16H6zM9 8h6M9 12h6M9 16h4', () => window.open(changelog, '_blank', 'noopener,noreferrer')],
		['Support', 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11', [
			['Help center', 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5V14M12 17h.01', () => window.open(`${project}#readme`, '_blank', 'noopener,noreferrer')],
			['Keyboard shortcuts', ICONS.keys, openShortcuts],
			['Send feedback', 'M4 6h16v12H4zM4 7l8 6 8-6', sendFeedback],
			['About', 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01', () => openSettings('General')],
		]],
		['Settings', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4', () => openSettings('General')],
		'-',
		['Add account', 'M12 5v14M5 12h14', null],
		['Sign out', 'M15 12H4M8 8l-4 4 4 4M14 4h6v16h-6', null],
	])
	place(menu, box.left, box.top, true)
}

// Settings, with Grok Bot's six tabs. v1 fills General and Bot; the rest say what comes later.
// General settings belong to this device, as in Grok Bot; the Bot tab changes the bot itself.
const settings = Object.assign({ theme: '', accent: 'bot', ctrlEnter: false, spell: true, dictation: '', voice: '' }, JSON.parse(localStorage.puckbotSettings || '{}'))
delete settings.zone
const DICTATION = [['', `Browser language (${new Intl.DisplayNames([navigator.language], { type: 'language' }).of(navigator.language)})`],
	...[['de-DE', 'Deutsch'], ['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['es-ES', 'Español'], ['fr-FR', 'Français'], ['it-IT', 'Italiano'],
		['nl-NL', 'Nederlands'], ['pl-PL', 'Polski'], ['pt-BR', 'Português (Brasil)'], ['tr-TR', 'Türkçe']]]
function save() { localStorage.puckbotSettings = JSON.stringify(settings); applySettings() }
function applySettings() {
	document.documentElement.style.colorScheme = settings.theme
	document.body.classList.toggle('mono', settings.accent === 'black')
	document.body.classList.toggle('compact', !!settings.compact)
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
		...options.map(([v, text, off]) => el('option', { value: v, textContent: text, selected: v === value, disabled: Boolean(off) })))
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
// Settings › Usage: what the bots used through Amp since Monday, in dollars. Grok Bot shows a share
// of a weekly limit that resets; Amp has neither, so the page claims no limit or reset. The server
// reads it at most every ten minutes.
let usageData
async function loadUsage(fresh = false) {
	const response = await fetch(`/api/usage${fresh ? '?fresh' : ''}`).catch(() => null)
	usageData = response?.ok ? await response.json() : { error: 'The PuckBot server is not reachable.', bots: [], days: [] }
	if (!$('modal').hidden && tab === 'Usage') renderSettings()
}
const dollars = n => `$${n.toFixed(2)}`
const share = n => `${n >= 10 || n === 0 ? Math.round(n) : n.toFixed(1)}%`
const day = (iso, opts = { month: 'short', day: 'numeric' }) => new Date(iso).toLocaleDateString([], opts)
function usagePage() {
	if (!usageData) { loadUsage(); return [el('p', { className: 'later', textContent: 'Loading usage' })] }
	if (usageData.error) return [el('p', { className: 'later', textContent: `Couldn't read usage: ${usageData.error}` })]
	const u = usageData
	const rows = u.bots.filter(r => r.usage?.cost > 0).sort((a, c) => c.usage.cost - a.usage.cost)
	const sum = key => u.bots.reduce((n, r) => n + (r.usage?.[key] ?? 0), 0)
	const cost = sum('cost')
	const color = r => bot(r.id) ? ACCENTS[puckFor(bot(r.id))] : '#888'
	const failed = u.bots.filter(r => r.error)
	const link = (text, primary) => el('a', { className: `pill-button${primary ? ' go' : ''}`, href: AMP_SETTINGS, target: '_blank', rel: 'noopener', textContent: text })
	const since = day(u.start, { weekday: 'long', month: 'short', day: 'numeric' })
	// Stacked daily chart: one layer per bot, in the legend's order, across the whole week.
	const W = innerWidth < 600 ? 400 : 760, H = innerWidth < 600 ? 150 : 170, L = 44, B = 24, T = 8
	const max = Math.max(...u.days.map((_, i) => rows.reduce((n, r) => n + r.daily[i], 0)), 0.01)
	const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find(n => n * 3 >= max) ?? Math.ceil(max / 3)
	const top = step * 3
	const x = i => L + (W - L - 12) * (i + 0.5) / 7
	const y = v => T + (H - B - T) * (1 - v / top)
	const ns = 'http://www.w3.org/2000/svg'
	const sv = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); if (text !== undefined) n.textContent = text; return n }
	const chart = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': 'Cost per day by bot' })
	for (let k = 0; k <= 3; k++) {
		chart.append(sv('line', { x1: L, x2: W - 12, y1: y(step * k), y2: y(step * k), class: 'grid' }), sv('text', { x: L - 8, y: y(step * k) + 4, 'text-anchor': 'end' }, `$${step * k}`))
	}
	for (let i = 0; i < 7; i++) chart.append(sv('text', { x: x(i), y: H - 6, 'text-anchor': 'middle' }, day(new Date(Date.parse(u.start) + i * 86_400_000 + 43_200_000).toISOString(), W < 760 ? { weekday: 'short' } : undefined)))
	const base = u.days.map(() => 0)
	for (const r of rows) {
		const low = [...base], high = base.map((v, i) => v + r.daily[i])
		const pts = [...high.map((v, i) => `${x(i)},${y(v)}`), ...low.map((v, i) => `${x(i)},${y(v)}`).reverse()]
		chart.append(sv('polygon', { points: pts.join(' '), fill: color(r), 'fill-opacity': '0.35' }), sv('polyline', { points: high.map((v, i) => `${x(i)},${y(v)}`).join(' '), stroke: color(r), fill: 'none', 'stroke-width': 2 }))
		high.forEach((v, i) => { base[i] = v })
	}
	const guide = sv('line', { y1: T, y2: H - B, class: 'guide', visibility: 'hidden' })
	const rings = sv('g', {})
	chart.append(guide, rings)
	const tip = el('div', { className: 'tip', hidden: true })
	const plot = el('div', { className: 'plot' }, chart, tip)
	plot.onmousemove = e => {
		const box = chart.getBoundingClientRect()
		const i = Math.round(((e.clientX - box.left) * W / box.width - L) / ((W - L - 12) / 7) - 0.5)
		if (i < 0 || i >= u.days.length || !rows.length) return plot.onmouseleave()
		guide.setAttribute('x1', x(i)); guide.setAttribute('x2', x(i)); guide.setAttribute('visibility', 'visible')
		let level = 0
		rings.replaceChildren(...rows.map(r => sv('circle', { cx: x(i), cy: y(level += r.daily[i]), r: 4, class: 'ring', stroke: color(r) })))
		tip.replaceChildren(el('b', { textContent: day(u.days[i]) }),
			...rows.map(r => el('div', {}, el('i', { style: `background:${color(r)}` }), el('span', { textContent: r.name }), el('span', { textContent: dollars(r.daily[i]) }))),
			el('div', { className: 'sum' }, el('span', { textContent: 'Total' }), el('span', { textContent: dollars(rows.reduce((n, r) => n + r.daily[i], 0)) })))
		tip.hidden = false
		tip.style.left = `${Math.min(x(i) * box.width / W + 12, box.width - 200)}px`
	}
	plot.onmouseleave = () => { tip.hidden = true; guide.setAttribute('visibility', 'hidden'); rings.replaceChildren() }
	return [
		el('h5', { textContent: 'Bot usage since Monday' }),
		el('div', { className: 'set usage' },
			el('p', { className: 'big', textContent: dollars(cost) }),
			el('p', { textContent: `of Amp usage by your bots since ${since}` }),
			el('p', { textContent: `${sum('requests').toLocaleString()} requests and ${Math.round(sum('runtimeMs') / 360_000) / 10} hours of bot computers` }),
			el('p', { textContent: sum('paid') ? `${dollars(sum('paid'))} of it came from paid credits.` : 'Amp reports no paid credits used.' }),
			el('div', { className: 'stack' }, ...rows.map(r => el('span', { style: `flex:${r.usage.cost};background:${color(r)}`, title: r.name }))),
			el('ul', { className: 'legend' }, ...rows.map(r => el('li', {}, el('span', {}, el('i', { style: `background:${color(r)}` }), r.name), el('b', { textContent: share(100 * r.usage.cost / cost) })))),
			rows.length ? plot : el('p', { className: 'later', textContent: 'No usage since Monday' }),
			...failed.map(r => el('p', { className: 'later', textContent: `Couldn't read ${r.name}: ${r.error}` }))),
		el('h5', { textContent: 'By bot' }),
		el('div', { className: 'set' }, ...(rows.length ? rows.map(r => row(r.name, el('span', { className: 'amount small', textContent: dollars(r.usage.cost) }),
			[`${r.usage.requests.toLocaleString()} requests`, `${Math.round(r.usage.runtimeMs / 360_000) / 10} h computer`, r.usage.models[0]?.name].filter(Boolean).join(' · ')))
			: [row('No bot used Amp since Monday')])),
		el('h5', { textContent: 'Credits and plan' }),
		el('div', { className: 'set' },
			row('Credits', link('Amp settings', true), 'Buy credits and set spending limits in Amp settings.'),
			row('Plan and billing', link('Manage plan'), 'Manage your plan, payment methods, and invoices in Amp settings')),
	]
}

// Settings › Account: Amp tells PuckBot only what its access token may do, not your name or email,
// so the profile card says how PuckBot signs in and sends the rest to Amp settings.
let accountData
async function loadAccount() {
	const response = await fetch('/api/account').catch(() => null)
	accountData = response?.ok ? await response.json() : { scopes: [], error: 'The PuckBot server is not reachable.' }
	if (!$('modal').hidden && tab === 'Account') renderSettings()
}
const SCOPES = [['threads:write', 'send your messages to bots'], ['threads.contents:read', 'read their conversations'], ['threads.meta:read', 'see your threads'], ['threads.meta:write', 'pin new bots']]
function accountPage() {
	if (!accountData) { loadAccount(); return [el('p', { className: 'later', textContent: 'Loading' })] }
	const can = SCOPES.filter(([scope]) => accountData.scopes.some(s => s.endsWith(scope))).map(([, words]) => words)
	const link = (text, href = AMP_SETTINGS) => el('a', { className: 'pill-button', href, target: '_blank', rel: 'noopener', textContent: text })
	return [
		el('h5', { className: 'split' }, 'Profile', el('button', { className: 'link', disabled: true, textContent: 'Add account' })),
		el('div', { className: 'set' }, el('div', { className: 'profile-row' },
			el('span', { className: 'initials big', textContent: 'A' }),
			el('label', {}, 'Amp account', el('small', { textContent: 'Personal · PuckBot signs in on this computer with your Amp access token' })),
			link('Manage account'))),
		el('div', { className: 'set top-gap' }, row('Access token', link('Access tokens', 'https://ampcode.com/settings/access-tokens'),
			accountData.error ? "Couldn't read the token's permissions from Amp."
				: can.length ? `PuckBot can ${can.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` : 'Amp reports no permissions for it.')),
		el('h5', { textContent: 'Connected accounts' }),
		el('div', { className: 'set' }, row('Apps your bots use', el('button', { className: 'pill-button', textContent: 'Open apps', onclick: () => { closeSettings(); openApps() } }),
			'Slack, Linear, GitHub and other accounts are connected in Amp and shown in Connect apps')),
	]
}

// Settings › Permissions: bots ask before acting through the coordinator, and "Always allow" on a card
// saves a rule. This lists those rules, as Grok Bot lists its exceptions, and removes them.
let permissionsData
async function loadPermissions() {
	const response = await fetch('/api/permissions').catch(() => null)
	permissionsData = response?.ok ? await response.json() : { desk: false, error: 'The PuckBot server is not reachable.', bots: [] }
	if (!$('modal').hidden && tab === 'Permissions') renderSettings()
}
async function removeRule(b, rule, button) {
	button.disabled = true
	button.textContent = 'Removing'
	const response = await fetch(`/api/${b.id}/cards`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' },
		body: JSON.stringify({ id: rule.id, action: 'revoke', tool: rule.tool, account: rule.account }) }).catch(() => null)
	if (!response?.ok) { button.textContent = 'Try again'; button.disabled = false; return }
	await loadPermissions()
}
function permissionsPage() {
	if (!permissionsData) { loadPermissions(); return [el('p', { className: 'later', textContent: 'Loading' })] }
	const { desk, error, bots: list } = permissionsData
	const served = list.filter(b => b.onDesk)
	const rules = served.flatMap(b => b.rules.map(rule => ({ b, rule })))
	const others = list.filter(b => !b.onDesk).map(b => b.name)
	const heading = (icon, text) => el('div', { className: 'rule-head' }, el('i', { className: icon }), text)
	return [
		el('h5', { textContent: 'Approvals' }),
		el('div', { className: 'set' }, select_('Review mode', 'ask', [['ask', 'Ask first']], () => {}, { disabled: true,
			sub: 'Bots ask you before they send mail, post or change your calendar. Always allow on a card saves a rule below.' })),
		...(!desk ? [el('p', { className: 'note', textContent: 'No coordinator is set up on this computer, so bots have no approvals to ask for here.' })]
			: error ? [el('p', { className: 'note', textContent: `Couldn't reach the coordinator: ${error}` })] : []),
		el('h5', { textContent: 'Exceptions' }),
		el('div', { className: 'set rules' }, heading('ask', 'Ask first'), el('div', { className: 'muted', textContent: 'Everything without a rule' })),
		el('div', { className: 'set rules' }, heading('never', 'Never ask'),
			...(rules.length ? rules.map(({ b, rule }) => {
				const button = el('button', { className: 'pill-button', textContent: 'Remove' })
				button.onclick = () => removeRule(b, rule, button)
				return row(String(rule.tool), button, [`To ${rule.id}`, rule.account, b.name].filter(Boolean).join(' · '))
			}) : [el('div', { className: 'muted', textContent: served.length ? 'No rules yet. Choose Always allow on an approval card to add one.' : 'No rules yet' })])),
		...(desk && others.length ? [el('p', { className: 'note', textContent: `${others.join(', ').replace(/, ([^,]*)$/, ' and $1')} ${others.length === 1 ? "isn't" : "aren't"} connected to the coordinator yet, so ${others.length === 1 ? 'it asks' : 'they ask'} in chat instead.` })] : []),
		el('div', { className: 'set top-gap' }, row('App permissions', el('button', { className: 'pill-button', textContent: 'Open apps', onclick: () => { closeSettings(); openApps() } }),
			'Bots use your Amp apps with the permissions you set in Amp')),
	]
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
				select_('Microphone', '', [['', 'System default']], () => {}, { disabled: true }),
				// Who turns speech into text. Providers the server has no key for are listed but greyed out.
				select_('Dictation', voice() ?? '', Object.entries(VOICES).map(([id, [name]]) => [id, voiceReady(id) ? name : `${name} · not set up`, !voiceReady(id)]),
					v => { settings.voice = v; save(); renderSettings(); showDictate() }, { sub: VOICES[voice()]?.[1] ?? "This browser can't record" }),
				// The browser's speech service hears one language at a time, so it needs to be told which.
				voice() === 'browser' ? select_('Dictation language', settings.dictation, DICTATION, v => { settings.dictation = v; save() },
					{ sub: 'Dictation understands only this language' }) : null),
			el('h5', { textContent: 'Updates' }),
			updates(),
		],
		Account: accountPage,
		Usage: usagePage,
		Permissions: permissionsPage,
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

// Add a bot: a name and job with the Amp project its thread starts in, which also holds its backup,
// or an existing thread and, optionally, its backup project for the details pane.
function openAdd() {
	closeMenu()
	const form = $('add').firstElementChild
	const field = (label, name, placeholder, required = true) => el('label', {}, label, el('input', { name, placeholder, required, maxLength: name === 'name' ? 40 : 200 }))
	const error = el('p', { className: 'error', hidden: true })
	const submit = el('button', { className: 'go', textContent: 'Add bot' })
	const job = el('textarea', { name: 'job', required: true, rows: 3, maxLength: 2000, placeholder: 'Plan my week, keep my reading list and remind me of deadlines.' })
	const project = field('Project (create it in Amp first)', 'project', 'https://ampcode.com/@you/bot-name')
	const existing = el('details', {}, el('summary', { textContent: 'Use an existing bot thread instead' }),
		field('Amp thread URL or ID', 'thread', 'https://ampcode.com/threads/T-…', false),
		field('Backup project (optional, fills the details pane)', 'backup', 'https://ampcode.com/@you/bot', false))
	const note = el('p', { textContent: 'A new bot gets a private, pinned Amp thread in an orb, in this project. Setup takes about a minute. Setup and messages count toward your Amp bill.' })
	existing.querySelector('summary').onclick = e => {
		e.preventDefault()
		existing.open = !existing.open
		job.disabled = job.parentElement.hidden = note.hidden = project.hidden = existing.open
		project.querySelector('input').disabled = existing.open
		existing.querySelector('[name=thread]').required = existing.open
		error.hidden = true
	}
	form.replaceChildren(
		el('h2', { textContent: 'Add a bot' }),
		el('button', { type: 'button', className: 'round close', ariaLabel: 'Close', onclick: closeAdd }, svg('M6 6l12 12M18 6 6 18')),
		field('Name', 'name', 'Primary'),
		el('label', {}, 'Job', job), project, existing, note,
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

// Ctrl+B narrows the sidebar to a rail of Pucks, as in Grok Bot. The choice belongs to this device.
function toggleCompact() {
	settings.compact = !settings.compact
	save()
}
// Reply and Ctrl+L put a quote above the composer; it goes out as a Markdown quote in front of the message.
function quote(text) {
	state.reply = text.trim().replace(/\s+/g, ' ').slice(0, 280)
	renderReply()
	$('input').focus()
}
function renderReply() {
	$('reply').hidden = !state.reply
	$('reply').replaceChildren(...(state.reply ? [svg('M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-2'), el('span', { textContent: state.reply }),
		el('button', { className: 'round', type: 'button', ariaLabel: 'Remove quote', onclick: () => { state.reply = ''; renderReply() } }, svg('M6 6l12 12M18 6 6 18'))] : []))
}

// Ctrl+/ lists Grok Bot's shortcuts in its order and wording. The ones PuckBot doesn't have yet are greyed out.
function openShortcuts() {
	closeMenu()
	const send = settings.ctrlEnter ? ['Send', [['Enter']], 'for new line', [['Ctrl', 'Enter']]] : ['Send', [['Shift', 'Enter']], 'for new line', [['Enter']]]
	const columns = [
		[['Essentials', [['Search', [['Ctrl', 'K'], ['Ctrl', 'Shift', 'F']], 'or'], ['New Bot', [['Ctrl', 'N']]], [send[0], send[3], , true, send[1], send[2]],
			['Go to Bot', [['Ctrl', '1–9']]], ['Compact sidebar', [['Ctrl', 'B']]], ['Settings', [['Ctrl', ',']]], ['Keyboard shortcuts', [['Ctrl', '/']]]]],
		 ['Chat', [['Focus chat', [['Ctrl', 'I']]], ['Find in chat', [['Ctrl', 'F']]], ['Mark as unread / read', [['Ctrl', 'Alt', 'U']]],
			['Dictate', [['Ctrl', 'D']], , canDictate(), null, 'Hold to talk'], ['Add selection to chat', [['Ctrl', 'L']]]]]],
		[['Navigation', [['Previous / next Bot', [['Alt', '↑'], ['Alt', '↓']], '/'], ['Back / forward', [['Ctrl', '['], ['Ctrl', ']']], '/'],
			['Switch Bots', [['Ctrl', '`']]]]],
		 ['Panels', [['Details', [['Ctrl', 'Alt', 'B']]], ['Skills', [['Ctrl', 'Shift', 'W']], , false], ['Connect apps', [['Ctrl', 'Shift', 'M']]]]],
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

// Ctrl+K: Bots first (unread ones on top), then Actions and Settings, each with an icon and a grey second line, as in Grok Bot.
const ICONS = {
	gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v2M12 19v2M3 12h2M19 12h2',
	bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4',
	keys: 'M3 7h18v10H3zM7 11h1M11 11h1M15 11h1M8 14h8',
	panel: 'M4 4h16v16H4zM15 4v16',
	rail: 'M4 4h16v16H4zM9 4v16',
	sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2',
	apps: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM16.75 13.5v6.5M13.5 16.75H20',
}
function paletteItems() {
	const q = state.query.toLowerCase()
	const current = bot(state.open)
	const shown = order()
	const list = [...shown, ...bots.filter(b => !shown.includes(b))].sort((a, b) => Number(unread(b) && b !== current) - Number(unread(a) && a !== current))
	const items = [
		...list.map(b => ({ group: 'Bots', label: b.name, bot: b, dot: unread(b) && b !== current, run: () => select(b.id) })),
		{ group: 'Actions', label: 'Add a bot', sub: 'Bots', icon: 'M12 5v14M5 12h14', run: openAdd },
		{ group: 'Actions', label: unread(current) ? 'Mark as read' : 'Mark as unread', sub: 'Current Bot', icon: ICONS.bell, run: () => toggleUnread(current) },
		{ group: 'Actions', label: state.details ? 'Close details' : 'Open details', sub: 'Current Bot', icon: ICONS.panel, run: toggleDetails },
		{ group: 'Actions', label: 'Manage', sub: 'Current Bot', icon: ICONS.gear, run: () => openManage() },
		{ group: 'Actions', label: 'Connect apps', sub: 'Plugins', icon: ICONS.apps, run: () => openApps() },
		{ group: 'Actions', label: 'Keyboard shortcuts', sub: 'Help', icon: ICONS.keys, run: openShortcuts },
		{ group: 'Actions', label: 'Compact sidebar', sub: 'View', icon: ICONS.rail, run: toggleCompact },
		...TABS.map(([name, icon]) => ({ group: 'Settings', label: name, sub: 'Settings', icon, run: () => openSettings(name) })),
		...[['', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([theme, name]) => ({ group: 'Settings', label: `Theme: ${name}`, sub: 'Appearance', icon: ICONS.sun, run: () => { settings.theme = theme; save() } })),
	]
	return items.filter(i => `${i.label} ${i.sub ?? ''}`.toLowerCase().includes(q))
}
function renderPalette() {
	const items = paletteItems()
	state.pick = Math.min(state.pick, Math.max(items.length - 1, 0))
	const nodes = []
	items.forEach((item, i) => {
		if (item.group !== items[i - 1]?.group) nodes.push(el('li', { className: 'group', textContent: item.group }))
		const button = el('button', { onclick: () => { closePalette(); item.run(); render() } },
			item.bot ? puck(item.bot) : svg(item.icon),
			el('span', {}, item.label, item.sub ? el('small', { textContent: item.sub }) : null),
			item.dot ? el('i', { className: 'dot', ariaLabel: 'Unread' }) : null)
		button.setAttribute('aria-selected', String(i === state.pick))
		nodes.push(el('li', {}, button))
	})
	if (!items.length) nodes.push(el('li', { className: 'group', textContent: 'No matches' }))
	$('results').replaceChildren(...nodes)
	$('results').querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
}
function openPalette() { state.query = ''; state.pick = 0; $('query').value = ''; $('palette').hidden = false; renderPalette(); $('query').focus() }
function closePalette() { $('palette').hidden = true }

$('composer').onsubmit = e => {
	e.preventDefault()
	const typed = $('input').value.trim()
	if (!typed) return
	const text = state.reply ? `${state.reply.split('\n').map(line => `> ${line}`).join('\n')}\n\n${typed}` : typed
	state.reply = ''
	renderReply()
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
// Dictate types what you say into the message box, with the provider chosen in Settings › General.
// The browser's speech recognition hears one language and, in Chrome, sends the audio to Google.
// The others record here and the server sends the recording on with its own key.
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition
const VOICES = {
	browser: ['Browser', "Your browser's speech service hears one language at a time. Chrome sends the audio to Google"],
	openai: ['OpenAI', 'OpenAI writes what you say as you speak, in any language, also when you switch'],
	deepgram: ['Deepgram', 'Deepgram turns the audio into text in any language, also when you switch'],
	elevenlabs: ['ElevenLabs', 'ElevenLabs turns the audio into text in any language'],
	whisper: ['Whisper on your PuckBot computer', 'The audio stays on your PuckBot computer. Switch languages between sentences'],
}
const voiceReady = id => id === 'browser' ? Boolean(Speech) : (state.voices ?? []).includes(id) && Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia)
// The saved choice, or the first one that works: server providers before the browser.
const voice = () => voiceReady(settings.voice) ? settings.voice : [...(state.voices ?? []), 'browser'].find(voiceReady) ?? null
const canDictate = () => Boolean(voice())
let hearing = null, held = false
const HEARD = {
	'audio-capture': 'No microphone found. Please connect a microphone and try again.',
	'not-allowed': "Microphone access is blocked. Allow it in your browser's site settings and try again.",
	'service-not-allowed': "Your browser's speech service is turned off. Turn it on and try again.",
	network: "Your browser's speech service can't be reached. Try again later.",
	'language-not-supported': "Your browser can't dictate in this language. Pick another in Settings › General.",
	failed: "Couldn't turn your speech into text. Try again.",
}
// Like Grok Bot, a failed start shows one red line above the message box until the next try.
const heard = (why, busy = false) => Object.assign($('heard'), { hidden: !why, textContent: why ?? '', className: busy ? 'busy' : '' })
function typeIn(text) {
	const input = $('input')
	if (!text) return
	input.value += (input.value && !/\s$/.test(input.value) ? ' ' : '') + text
	input.oninput()
}
function dictate(on) {
	if (!on || hearing) return void hearing?.stop()
	heard(null)
	$('composer').classList.add('listening')
	$('input').focus()
	if (voice() === state.live) return stream()
	if (voice() !== 'browser') return record(voice())
	const input = $('input')
	const before = input.value && !/\s$/.test(input.value) ? `${input.value} ` : input.value
	hearing = Object.assign(new Speech(), { continuous: true, interimResults: true, lang: settings.dictation || navigator.language })
	hearing.onresult = e => {
		input.value = before + [...e.results].map(r => r[0].transcript).join('').trimStart()
		input.oninput()
	}
	hearing.onerror = e => { if (HEARD[e.error]) heard(HEARD[e.error]) }
	hearing.onend = () => { hearing = null; held = false; $('composer').classList.remove('listening') }
	hearing.start()
}
// Live dictation: streams the microphone as 24 kHz mono PCM16 over a socket to the server, which
// passes it to the provider, and types each word as it comes back. Stopping sends "stop"; the final
// transcript then replaces the words typed so far.
function stream() {
	const input = $('input')
	const before = input.value && !/\s$/.test(input.value) ? `${input.value} ` : input.value
	// Made inside the tap, so phones let it play; Safari may ignore the rate, so audio is resampled.
	const context = new AudioContext({ sampleRate: 24000 })
	context.resume()
	let socket, media, node, stopped = false, finished = false, words = ''
	const started = Date.now()
	const show = text => { input.value = before + text.trimStart(); input.oninput() }
	const quiet = () => { node?.disconnect(); media?.getTracks().forEach(track => track.stop()); if (context.state !== 'closed') context.close() }
	const done = why => {
		if (finished) return
		finished = true
		quiet()
		heard(why ?? null)
		if (socket?.readyState === WebSocket.OPEN) socket.close()
		hearing = null; held = false
		$('composer').classList.remove('listening', 'transcribing')
	}
	hearing = { stop: () => {
		if (stopped) return
		stopped = true
		quiet()
		if (Date.now() - started < 500 || socket?.readyState !== WebSocket.OPEN) return done(words ? HEARD.failed : null)
		socket.send('stop')
		$('composer').classList.replace('listening', 'transcribing')
		heard('Finishing', true)
		setTimeout(() => done(HEARD.failed), 30_000)
	} }
	heard('Listening', true)
	navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
		media = stream
		if (stopped) return quiet()
		socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/listen?provider=${state.live}`)
		socket.onmessage = message => {
			const data = JSON.parse(message.data)
			if (data.error) return done(HEARD.failed)
			if (typeof data.delta === 'string') { words += data.delta; show(words) }
			if (typeof data.text === 'string') { show(data.text); done() }
		}
		socket.onclose = () => { if (!finished) done(stopped && !words ? null : HEARD.failed) }
		const source = context.createMediaStreamSource(stream)
		node = context.createScriptProcessor(4096, 1, 1)
		const step = context.sampleRate / 24000
		node.onaudioprocess = e => {
			if (socket.readyState !== WebSocket.OPEN) return
			const samples = e.inputBuffer.getChannelData(0)
			const pcm = new Int16Array(Math.floor(samples.length / step))
			for (let i = 0; i < pcm.length; i++) pcm[i] = Math.max(-1, Math.min(1, samples[Math.floor(i * step)])) * 0x7fff
			socket.send(pcm.buffer)
		}
		source.connect(node)
		node.connect(context.destination)
	}, error => done(HEARD[error?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture']))
}
// Records until you stop, then sends the recording to the server and types the text it returns.
// Taps shorter than half a second send nothing.
function record(provider) {
	let recorder, stopped = false, started = 0
	const done = () => { hearing = null; held = false; $('composer').classList.remove('listening', 'transcribing') }
	hearing = { stop: () => { stopped = true; if (recorder?.state === 'recording') recorder.stop() } }
	navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
		const chunks = []
		recorder = new MediaRecorder(stream)
		recorder.ondataavailable = e => chunks.push(e.data)
		recorder.onstop = async () => {
			stream.getTracks().forEach(track => track.stop())
			if (Date.now() - started < 500) return done()
			$('composer').classList.replace('listening', 'transcribing')
			heard('Turning your speech into text', true)
			try {
				const type = recorder.mimeType.split(';')[0]
				const blob = new Blob(chunks, { type })
				const parts = provider === 'whisper' ? (await pieces(blob)).map(wav => ['audio/wav', wav]) : [[type, blob]]
				const texts = []
				for (const [kind, body] of parts) {
					const response = await fetch(`/api/transcribe?provider=${provider}`, { method: 'POST', headers: { 'content-type': kind, 'x-puckbot': '1' }, body })
					if (!response.ok) throw new Error(`transcribe ${response.status}`)
					texts.push((await response.json()).text)
				}
				typeIn(texts.filter(Boolean).join(' '))
				heard(null)
			} catch { heard(HEARD.failed) }
			done()
		}
		recorder.start()
		started = Date.now()
		heard('Listening', true)
		if (stopped) recorder.stop()
	}, error => { heard(HEARD[error?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture']); done() })
}
// Whisper picks one language per request, so the recording goes as 16 kHz mono WAV pieces cut in
// the middle of each pause of half a second or more. Pieces without speech aren't sent, because
// Whisper tends to invent a sentence for silence.
async function pieces(blob) {
	const context = new AudioContext()
	const decoded = await context.decodeAudioData(await blob.arrayBuffer()).finally(() => context.close())
	const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000)
	const source = Object.assign(offline.createBufferSource(), { buffer: decoded })
	source.connect(offline.destination)
	source.start()
	const samples = (await offline.startRendering()).getChannelData(0)
	// Loudness of each 20 ms frame; a pause is a run of frames far below the loudest.
	const frame = 320, loud = []
	for (let i = 0; i < samples.length; i += frame) {
		const slice = samples.subarray(i, i + frame)
		loud.push(Math.sqrt(slice.reduce((sum, x) => sum + x * x, 0) / slice.length))
	}
	const peak = loud.reduce((a, b) => Math.max(a, b), 0)
	if (peak < 0.01) return []
	const quiet = peak * 0.08
	const cuts = [0]
	let run = 0
	loud.forEach((level, f) => {
		if (level < quiet) return void run++
		if (run >= 25 && f > run) cuts.push(f - Math.floor(run / 2))
		run = 0
	})
	cuts.push(loud.length)
	return cuts.slice(1).map((end, k) => [cuts[k], end])
		.filter(([from, to]) => to - from >= 15 && loud.slice(from, to).some(level => level >= quiet * 2))
		.map(([from, to]) => wav(samples.subarray(from * frame, to * frame)))
}
function wav(samples) {
	const view = new DataView(new ArrayBuffer(44 + samples.length * 2))
	const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
	text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ')
	view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
	view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
	text(36, 'data'); view.setUint32(40, samples.length * 2, true)
	samples.forEach((x, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 0x7fff, true))
	return view.buffer
}
// The server lists the providers it has keys for, so the button shows once the bot list loads.
function showDictate() {
	Object.assign($('dictate'), { hidden: !canDictate(), title: canDictate() ? `Dictate. ${VOICES[voice()][1]}` : '' })
}
$('dictate').onclick = () => dictate(!hearing)
// Holding Ctrl+D talks, as in Grok Bot. Letting go of either key stops.
document.addEventListener('keyup', e => { if (held && (e.key === 'Control' || e.key === 'Meta' || e.key.toLowerCase() === 'd')) dictate(false) })
$('account').onclick = accountMenu
$('new').onclick = openAdd
$('add').onclick = e => { if (e.target === $('add')) closeAdd() }
$('connect-apps').onclick = () => openApps()
$('apps').onclick = e => { if (e.target === $('apps')) closeApps() }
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
	if (e.key === 'Escape' && !$('apps').hidden) closeApps()
	else if (e.key === 'Escape' && !$('ask').hidden) $('ask').hidden = true
	else if (e.key === 'Escape') { closeMenu(); closeSettings(); closeShortcuts(); closeAdd(); $('convo').hidden = true; if (state.manage && $('modal').hidden) closeManage() }
	else if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') openAdd()
	else if (ctrl && e.key === ',') openSettings()
	else if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd' && canDictate() && bot(state.open)) { if (!e.repeat && !hearing) { held = true; dictate(true) } }
	else if (ctrl && e.shiftKey && e.key.toLowerCase() === 'm') $('apps').hidden ? openApps() : closeApps()
	else if (ctrl && e.key === '/') $('keys').hidden ? openShortcuts() : closeShortcuts()
	else if (ctrl && (e.key.toLowerCase() === 'k' || (e.shiftKey && e.key.toLowerCase() === 'f'))) openPalette()
	else if (ctrl && e.altKey && e.key.toLowerCase() === 'b') toggleDetails()
	else if (ctrl && !e.altKey && e.key.toLowerCase() === 'i') $('input').focus()
	else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
		const ids = order().map(b => b.id)
		const i = ids.indexOf(state.open) + (e.key === 'ArrowDown' ? 1 : -1)
		select(ids[(i + ids.length) % ids.length])
	}
	else if (ctrl && !e.altKey && /^[1-9]$/.test(e.key)) { const b = order()[Number(e.key) - 1]; if (b) select(b.id) }
	// Ctrl+Tab switches to the bot before. Browsers keep Ctrl+Tab for their own tabs, so Ctrl+` does the same here.
	else if (ctrl && (e.key === 'Tab' || e.key === '`')) { const last = state.back.findLast(id => bot(id) && id !== state.open); if (last) select(last) }
	else if (ctrl && e.key === '[') { const id = state.back.pop(); if (id) { state.forward.push(state.open); select(id, 'back') } }
	else if (ctrl && e.key === ']') { const id = state.forward.pop(); if (id) { state.back.push(state.open); select(id, 'forward') } }
	else if (ctrl && e.altKey && e.key.toLowerCase() === 'u') { toggleUnread(bot(state.open)); renderSidebar() }
	else if (ctrl && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') toggleCompact()
	else if (ctrl && !e.shiftKey && e.key.toLowerCase() === 'l' && String(getSelection()).trim()) quote(String(getSelection()))
	else return
	e.preventDefault()
})

applySettings()
refreshBots().then(() => { connect(state.open); render() }).catch(() => { $('messages').replaceChildren(el('li', { className: 'line error', textContent: 'The PuckBot server is not reachable.' })) })
setInterval(() => refreshBots().catch(() => {}), 3000)
