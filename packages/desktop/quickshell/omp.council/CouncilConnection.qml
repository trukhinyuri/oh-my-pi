import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Live connection to the council daemon: the same unix socket and token the desktop app uses
// ($XDG_RUNTIME_DIR/omp-council-<install>.sock, ~/.omp/council/ipc.token), read-tier methods only.
// Events push capture/activity changes; there is no polling. Reconnects with backoff (1 s .. 30 s).
Item {
	id: conn

	property string install: "main"
	readonly property string socketPath: (Quickshell.env("XDG_RUNTIME_DIR") || "") + "/omp-council-" + install + ".sock"
	readonly property string councilRoot: Quickshell.env("OMP_COUNCIL_ROOT") || (Quickshell.env("HOME") + "/.omp/council")
	property var state: Model.initialState(install)
	property int attempt: 0
	readonly property bool russian: Qt.locale().name.indexOf("ru") === 0
	readonly property var view: Model.view(state, russian)

	visible: false

	function write(lines) {
		for (var i = 0; i < lines.length; i++) socket.write(lines[i])
		if (lines.length > 0) socket.flush()
	}

	function connectNow() {
		if (socket.connected) return
		socket.connected = true
	}

	function scheduleRetry() {
		retry.interval = Model.reconnectDelay(conn.attempt)
		conn.attempt += 1
		retry.restart()
	}

	onInstallChanged: {
		socket.connected = false
		conn.state = Model.initialState(install)
		conn.attempt = 0
		retry.restart()
	}

	FileView {
		id: tokenFile
		path: conn.councilRoot + "/ipc.token"
		blockLoading: true
		printErrors: false
		watchChanges: true
		// A new token (reinstall) after a rejected hello: try again at once.
		onFileChanged: {
			reload()
			if (conn.state.phase === "unauthorized") {
				socket.connected = false
				conn.attempt = 0
				retry.interval = 200
				retry.restart()
			}
		}
	}

	Socket {
		id: socket
		path: conn.socketPath
		parser: SplitParser {
			splitMarker: "\n"
			onRead: function(data) {
				var next = Model.handle(conn.state, data)
				conn.state = next.state
				if (next.state.phase === "online") conn.attempt = 0
				conn.write(next.send)
			}
		}
		onConnectionStateChanged: {
			if (socket.connected) {
				conn.state = Model.copy(conn.state, { phase: conn.state.phase === "unauthorized" ? "unauthorized" : "handshake" })
				conn.write([Model.helloLine(tokenFile.text().trim())])
			} else {
				conn.state = Model.disconnected(conn.state)
				conn.scheduleRetry()
			}
		}
		onError: function(error) {
			if (socket.connected) return
			socket.connected = false
			conn.state = Model.disconnected(conn.state)
			conn.scheduleRetry()
		}
	}

	Timer {
		id: retry
		interval: 1000
		repeat: false
		onTriggered: conn.connectNow()
	}

	Component.onCompleted: connectNow()
}
