/** Council icon set: 24-px grid, 1.75 stroke, currentColor. Drawn for this feature (no third-party glyphs). */
import type React from "react";

interface IconProps {
	size?: number;
	title?: string;
	className?: string;
}

function make(paths: React.ReactNode, filled = false) {
	return function Icon({ size = 20, title, className }: IconProps): React.JSX.Element {
		return (
			<svg
				width={size}
				height={size}
				viewBox="0 0 24 24"
				fill={filled ? "currentColor" : "none"}
				stroke={filled ? "none" : "currentColor"}
				strokeWidth={1.75}
				strokeLinecap="round"
				strokeLinejoin="round"
				className={className}
				role={title ? "img" : undefined}
				aria-hidden={title ? undefined : true}
				aria-label={title}
				focusable="false"
			>
				{paths}
			</svg>
		);
	};
}

export const IconChats = make(
	<>
		<path d="M4 5.5h16a1 1 0 0 1 1 1V16a1 1 0 0 1-1 1h-9l-4.5 3.5V17H4a1 1 0 0 1-1-1V6.5a1 1 0 0 1 1-1Z" />
		<path d="M7.5 10h9M7.5 13h6" />
	</>,
);
export const IconUser = make(
	<>
		<circle cx="12" cy="8.5" r="3.75" />
		<path d="M4.5 20c.8-3.6 3.8-5.75 7.5-5.75S18.7 16.4 19.5 20" />
	</>,
);
export const IconUsers = make(
	<>
		<circle cx="9" cy="9" r="3.25" />
		<path d="M3 19c.6-3 3-4.75 6-4.75S14.4 16 15 19" />
		<path d="M15.5 5.9a3.25 3.25 0 0 1 0 6.2M17.5 14.6c1.8.6 3.1 2.1 3.5 4.4" />
	</>,
);
export const IconMemory = make(
	<>
		<path d="M12 4.5c-2-1.5-5.5-.8-6 2.2-2 .5-2.8 3-1.5 4.6-1 1.8.2 4.2 2.3 4.4.4 2.4 3.4 3.6 5.2 1.8" />
		<path d="M12 4.5c2-1.5 5.5-.8 6 2.2 2 .5 2.8 3 1.5 4.6 1 1.8-.2 4.2-2.3 4.4-.4 2.4-3.4 3.6-5.2 1.8" />
		<path d="M12 4.5v13" />
	</>,
);
export const IconEye = make(
	<>
		<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
		<circle cx="12" cy="12" r="3" />
	</>,
);
export const IconRoutine = make(
	<>
		<circle cx="12" cy="12" r="8.5" />
		<path d="M12 7.5V12l3 2" />
	</>,
);
export const IconTarget = make(
	<>
		<circle cx="12" cy="12" r="8.5" />
		<circle cx="12" cy="12" r="4.5" />
		<circle cx="12" cy="12" r="1" />
	</>,
);
export const IconTerminal = make(
	<>
		<rect x="3" y="4.5" width="18" height="15" rx="2" />
		<path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" />
	</>,
);
export const IconSliders = make(
	<>
		<path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
		<circle cx="16" cy="7" r="2" />
		<circle cx="10" cy="17" r="2" />
	</>,
);
export const IconShield = make(
	<>
		<path d="M12 3 5 6v5.5c0 4.3 2.9 8 7 9.5 4.1-1.5 7-5.2 7-9.5V6l-7-3Z" />
		<path d="m9 12 2.2 2.2L15.5 10" />
	</>,
);
export const IconSettings = make(
	<>
		<circle cx="12" cy="12" r="3" />
		<path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" />
	</>,
);
export const IconSearch = make(
	<>
		<circle cx="11" cy="11" r="6.5" />
		<path d="m16 16 4.5 4.5" />
	</>,
);
export const IconPlus = make(<path d="M12 5v14M5 12h14" />);
export const IconClose = make(<path d="M6 6l12 12M18 6 6 18" />);
export const IconBack = make(<path d="M15 5 8 12l7 7" />);
export const IconMore = make(
	<>
		<circle cx="12" cy="5.5" r="1.2" fill="currentColor" />
		<circle cx="12" cy="12" r="1.2" fill="currentColor" />
		<circle cx="12" cy="18.5" r="1.2" fill="currentColor" />
	</>,
);
export const IconPhone = make(
	<path d="M6.6 3.5h2.7l1.4 4.1-2 1.4a12 12 0 0 0 6.3 6.3l1.4-2 4.1 1.4v2.7a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2Z" />,
);
export const IconPhoneEnd = make(
	<path d="M3.5 13.8c4.6-4.4 12.4-4.4 17 0l-1.6 2.4-3.7-1.2v-2.3a10 10 0 0 0-6.4 0V15l-3.7 1.2-1.6-2.4Z" />,
);
export const IconMic = make(
	<>
		<rect x="9" y="3" width="6" height="11" rx="3" />
		<path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
	</>,
);
export const IconMicOff = make(
	<>
		<path d="M15 9.5V6a3 3 0 0 0-5.6-1.5M9 9v2a3 3 0 0 0 4.6 2.5" />
		<path d="M5.5 11a6.5 6.5 0 0 0 10.4 5.2M18.5 11c0 .8-.1 1.5-.4 2.2M12 17.5V21M3.5 3.5l17 17" />
	</>,
);
export const IconVolume = make(
	<>
		<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4v-5Z" />
		<path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
	</>,
);
export const IconVolumeOff = make(
	<>
		<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4v-5Z" />
		<path d="m16 9.5 5 5M21 9.5l-5 5" />
	</>,
);
export const IconScreen = make(
	<>
		<rect x="3" y="4.5" width="18" height="12" rx="1.5" />
		<path d="M9 20h6M12 16.5V20" />
	</>,
);
export const IconScreenOff = make(
	<>
		<path d="M7 4.5h12.5A1.5 1.5 0 0 1 21 6v9a1.5 1.5 0 0 1-.6 1.2M15 16.5H4.5A1.5 1.5 0 0 1 3 15V6a1.5 1.5 0 0 1 .7-1.3" />
		<path d="M9 20h6M12 16.5V20M3 3l18 18" />
	</>,
);
export const IconPip = make(
	<>
		<rect x="3" y="4.5" width="18" height="15" rx="2" />
		<rect x="12" y="11.5" width="7" height="6" rx="1" />
	</>,
);
export const IconExpand = make(<path d="M14.5 4.5h5v5M9.5 19.5h-5v-5M19.5 4.5l-6 6M4.5 19.5l6-6" />);
export const IconWaves = make(<path d="M3 12h2M7 8v8M11 5v14M15 9v6M19 7v10M21 12h0" />);
export const IconPin = make(
	<>
		<path d="M9 3.5h6l-1 5 3 3v2H7v-2l3-3-1-5Z" />
		<path d="M12 13.5v7" />
	</>,
);
export const IconStar = make(
	<path d="m12 3.8 2.5 5.2 5.6.7-4.1 3.9 1 5.6L12 16.5l-5 2.7 1-5.6-4.1-3.9 5.6-.7L12 3.8Z" />,
);
export const IconStarFilled = make(
	<path d="m12 3.8 2.5 5.2 5.6.7-4.1 3.9 1 5.6L12 16.5l-5 2.7 1-5.6-4.1-3.9 5.6-.7L12 3.8Z" />,
	true,
);
export const IconReply = make(<path d="M9.5 7 4.5 12l5 5M4.5 12H14a5.5 5.5 0 0 1 5.5 5.5V19" />);
export const IconSmile = make(
	<>
		<circle cx="12" cy="12" r="8.5" />
		<path d="M8.5 14.5a4.5 4.5 0 0 0 7 0" />
		<circle cx="9" cy="10" r=".9" fill="currentColor" />
		<circle cx="15" cy="10" r=".9" fill="currentColor" />
	</>,
);
export const IconEdit = make(<path d="m15 5 4 4L9 19H5v-4L15 5ZM13 7l4 4" />);
export const IconThread = make(
	<>
		<path d="M5 5.5h14v9H11l-4 3v-3H5v-9Z" />
		<path d="M9 9.5h6" />
	</>,
);
export const IconCopy = make(
	<>
		<rect x="8.5" y="8.5" width="11" height="11" rx="2" />
		<path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
	</>,
);
export const IconPaperclip = make(
	<path d="m19.5 11.5-7.3 7.3a4.6 4.6 0 0 1-6.5-6.5l7.6-7.6a3 3 0 0 1 4.3 4.3l-7.6 7.6a1.5 1.5 0 0 1-2.1-2.1l7-7" />,
);
export const IconSend = make(<path d="M4 12 20 4.5 13.5 20l-2.3-6.7L4 12Z" />, false);
export const IconStop = make(<rect x="6.5" y="6.5" width="11" height="11" rx="2" />, true);
export const IconPlay = make(<path d="M7.5 5v14l11-7-11-7Z" />, true);
export const IconPause = make(
	<>
		<rect x="6.5" y="5" width="3.5" height="14" rx="1" />
		<rect x="14" y="5" width="3.5" height="14" rx="1" />
	</>,
	true,
);
export const IconCheck = make(<path d="m5 12.5 4 4L19 7" />);
export const IconCheckDouble = make(<path d="m2.5 12.5 4 4L16 7M11 15.5l1 1L21.5 7" />);
export const IconClock = make(
	<>
		<circle cx="12" cy="12" r="8" />
		<path d="M12 8v4.2l2.6 1.6" />
	</>,
);
export const IconTrash = make(<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" />);
export const IconAlert = make(
	<>
		<path d="M12 3.5 21.5 20h-19L12 3.5Z" />
		<path d="M12 10v4M12 17v.01" />
	</>,
);
export const IconOffline = make(
	<>
		<path d="M3 3l18 18M8.5 16a5 5 0 0 1 7 0M5 12.5a10 10 0 0 1 4-2.3M14.5 10.3A10 10 0 0 1 19 12.5M2 9a15 15 0 0 1 4.2-2.7M11 5.6A15 15 0 0 1 22 9" />
		<circle cx="12" cy="19.5" r=".8" fill="currentColor" />
	</>,
);
export const IconLock = make(
	<>
		<rect x="5" y="10.5" width="14" height="10" rx="2" />
		<path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
	</>,
);
export const IconFile = make(
	<>
		<path d="M14 3.5H7a1.5 1.5 0 0 0-1.5 1.5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8L14 3.5Z" />
		<path d="M14 3.5V8h4.5" />
	</>,
);
export const IconLink = make(
	<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
);
export const IconTimer = make(
	<>
		<circle cx="12" cy="13" r="7.5" />
		<path d="M12 13V9.5M9.5 2.5h5" />
	</>,
);
export const IconBolt = make(<path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" />);
export const IconSmartphone = make(
	<>
		<rect x="6.5" y="2.5" width="11" height="19" rx="2" />
		<path d="M11 18.5h2" />
	</>,
);
export const IconThumbUp = make(
	<path d="M7.5 10.5V20H4.5v-9.5h3ZM7.5 10.5l4-7c1.6 0 2.5 1.2 2 2.8L12.8 9.5h5.4a2 2 0 0 1 2 2.4l-1.3 6.3a2 2 0 0 1-2 1.6H7.5" />,
);
export const IconThumbDown = make(
	<path d="M7.5 13.5V4H4.5v9.5h3ZM7.5 13.5l4 7c1.6 0 2.5-1.2 2-2.8l-.7-3.2h5.4a2 2 0 0 0 2-2.4l-1.3-6.3a2 2 0 0 0-2-1.6H7.5" />,
);
export const IconSparkle = make(<path d="M12 3.5 13.8 10l6.7 2-6.7 2L12 20.5 10.2 14l-6.7-2 6.7-2L12 3.5Z" />);
