import QtQuick
import Quickshell

// Test shell for quickshell-indicator.test.ts (copied into a private config next to the installed Omarchy
// qs.Commons / qs.Ui): loads the plugin's real CouncilIndicator.qml entry point by file URL like the Omarchy
// plugin registry does, and saves a rendering once screen + mic capture and a speaking persona are shown.
ShellRoot {
	id: root

	property var widget: null
	property bool announced: false
	property bool shot: false

	FloatingWindow {
		id: win
		implicitWidth: 300
		implicitHeight: 34
		color: "#121218"
		Rectangle {
			id: host
			anchors.fill: parent
			color: "#121218"

			Item {
				id: slot
				anchors.centerIn: parent
				width: root.widget ? root.widget.implicitWidth : 0
				height: 26
			}
		}
	}

	Timer {
		id: settle
		interval: 300
		onTriggered: host.grabToImage(function(result) {
			console.log("SHOT " + (result.saveToFile(Quickshell.env("COUNCIL_QS_SHOT")) ? "ok" : "failed"))
		})
	}

	function check() {
		var v = root.widget.view
		if (!root.announced && v.visible && !v.unknown) {
			root.announced = true
			console.log("WIDGET_ONLINE")
		}
		if (!root.shot && v.screen && v.mic && v.label !== "") {
			root.shot = true
			settle.start()
		}
	}

	Component.onCompleted: {
		var url = "file://" + Quickshell.env("COUNCIL_QS_PLUGIN_DIR") + "/CouncilIndicator.qml"
		var component = Qt.createComponent(url, Component.PreferSynchronous)
		if (component.status !== Component.Ready) {
			console.log("LOADERROR " + component.errorString())
			console.log("CREATED false")
			return
		}
		root.widget = component.createObject(slot, { settings: { install: "main" } })
		root.widget.anchors.fill = slot
		console.log("CREATED " + (root.widget !== null))
		root.widget.viewChanged.connect(root.check)
		root.check()
	}
}
