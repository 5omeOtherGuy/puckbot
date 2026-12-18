import { version } from './package.json'

// GitHub's /latest endpoint skips prereleases. Only accept Puckbot release tags.
export async function availableUpdate() {
	const response = await fetch('https://api.github.com/repos/5omeOtherGuy/puckbot/releases?per_page=100', {
		headers: { 'User-Agent': 'Puckbot' }, signal: AbortSignal.timeout(8000),
	})
	if (!response.ok) throw new Error(`GitHub returned ${response.status}`)
	const releases: unknown = await response.json()
	if (!Array.isArray(releases)) throw new Error('Expected a release list')
	let newest = version
	for (const release of releases) {
		if (release?.draft !== false || !release.published_at) continue
		const tag = release.tag_name
		if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(tag)) continue
		const candidate = tag.slice(1)
		if (Bun.semver.order(candidate, newest) > 0) newest = candidate
	}
	return newest === version ? null : newest
}

if (import.meta.main) {
	try {
		const next = await availableUpdate()
		if (next) console.log(`v${next}`)
	} catch {
		console.error('Could not check GitHub releases. Try again later.')
		process.exitCode = 1
	}
}
