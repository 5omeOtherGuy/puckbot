// Dictation providers the server can send a recording to. Each is ready when its key or address is
// set; keys stay in this process. The page picks one in Settings › General, or uses the browser's
// own speech recognition, which needs nothing here.

const env = process.env
// Optional hint such as "de,en": the languages you dictate in, which helps when you switch.
const languages = (env.PUCKBOT_DICTATION_LANGUAGES ?? '').split(',').map(l => l.trim()).filter(Boolean)
const CLEAN = 'A chat message dictated to an assistant. Write it as clean text with punctuation, without filler words such as um, uh, äh or ähm.'
const strip = (url: string) => url.replace(/\/$/, '')

type Request = { audio: ArrayBuffer; type: string; extension: string }
type Provider = { ready: boolean; send: (r: Request) => Promise<Response> }

export const providers: Record<string, Provider> = {
	// OpenAI's gpt-transcribe detects languages, also when you switch mid-recording.
	openai: {
		ready: Boolean(env.OPENAI_API_KEY),
		send: ({ audio, extension }) => {
			const form = new FormData()
			form.append('file', new Blob([audio]), `dictation.${extension}`)
			form.append('model', 'gpt-transcribe')
			form.append('prompt', CLEAN)
			for (const language of languages) form.append('languages[]', language)
			return fetch(`${strip(env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1')}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: form })
		},
	},
	// Deepgram Nova-3 with language=multi follows switches mid-sentence and leaves out filler words by default.
	deepgram: {
		ready: Boolean(env.DEEPGRAM_API_KEY),
		send: ({ audio, type }) => {
			const query = new URLSearchParams({ model: 'nova-3', language: 'multi', smart_format: 'true' })
			for (const language of languages) query.append('language_hint', language)
			return fetch(`https://api.deepgram.com/v1/listen?${query}`, { method: 'POST', headers: { authorization: `Token ${env.DEEPGRAM_API_KEY}`, 'content-type': type }, body: audio })
		},
	},
	// ElevenLabs Scribe v3; no_verbatim drops filler words and false starts.
	elevenlabs: {
		ready: Boolean(env.ELEVENLABS_API_KEY),
		send: ({ audio, extension }) => {
			const form = new FormData()
			form.append('file', new Blob([audio]), `dictation.${extension}`)
			form.append('model_id', 'scribe_v3')
			form.append('no_verbatim', 'true')
			form.append('tag_audio_events', 'false')
			const [first, ...rest] = languages
			if (first) form.append('language_code', first)
			for (const language of rest) form.append('secondary_language_codes', language)
			return fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': env.ELEVENLABS_API_KEY ?? '' }, body: form })
		},
	},
	// A whisper.cpp server on this computer. Whisper picks one language per request, so the page
	// sends 16 kHz WAV pieces cut at pauses, one request each.
	whisper: {
		ready: Boolean(env.PUCKBOT_WHISPER_URL),
		send: ({ audio }) => {
			const form = new FormData()
			form.append('file', new Blob([audio]), 'dictation.wav')
			form.append('language', 'auto')
			form.append('response_format', 'json')
			form.append('temperature', '0')
			return fetch(`${strip(env.PUCKBOT_WHISPER_URL ?? '')}/inference`, { method: 'POST', body: form })
		},
	},
}

// Every provider's answer as plain text: Deepgram nests it, the others return { text }.
export function text(provider: string, json: unknown) {
	const data = json as { text?: unknown; results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] } }
	const value = provider === 'deepgram' ? data.results?.channels?.[0]?.alternatives?.[0]?.transcript : data.text
	return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export const ready = () => Object.keys(providers).filter(name => providers[name].ready)
