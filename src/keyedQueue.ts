/** Run tasks that share a key one after another, in the order they were queued. */
export class KeyedQueue {
	private readonly tails = new Map<string, Promise<void>>()

	async run(key: string, task: () => Promise<void>): Promise<void> {
		// A failed task must not block the ones queued after it (a release still follows a failed press).
		const queued = (this.tails.get(key) ?? Promise.resolve()).catch(() => {}).then(task)
		this.tails.set(key, queued)
		try {
			await queued
		} finally {
			if (this.tails.get(key) === queued) this.tails.delete(key)
		}
	}

	reset(): void {
		this.tails.clear()
	}

	get size(): number {
		return this.tails.size
	}
}
