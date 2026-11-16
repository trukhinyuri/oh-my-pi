import QtQuick
import Quickshell

// Test shell for quickshell-indicator.test.ts. Loads the bar plugin's real CouncilConnection.qml the way the
// Omarchy shell loads plugin entry points (Qt.createComponent on a file URL outside the config folder), runs it
// against the protocol-conformant test daemon and prints every view change.
ShellRoot {
	id: root

	property var connection: null

	Component.onCompleted: {
		var url = "file://" + Quickshell.env("COUNCIL_QS_PLUGIN_DIR") + "/CouncilConnection.qml"
		var component = Qt.createComponent(url, Component.PreferSynchronous)
		if (component.status !== Component.Ready) {
			console.log("LOADERROR " + component.errorString())
			return
		}
		root.connection = component.createObject(root, { install: "main" })
		root.connection.viewChanged.connect(function() {
			console.log("VIEW " + JSON.stringify(root.connection.view))
		})
		console.log("VIEW " + JSON.stringify(root.connection.view))
	}
}
