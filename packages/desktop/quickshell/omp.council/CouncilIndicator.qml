import QtQuick
import Quickshell
import qs.Commons
import qs.Ui

// Omarchy bar widget for omp council (spec §12): red-dot pills while a persona sees the screen or hears the
// microphone, the name of the persona that is speaking, a hollow mark when the capture state is unknown.
// Hidden while the council daemon is not running. Left click opens the council window (`omp council open`).
// Settings (shell.json layout entry): { "id": "omp.council", "install": "main" | "local" }.
WidgetButton {
	id: root

	property string moduleName: "omp.council"
	property var settings: ({})
	property string fixedEdge: "center"
	readonly property string install: settings && settings.install === "local" ? "local" : "main"
	readonly property var view: connection.view
	readonly property color captureColor: root.activeColor
	readonly property real glyphSize: Style.bar.iconSize

	visible: view.visible
	labelVisible: false
	hasVisualContent: view.visible
	useActiveColor: false
	tooltipText: view.tooltip
	fixedWidth: vertical ? -1 : content.implicitWidth + scaledHorizontalMargin * 2
	fixedHeight: vertical ? content.implicitHeight + scaledVerticalPadding * 2 : -1
	horizontalMargin: 6

	CouncilConnection {
		id: connection
		install: root.install
	}

	component CapturePill: Rectangle {
		id: pill
		property string glyph: ""
		implicitWidth: pillRow.implicitWidth + 10
		implicitHeight: Math.max(16, pillRow.implicitHeight + 4)
		radius: height / 2
		color: Qt.rgba(root.captureColor.r, root.captureColor.g, root.captureColor.b, 0.16)
		border.width: 1
		border.color: Qt.rgba(root.captureColor.r, root.captureColor.g, root.captureColor.b, 0.55)

		Row {
			id: pillRow
			anchors.centerIn: parent
			spacing: 4
			Rectangle {
				anchors.verticalCenter: parent.verticalCenter
				width: 6
				height: 6
				radius: 3
				color: root.captureColor
			}
			Text {
				anchors.verticalCenter: parent.verticalCenter
				text: pill.glyph
				color: root.captureColor
				font.family: root.fontFamily
				font.pixelSize: root.glyphSize
				renderType: Text.NativeRendering
			}
		}
	}

	Grid {
		id: content
		anchors.centerIn: parent
		columns: root.vertical ? 1 : 4
		rowSpacing: 4
		columnSpacing: 5
		verticalItemAlignment: Grid.AlignVCenter
		horizontalItemAlignment: Grid.AlignHCenter
		scale: root.pressScale

		Item {
			implicitWidth: Math.max(glyph.implicitWidth, root.glyphSize + 4)
			implicitHeight: glyph.implicitHeight

			// nf-fa-users: the council.
			Text {
				id: glyph
				anchors.centerIn: parent
				text: "\uf0c0"
				color: root.foreground
				opacity: root.view.unknown ? 0.55 : 1
				font.family: root.fontFamily
				font.pixelSize: root.glyphSize
				renderType: Text.NativeRendering
			}

			// Unknown capture state: hollow ring, never shown as "off".
			Rectangle {
				visible: root.view.unknown
				anchors.right: parent.right
				anchors.top: parent.top
				width: 7
				height: 7
				radius: 3.5
				color: "transparent"
				border.width: 1.5
				border.color: root.foreground
			}
		}

		// nf-fa-desktop / nf-fa-microphone.
		CapturePill {
			visible: root.view.screen
			glyph: "\uf108"
		}

		CapturePill {
			visible: root.view.mic
			glyph: "\uf130"
		}

		Text {
			visible: root.view.label !== "" && !root.vertical
			text: root.view.label
			color: root.foreground
			elide: Text.ElideRight
			width: Math.min(implicitWidth, 140)
			font.family: root.fontFamily
			font.pixelSize: root.fontSize
			renderType: Text.NativeRendering
		}
	}

	onPressed: function(button) {
		if (button === Qt.LeftButton) Util.execArgv(["omp", "council", "open", "--install", root.install])
	}
}
