import type { ReactNode } from "react";

export type IconName =
  | "search"
  | "panel"
  | "settings"
  | "sliders"
  | "plus"
  | "chat"
  | "clock"
  | "calendar"
  | "pulse"
  | "branch"
  | "rank"
  | "phone"
  | "more"
  | "menu"
  | "mic"
  | "arrowUp"
  | "arrowLeft"
  | "arrowDown"
  | "x"
  | "check"
  | "checkDouble"
  | "file"
  | "image"
  | "task"
  | "camera"
  | "copy"
  | "reply"
  | "chevronDown"
  | "chevronRight"
  | "refresh"
  | "trash"
  | "download"
  | "pause"
  | "play"
  | "stop"
  | "server"
  | "globe"
  | "cpu"
  | "gauge"
  | "key"
  | "wifiOff"
  | "alert"
  | "integrations"
  | "layers"
  | "bell"
  | "link"
  | "qr"
  | "paperclip"
  | "volume"
  | "edit"
  | "power"
  | "moon"
  | "sun"
  | "terminal"
  | "widget"
  | "permission"
  | "question"
  | "instanceAdd";

/** Outline over a faint fill of itself, for the icons that title a card. */
const toned = (outline: string, detail: string) => (
  <>
    <path d={outline} fill="currentColor" fillOpacity={0.15} />
    <path d={detail} />
  </>
);

export const ICON_SHAPES: Record<IconName, ReactNode> = {
  permission: toned("M12 3.200l7 2.600v5.400c0 4.400-2.900 7.700-7 9.600-4.100-1.900-7-5.200-7-9.600V5.800z", "M10.3 10.6a1.7 1.7 0 1 0 3.4 0a1.7 1.7 0 1 0 -3.4 0zM12 12.300v2.700"),
  question: toned("M12 4c4.700 0 8.500 3.200 8.500 7.300s-3.800 7.300-8.500 7.300c-.9 0-1.800-.1-2.600-.3L5.600 20.300l.6-3.500c-1.700-1.300-2.700-3.300-2.700-5.500C3.500 7.200 7.300 4 12 4z", "M10 9.500a2.050 2.050 0 1 1 3 1.850c-.7.4-1 .75-1 1.450M12 15.200h.01"),
  instanceAdd: <path d="M5.8 4.5h12.4a1.8 1.8 0 0 1 1.8 1.8v2.4a1.8 1.8 0 0 1 -1.8 1.8h-12.4a1.8 1.8 0 0 1 -1.8 -1.8v-2.4a1.8 1.8 0 0 1 1.8 -1.8zM11 19.500H5.800A1.800 1.800 0 0 1 4 17.700v-2.400a1.800 1.800 0 0 1 1.800-1.800H11M7.500 7.500h.01M7.500 16.500h.01M17.500 14v6M14.500 17h6" />,
  settings: (
    <>
      <path d="M10 3.8a2.1 2.1 0 0 1 4 0 2.1 2.1 0 0 0 3 1.25 2.1 2.1 0 0 1 2.95 2.95A2.1 2.1 0 0 0 21.2 11a2.1 2.1 0 0 1 0 4 2.1 2.1 0 0 0-1.25 3A2.1 2.1 0 0 1 17 20.95a2.1 2.1 0 0 0-3 1.25 2.1 2.1 0 0 1-4 0 2.1 2.1 0 0 0-3-1.25A2.1 2.1 0 0 1 4.05 18a2.1 2.1 0 0 0-1.25-3 2.1 2.1 0 0 1 0-4 2.1 2.1 0 0 0 1.25-3A2.1 2.1 0 0 1 7 5.05a2.1 2.1 0 0 0 3-1.25Z" transform="translate(1.2 .3) scale(.9)" />
      <circle cx="12" cy="12" r="3.25" />
    </>
  ),
  panel: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="4" />
      <path d="M9 4v16" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.8" />
      <path d="M16 16l5 5" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14M5 12h14" />
    </>
  ),
  chat: (
    <>
      <path d="M20.5 11.5a8 8 0 0 1-8 8H5.5l-2.5 2V11.5a8 8 0 0 1 8-8h1.5a8 8 0 0 1 8 8z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="4" />
      <path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2" />
    </>
  ),
  pulse: <path d="M2 12h5l3-8 4 16 3-8h5" />,
  branch: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="18" cy="12" r="2" />
      <circle cx="6" cy="19" r="2" />
      <path d="M6 7v10m0-5h10" />
    </>
  ),
  rank: <path d="M4 6h10M4 12h7M4 18h4m10-1V5m-3 3 3-3 3 3" />,
  phone: (
    <>
      <path d="M6.6 4h2.6l1.6 4-2 1.4a11 11 0 0 0 5.8 5.8l1.4-2 4 1.6v2.6a2 2 0 0 1-2.2 2A16 16 0 0 1 4.6 6.2 2 2 0 0 1 6.6 4z" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </>
  ),
  menu: (
    <>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M8.5 21h7" />
    </>
  ),
  arrowUp: (
    <>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </>
  ),
  arrowLeft: (
    <>
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </>
  ),
  arrowDown: (
    <>
      <path d="M12 5v14M6 13l6 6 6-6" />
    </>
  ),
  x: (
    <>
      <path d="M6 6l12 12M18 6L6 18" />
    </>
  ),
  check: (
    <>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </>
  ),
  checkDouble: (
    <>
      <path d="M2.5 12.5l3.6 3.6 7.4-7.8M9.5 15.6l.9.9 7.4-7.8M15.6 12.2l4.9-5.1" />
    </>
  ),
  file: toned("M7.500 3.500h5.700L18.500 8.800v9.700a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z", "M13 3.700V7a2 2 0 0 0 2 2h3.300M8.800 13h6.400M8.800 16.300h4"),
  image: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M4.5 17l4.7-4.7 3.3 3.3 2.5-2.5 4.5 4.4" />
    </>
  ),
  task: (
    <>
      <path d="M4 7.5l2 2 3.5-3.5M4 16l2 2 3.5-3.5M12.5 8H20M12.5 17H20" />
    </>
  ),
  camera: (
    <>
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7H8l1.4-2h5.2L16 7h2.5A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-9z" />
      <circle cx="12" cy="13" r="3.2" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </>
  ),
  reply: (
    <>
      <path d="M9.5 7 5 11.5 9.5 16" />
      <path d="M5 11.5h8.5a5 5 0 0 1 5 5V18" />
    </>
  ),
  chevronDown: (
    <>
      <path d="M6 9.5l6 6 6-6" />
    </>
  ),
  chevronRight: (
    <>
      <path d="M9.5 6l6 6-6 6" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.4-5.7M20 4.5V10h-5.5" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4l.9-12" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14" />
    </>
  ),
  pause: (
    <>
      <rect x="6.5" y="5" width="4" height="14" rx="1.4" />
      <rect x="13.5" y="5" width="4" height="14" rx="1.4" />
    </>
  ),
  play: (
    <>
      <path d="M8 5.6v12.8a.8.8 0 0 0 1.2.7l10-6.4a.8.8 0 0 0 0-1.4l-10-6.4A.8.8 0 0 0 8 5.6z" />
    </>
  ),
  stop: (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </>
  ),
  server: (
    <>
      <rect x="4" y="4.5" width="16" height="6" rx="1.8" />
      <rect x="4" y="13.5" width="16" height="6" rx="1.8" />
      <path d="M7.5 7.5h.01M7.5 16.5h.01" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5S9.4 5.9 12 3.5z" />
    </>
  ),
  cpu: (
    <>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" />
      <rect x="9.8" y="9.8" width="4.4" height="4.4" rx="0.8" />
      <path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3" />
    </>
  ),
  gauge: (
    <>
      <path d="M4.5 17a8.5 8.5 0 1 1 15 0" />
      <path d="M12 13.5l3.5-4.5" />
      <circle cx="12" cy="14" r="1.3" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="3.5" />
      <path d="M10.6 12.4L19.5 3.5M16 7l2.5 2.5M13.5 9.5L16 12" />
    </>
  ),
  wifiOff: (
    <>
      <path d="M3.5 8.5a14.5 14.5 0 0 1 4.2-2.6M9.5 5.2a14.5 14.5 0 0 1 11 3.3M6.5 11.7a10 10 0 0 1 2.2-1.4M11 9.9a10 10 0 0 1 6.5 1.8M9.4 15a5.2 5.2 0 0 1 5.2 0" />
      <circle cx="12" cy="18.5" r="0.9" fill="currentColor" stroke="none" />
      <path d="M4 4l16 16" />
    </>
  ),
  alert: toned("M12 4c.8 0 1.500.4 1.900 1.100l6 10.900c.8 1.400-.3 3.200-1.900 3.200H6c-1.600 0-2.700-1.800-1.900-3.200l6-10.900C10.500 4.400 11.200 4 12 4z", "M12 9.300v3.900M12 16h.01"),
  integrations: (
    <>
      <rect x="3" y="4" width="7" height="7" rx="2" />
      <rect x="3" y="14" width="7" height="7" rx="2" />
      <rect x="13" y="14" width="7" height="7" rx="2" />
      <rect x="14" y="3" width="7" height="7" rx="2" transform="rotate(30 17.5 6.5)" />
    </>
  ),
  layers: (
    <>
      <path d="M12 4l8 4.2-8 4.2-8-4.2L12 4z" />
      <path d="M4.5 12.2L12 16.2l7.5-4M4.5 16L12 20l7.5-4" />
    </>
  ),
  bell: (
    <>
      <path d="M6 16.5V11a6 6 0 1 1 12 0v5.5l1.5 1.5h-15L6 16.5zM10 20.5a2 2 0 0 0 4 0" />
    </>
  ),
  link: (
    <>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5" />
    </>
  ),
  qr: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1" />
      <path d="M13.5 13.5h2.5v2.5h-2.5zM17.5 17.5H20V20h-2.5zM13.5 18.5h1M18.5 13.5h1.5" />
    </>
  ),
  paperclip: (
    <>
      <path d="M20 11.5l-7.8 7.8a5 5 0 0 1-7-7l8-8a3.4 3.4 0 0 1 4.8 4.8l-8 8a1.8 1.8 0 0 1-2.6-2.6l7.2-7.2" />
    </>
  ),
  volume: (
    <>
      <path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4zM15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
    </>
  ),
  edit: (
    <>
      <path d="M4.5 19.5l1-4L16 5a2.1 2.1 0 0 1 3 3L8.5 18.5l-4 1zM14 7l3 3" />
    </>
  ),
  power: (
    <>
      <path d="M12 3.5v8M7 6.5a7.5 7.5 0 1 0 10 0" />
    </>
  ),
  moon: (
    <>
      <path d="M20.7 14a9 9 0 0 1-10.6-11 9 9 0 1 0 10.6 11Z" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
    </>
  ),
  terminal: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4" />
    </>
  ),
  widget: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M3.5 9.5h17" />
      <rect x="7" y="12.5" width="4.5" height="4" rx="1" />
      <path d="M14.5 13h2.5M14.5 16h2.5" />
    </>
  ),
};
