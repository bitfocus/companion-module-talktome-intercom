const assert = require('node:assert/strict')
const test = require('node:test')

async function makeInstance() {
	// The test suite builds the module before loading it.
	const { default: Instance } = await import('../dist/main.js')
	return new Instance({
		id: 'test',
		_isInstanceContext: true,
		setStatus() {},
		checkFeedbacks() {},
		updateStatus() {},
	})
}

test('acknowledges Companion initialization while the server connection is pending', async () => {
	const instance = await makeInstance()
	for (const method of [
		'initVariableDefinitions',
		'initActions',
		'initFeedbacks',
		'initPresets',
		'updateVariableValuesFromState',
	]) {
		instance[method] = () => {}
	}
	instance.cleanup = async () => {}
	instance.updateStatus = () => {}
	instance.checkFeedbacks = () => {}
	let signal
	instance.reconnect = async (attemptSignal) => {
		signal = attemptSignal
		await new Promise((resolve) => attemptSignal.addEventListener('abort', resolve, { once: true }))
	}
	await instance.init({}, true, {})
	assert.equal(signal.aborted, false)
	await instance.destroy()
	assert.equal(signal.aborted, true)
})

test('presets tag a paired short press on release and keep a longer hold momentary', async () => {
	const instance = await makeInstance()
	// eslint-disable-next-line n/no-unpublished-import
	const { PresetPtt } = await import('../dist/presetPtt.js')
	let now = 0
	instance.presetPtt = new PresetPtt(() => now)
	const requests = []
	instance.apiRequest = async (_method, _path, payload) => {
		requests.push(payload)
		return { status: 200, data: {} }
	}
	instance.updateVariableValuesFromState = () => {}
	instance.checkFeedbacks = () => {}
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2, tapToLock: true }
	const event = { controlId: 'button', surfaceId: 'deck' }
	for (const duration of [299, 300]) {
		const pressed = instance.executeTalkCommand({ ...options, action: 'press' }, event)
		now += duration
		await Promise.all([pressed, instance.executeTalkCommand({ ...options, action: 'release' }, event)])
	}
	assert.deepEqual(
		requests.map(({ action, tapToLock }) => [action, tapToLock]),
		[
			['press', undefined],
			['release', true],
			['press', undefined],
			['release', false],
		],
	)
	assert.equal(new Set(requests.map(({ inputKey }) => inputKey)).size, 1)
})

test('rotary presets mute on press and regular talk presets keep tap-to-lock', async () => {
	const instance = await makeInstance()
	instance.getScopedUsers = () => [{ id: 1, name: 'Operator' }]
	const targets = [
		{ targetType: 'conference', targetId: 2, name: 'Conference', option: 'targetConferenceId' },
		{ targetType: 'user', targetId: 3, name: 'Operator 2', option: 'targetUserId' },
		{ targetType: 'feed', targetId: 4, name: 'Feed', option: 'targetFeedId' },
	]
	instance.userTargets.set(1, targets)
	let presets
	instance.setPresetDefinitions = (_sections, definitions) => {
		presets = definitions
	}
	instance.initPresets()

	for (const { targetType, targetId, option } of targets) {
		const key = `user_1_target_${targetType}_${targetId}`
		for (const {
			steps: [step],
		} of presets[`${key}_audio`].variants) {
			assert.deepEqual(
				step.down.map(({ actionId }) => actionId),
				['mute_target'],
			)
			assert.equal(step.down[0].options[option], targetId)
			assert.deepEqual(step.up, [])
			assert.equal(step.rotate_left[0].options.action, 'volume-down')
			assert.equal(step.rotate_right[0].options.action, 'volume-up')
		}
		if (targetType === 'feed') continue
		for (const {
			steps: [step],
		} of presets[`${key}_ptt`].variants) {
			assert.equal(step.down[0].actionId, 'send_talk_command')
			assert.equal(step.down[0].options.tapToLock, true)
			assert.equal(step.up[0].options.action, 'release')
			assert.equal(step.up[0].options.tapToLock, true)
		}
	}
})

function stubTalkRequests(instance, handler) {
	const requests = []
	instance.apiRequest = async (_method, _path, payload) => {
		requests.push(payload.action)
		await handler(payload)
		return { status: 200, data: {} }
	}
	instance.updateVariableValuesFromState = () => {}
	instance.checkFeedbacks = () => {}
	return requests
}

test('a plain release waits until its press has reached the server', async () => {
	const instance = await makeInstance()
	let finishPress
	const pressDone = new Promise((resolve) => (finishPress = resolve))
	const requests = stubTalkRequests(instance, (payload) => (payload.action === 'press' ? pressDone : undefined))
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2 }
	const event = { controlId: 'button', surfaceId: 'deck' }

	const pressed = instance.executeTalkCommand({ ...options, action: 'press' }, event)
	const released = instance.executeTalkCommand({ ...options, action: 'release' }, event)
	await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(requests, ['press'])

	finishPress()
	await Promise.all([pressed, released])
	assert.deepEqual(requests, ['press', 'release'])
	assert.equal(instance.talkQueue.size, 0)
})

test('a plain release is still sent when its press fails', async () => {
	const instance = await makeInstance()
	const requests = stubTalkRequests(instance, (payload) => {
		if (payload.action === 'press') throw new Error('timeout')
	})
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2 }
	const event = { controlId: 'button', surfaceId: 'deck' }

	const pressed = instance.executeTalkCommand({ ...options, action: 'press' }, event)
	const released = instance.executeTalkCommand({ ...options, action: 'release' }, event)
	await assert.rejects(pressed, /timeout/)
	await released
	assert.deepEqual(requests, ['press', 'release'])
})

test('a queued release from the old connection is skipped after switching servers', async () => {
	const instance = await makeInstance()
	instance.config = { ...instance.config, host: 'old.local' }
	instance.reconnect = async () => {}
	const started = Promise.withResolvers()
	const oldPress = Promise.withResolvers()
	const destinations = []
	stubTalkRequests(instance, async ({ action }) => {
		destinations.push([instance.config.host, action])
		if (instance.config.host === 'old.local') {
			started.resolve()
			await oldPress.promise
		}
	})
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2 }
	const event = { controlId: 'button', surfaceId: 'deck' }

	const pressed = instance.executeTalkCommand({ ...options, action: 'press' }, event)
	const released = instance.executeTalkCommand({ ...options, action: 'release' }, event)
	await started.promise
	await instance.configUpdated({ ...instance.config, host: 'new.local' }, {})
	await instance.connectionTask

	await instance.executeTalkCommand({ ...options, action: 'press' }, event)
	oldPress.resolve()
	await Promise.all([pressed, released])
	await instance.executeTalkCommand({ ...options, action: 'release' }, event)
	assert.deepEqual(destinations, [
		['old.local', 'press'],
		['new.local', 'press'],
		['new.local', 'release'],
	])
})

test('a talk command awaiting reauthentication is not retried on a new server', async () => {
	const instance = await makeInstance()
	instance.config = { ...instance.config, host: 'old.local', authMode: 'credentials' }
	instance.authToken = 'old-test-token'
	const refreshing = Promise.withResolvers()
	const oldRefresh = Promise.withResolvers()
	const destinations = []
	instance.http = {
		request: async () => {
			destinations.push('old.local')
			return { status: 401 }
		},
	}
	instance.refreshCredentialSession = async () => {
		refreshing.resolve()
		await oldRefresh.promise
	}
	instance.reconnect = async () => {
		instance.http = {
			request: async () => {
				destinations.push('new.local')
				return { status: 200, data: {} }
			},
		}
	}
	instance.updateVariableValuesFromState = () => {}
	instance.checkFeedbacks = () => {}
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2, action: 'press' }
	const event = { controlId: 'button', surfaceId: 'deck' }

	const pressed = instance.executeTalkCommand(options, event)
	await refreshing.promise
	await instance.configUpdated({ ...instance.config, host: 'new.local' }, {})
	await instance.connectionTask
	oldRefresh.resolve()
	await pressed

	assert.deepEqual(destinations, ['old.local'])
})

test('different buttons do not wait for each other', async () => {
	const instance = await makeInstance()
	const requests = stubTalkRequests(instance, (payload) =>
		payload.action === 'press' ? new Promise(() => {}) : undefined,
	)
	const options = { userId: 1, targetType: 'conference', targetConferenceId: 2 }

	void instance.executeTalkCommand({ ...options, action: 'press' }, { controlId: 'a', surfaceId: 'deck' })
	await instance.executeTalkCommand({ ...options, action: 'release' }, { controlId: 'b', surfaceId: 'deck' })
	assert.deepEqual(requests, ['press', 'release'])
})

test('the HTTP client keeps connections alive and closes them on cleanup', async () => {
	const instance = await makeInstance()
	instance.config = { ...instance.config, host: 'talktome.local', port: 443, allowSelfSigned: true }
	instance.createHttpClient()
	const first = instance.httpsAgent
	assert.equal(first.keepAlive, true)
	assert.equal(first.options.rejectUnauthorized, false)
	assert.equal(instance.http.defaults.httpsAgent, first)

	let destroyed = 0
	const destroy = first.destroy.bind(first)
	first.destroy = () => {
		destroyed += 1
		destroy()
	}
	instance.config = { ...instance.config, allowSelfSigned: false }
	instance.createHttpClient()
	assert.equal(destroyed, 1)
	assert.notEqual(instance.httpsAgent, first)
	assert.equal(instance.httpsAgent.options.rejectUnauthorized, true)

	instance.updateStatus = () => {}
	instance.updateVariableValuesFromState = () => {}
	instance.checkFeedbacks = () => {}
	await instance.cleanup({ keepState: true })
	assert.equal(instance.http, null)
	assert.equal(instance.httpsAgent, null)
})

async function cachedLookupWith(resolveAll, clock = { now: 0 }) {
	// eslint-disable-next-line n/no-unpublished-import
	const { createCachedLookup } = await import('../dist/cachedLookup.js')
	let calls = 0
	const lookup = createCachedLookup(
		(hostname, options, callback) => {
			calls += 1
			resolveAll(hostname, options, callback)
		},
		60_000,
		() => clock.now,
	)
	const ask = (options) =>
		new Promise((resolve, reject) =>
			lookup('intercom.local', options, (error, address, family) =>
				error ? reject(error) : resolve(options.all ? address : { address, family }),
			),
		)
	return { ask, clock, calls: () => calls }
}

const v4 = { address: '192.168.1.20', family: 4 }
const v6 = { address: 'fe80::20', family: 6 }

test('the host lookup is answered from the cache after the first connection', async () => {
	const { ask, calls } = await cachedLookupWith((_host, options, callback) => {
		assert.equal(options.all, true)
		callback(null, [v4, v6])
	})
	assert.deepEqual(await ask({ all: true }), [v4, v6])
	assert.deepEqual(await ask({}), v4)
	assert.deepEqual(await ask({ family: 6 }), v6)
	assert.deepEqual(await ask({ family: 'IPv4', all: true }), [v4])
	assert.equal(calls(), 1)
})

test('an expired host lookup answers from the cache and refreshes once in the background', async () => {
	let address = v4
	const pending = []
	const { ask, clock, calls } = await cachedLookupWith((_host, _options, callback) => pending.push(callback))
	const first = ask({})
	pending.shift()(null, [address])
	assert.deepEqual(await first, v4)

	clock.now = 60_000
	address = { address: '192.168.1.21', family: 4 }
	assert.deepEqual(await ask({}), v4)
	assert.deepEqual(await ask({}), v4)
	assert.equal(calls(), 2)
	pending.shift()(null, [address])
	assert.deepEqual(await ask({}), address)
	assert.equal(calls(), 2)
})

test('a failed host lookup refresh keeps the last known address', async () => {
	let fail = false
	const { ask, clock } = await cachedLookupWith((_host, _options, callback) =>
		fail ? callback(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }), []) : callback(null, [v4]),
	)
	assert.deepEqual(await ask({}), v4)
	fail = true
	clock.now = 60_000
	assert.deepEqual(await ask({}), v4)
	assert.deepEqual(await ask({}), v4)
})

test('a host lookup without any address reports the error', async () => {
	const { ask } = await cachedLookupWith((_host, _options, callback) =>
		callback(Object.assign(new Error('getaddrinfo ENOTFOUND intercom.local'), { code: 'ENOTFOUND' }), []),
	)
	await assert.rejects(ask({}), { code: 'ENOTFOUND' })
	const v4Only = await cachedLookupWith((_host, _options, callback) => callback(null, [v4]))
	await assert.rejects(v4Only.ask({ family: 6 }), { code: 'ENOTFOUND' })
})

test('the HTTP client resolves the host through the cached lookup', async () => {
	const instance = await makeInstance()
	instance.config = { ...instance.config, host: 'intercom.local', port: 443 }
	instance.createHttpClient()
	assert.equal(typeof instance.httpsAgent.options.lookup, 'function')
	instance.destroyHttpClient()
})
