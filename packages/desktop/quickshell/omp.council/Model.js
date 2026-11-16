.pragma library

// Council bar indicator: wire protocol and view model. No Qt types here, so the same file is unit-tested
// under bun (packages/desktop/test/council/quickshell-model.test.ts).
// Wire (packages/coding-agent/src/council/ipc-protocol.ts): newline-delimited JSON-RPC 2.0 over the daemon's
// 0600 unix socket; `council.hello` with the token first; events arrive as `council.event` notifications.
// The indicator only calls read-tier methods.

var PROTOCOL = 1
var TOPICS = ["perception_indicator", "activity", "status"]
var ID = { hello: 1, status: 2, personas: 3, subscribe: 4 }

var TEXT = {
	ru: {
		title: "Совет",
		notLive: "резервная установка",
		screenOn: "Видит экран",
		screenOff: "Экран не захватывается",
		micOn: "Слышит микрофон",
		micOff: "Микрофон не захватывается",
		unknown: "Захват экрана и микрофона: состояние неизвестно",
		unauthorized: "Нет доступа к демону совета (токен не принят)",
		speaking: "Говорит: ",
		persona: "персона",
		click: "Клик - открыть совет"
	},
	en: {
		title: "Council",
		notLive: "standby install",
		screenOn: "Sees the screen",
		screenOff: "Screen not captured",
		micOn: "Hears the microphone",
		micOff: "Microphone not captured",
		unknown: "Screen and mic capture: state unknown",
		unauthorized: "No access to the council daemon (token rejected)",
		speaking: "Speaking: ",
		persona: "persona",
		click: "Click to open the council"
	}
}

function initialState(install) {
	return { phase: "disconnected", install: install, live: false, perception: null, names: {}, activity: {}, error: "" }
}

function copy(state, patch) {
	return Object.assign({}, state, patch)
}

function line(id, method, params) {
	return JSON.stringify({ jsonrpc: "2.0", id: id, method: method, params: params }) + "\n"
}

function helloLine(token) {
	return line(ID.hello, "council.hello", { client: "omarchy-bar", protocol: PROTOCOL, token: token })
}

function reconnectDelay(attempt) {
	return Math.min(30000, 1000 * Math.pow(2, Math.max(0, attempt)))
}

// Socket gone: capture state is no longer observable, so it becomes unknown (never "off").
// A rejected token stays visible: the daemon may be running and capturing while the bar cannot see it.
function disconnected(state) {
	return copy(state, {
		phase: state.phase === "unauthorized" ? "unauthorized" : "disconnected",
		live: false,
		perception: null,
		activity: {}
	})
}

function perceptionOf(value) {
	if (!value || typeof value !== "object") return null
	if (typeof value.screen !== "boolean" || typeof value.mic !== "boolean") return null
	return { screen: value.screen, mic: value.mic }
}

function applyStatus(state, status) {
	if (!status || typeof status !== "object") return state
	var activity = {}
	var list = Array.isArray(status.personas) ? status.personas : []
	for (var i = 0; i < list.length; i++) {
		if (list[i] && typeof list[i].id === "string") activity[list[i].id] = String(list[i].activity || "idle")
	}
	var perception = perceptionOf(status.perception)
	return copy(state, {
		live: status.live === true,
		activity: activity,
		// A daemon without the field keeps whatever the last perception_indicator event said (or unknown).
		perception: perception !== null ? perception : state.perception
	})
}

function applyEvent(state, event) {
	if (!event || typeof event !== "object") return { state: state, send: [] }
	if (event.topic === "perception_indicator") {
		var perception = perceptionOf(event)
		return { state: perception ? copy(state, { perception: perception }) : state, send: [] }
	}
	if (event.topic === "activity" && typeof event.personaId === "string") {
		var activity = Object.assign({}, state.activity)
		activity[event.personaId] = String(event.activity || "idle")
		// A persona the bar has not seen yet (created after connect): fetch names again.
		var send = Object.prototype.hasOwnProperty.call(state.names, event.personaId)
			? []
			: [line(ID.personas, "council.persona.list", {})]
		return { state: copy(state, { activity: activity }), send: send }
	}
	if (event.topic === "status") return { state: applyStatus(state, event.status), send: [] }
	return { state: state, send: [] }
}

// One received line -> next state and the request lines to write.
function handle(state, text) {
	var msg
	try {
		msg = JSON.parse(text)
	} catch (e) {
		return { state: state, send: [] }
	}
	if (!msg || typeof msg !== "object") return { state: state, send: [] }
	if (msg.method === "council.event") return applyEvent(state, msg.params ? msg.params.event : null)
	if (msg.error) {
		var message = String(msg.error.message || msg.error.code || "error")
		if (msg.id === ID.hello) return { state: copy(state, { phase: "unauthorized", error: message }), send: [] }
		return { state: copy(state, { error: message }), send: [] }
	}
	var result = msg.result
	if (msg.id === ID.hello) {
		return {
			state: copy(state, { phase: "online", live: !!(result && result.live === true), error: "" }),
			send: [
				line(ID.status, "council.status", {}),
				line(ID.personas, "council.persona.list", {}),
				line(ID.subscribe, "council.events.subscribe", { topics: TOPICS })
			]
		}
	}
	if (msg.id === ID.status) return { state: applyStatus(state, result), send: [] }
	if (msg.id === ID.personas && Array.isArray(result)) {
		var names = {}
		for (var i = 0; i < result.length; i++) {
			if (result[i] && typeof result[i].id === "string") names[result[i].id] = String(result[i].name || "")
		}
		return { state: copy(state, { names: names }), send: [] }
	}
	return { state: state, send: [] }
}

function view(state, ru) {
	var t = ru ? TEXT.ru : TEXT.en
	if (state.phase === "unauthorized") {
		return { visible: true, unknown: true, screen: false, mic: false, speaking: [], label: "", tooltip: t.title + "\n" + t.unauthorized }
	}
	if (state.phase !== "online") {
		return { visible: false, unknown: true, screen: false, mic: false, speaking: [], label: "", tooltip: "" }
	}
	var speaking = []
	for (var id in state.activity) {
		if (state.activity[id] === "speaking") speaking.push(state.names[id] || t.persona)
	}
	speaking.sort()
	var p = state.perception
	var lines = [t.title + (state.live ? "" : " · " + t.notLive)]
	if (p === null) lines.push(t.unknown)
	else {
		lines.push(p.screen ? t.screenOn : t.screenOff)
		lines.push(p.mic ? t.micOn : t.micOff)
	}
	if (speaking.length > 0) lines.push(t.speaking + speaking.join(", "))
	lines.push(t.click)
	return {
		visible: true,
		unknown: p === null,
		screen: p !== null && p.screen,
		mic: p !== null && p.mic,
		speaking: speaking,
		label: speaking.length === 0 ? "" : speaking[0] + (speaking.length > 1 ? " +" + (speaking.length - 1) : ""),
		tooltip: lines.join("\n")
	}
}
