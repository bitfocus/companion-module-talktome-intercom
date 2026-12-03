/** Run tasks that share a key one after another, in the order they were queued. */
export class KeyedQueue {
	private tails = new Map<string, Promise<void>>()

	async run(key: string, task: () => Promise<void>): Promise<void> {
		// A failed task must not block the ones queued after it (a release still follows a failed press).
		const tails = this.tails
		const queued = (tails.get(key) ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				// A reset invalidates tasks still waiting on the previous connection.
				if (this.tails === tails) await task()
			})
		tails.set(key, queued)
		try {
			await queued
		} finally {
			if (tails.get(key) === queued) tails.delete(key)
		}
	}

	reset(): void {
		this.tails = new Map()
	}

	get size(): number {
		return this.tails.size
	}
}
