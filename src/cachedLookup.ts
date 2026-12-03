import dns from 'node:dns'
import type { LookupFunction } from 'node:net'

type ResolveAll = (
	hostname: string,
	options: dns.LookupAllOptions,
	callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void

const resolveWithOs: ResolveAll = (hostname, options, callback) => dns.lookup(hostname, options, callback)

/**
 * Remember the server's addresses so new connections skip the name lookup
 * (a `.local` lookup on Windows can stall for ~2.7 s). Cached addresses are used
 * at once and refreshed in the background once they are older than `ttlMs`.
 */
export function createCachedLookup(
	resolve: ResolveAll = resolveWithOs,
	ttlMs = 60_000,
	now = Date.now,
): LookupFunction {
	const cache = new Map<string, { addresses: dns.LookupAddress[]; at: number }>()
	const refreshing = new Set<string>()

	const refresh = (hostname: string, done?: (error: NodeJS.ErrnoException | null) => void) => {
		refreshing.add(hostname)
		resolve(hostname, { all: true }, (error, addresses) => {
			refreshing.delete(hostname)
			// A failed refresh keeps the last good addresses instead of failing every connection.
			if (!error && addresses.length > 0) cache.set(hostname, { addresses, at: now() })
			done?.(error)
		})
	}

	return (hostname, options, callback) => {
		const hit = cache.get(hostname)
		if (hit) {
			if (now() - hit.at >= ttlMs && !refreshing.has(hostname)) refresh(hostname)
			process.nextTick(reply, hostname, hit.addresses, options, callback)
			return
		}
		refresh(hostname, (error) => {
			const entry = cache.get(hostname)
			if (entry) reply(hostname, entry.addresses, options, callback)
			else callback(error ?? notFound(hostname), '', 0)
		})
	}
}

function reply(
	hostname: string,
	addresses: dns.LookupAddress[],
	options: dns.LookupOptions,
	callback: Parameters<LookupFunction>[2],
): void {
	const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family || 0
	const matching = family ? addresses.filter((entry) => entry.family === family) : addresses
	if (matching.length === 0) return callback(notFound(hostname), '', 0)
	if (options.all) return callback(null, matching)
	callback(null, matching[0].address, matching[0].family)
}

function notFound(hostname: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
}
