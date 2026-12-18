// Puck looks the shell offers, and each bot's default. The PuckBot server keeps each choice,
// so every device shows the same Puck.
const PUCK_BASE = 'https://static.ampcode.com/content/puck/avatars/'
const PUCKS = {
	'classic': 'classic-1ad35110',
	'puck-147-hockey-puck': 'puck-147-hockey-puck-7c144478',
	'puck-127-s4r3c2': 'puck-127-s4r3c2-cc404469',
	'puck-23-r4c5': 'puck-23-r4c5-4c2af02d',
	'puck-33-r6c3': 'puck-33-r6c3-af73c342',
	'puck-04-r1c4': 'puck-04-r1c4-89e2dde4',
	'puck-21-r4c3': 'puck-21-r4c3-3658a202',
	'puck-14-r3c2': 'puck-14-r3c2-e2681bbb',
	'puck-144-tennis-ball': 'puck-144-tennis-ball-ae034d42',
	'puck-159-xmas-snowman': 'puck-159-xmas-snowman-1c303dc2',
}
// Each look's accent: the one color the bot carries (spirit rule 1).
const ACCENTS = {
	'classic': '#7f8a3a', 'puck-147-hockey-puck': '#3d74c9', 'puck-127-s4r3c2': '#5b6470',
	'puck-23-r4c5': '#d83a34', 'puck-33-r6c3': '#8a4fd1', 'puck-04-r1c4': '#1f9b9b',
	'puck-21-r4c3': '#c8900e', 'puck-14-r3c2': '#9b5fd6', 'puck-144-tennis-ball': '#a3b51c',
	'puck-159-xmas-snowman': '#e0662b',
}
const HOME = 'primary'
const DEFAULT_PUCKS = { primary: 'puck-147-hockey-puck' }

// A bot without a chosen Puck keeps the same look, picked from its thread ID
// among the looks no other bot has chosen.
function puckFor(bot) {
	const chosen = PUCKS[bot.puck] ? bot.puck : DEFAULT_PUCKS[bot.id]
	if (chosen) return chosen
	const taken = new Set([...Object.values(DEFAULT_PUCKS), ...bots.map(b => b.puck)])
	const ids = Object.keys(PUCKS).filter(id => !taken.has(id))
	let hash = 0
	for (const char of bot.thread) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
	return ids[hash % ids.length]
}
async function choosePuck(bot, id) {
	bot.puck = id
	await fetch(`/api/${bot.id}/puck`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-puckbot': '1' }, body: JSON.stringify({ puck: id }) })
}
// Choices this browser made before the server kept them move to the server once.
const earlierPucks = JSON.parse(localStorage.puckbotPucks || '{}')
