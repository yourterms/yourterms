// Line icons on a 24 px grid, drawn in the current text colour. Each is decorative:
// the control it sits in carries the text or label.
import type { ReactNode } from "react";

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-4 flex-none fill-none stroke-current stroke-[1.75] [stroke-linecap:round] [stroke-linejoin:round]"
    >
      {children}
    </svg>
  );
}

export function NewChatIcon() {
  return (
    <Icon>
      <path d="M12 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5" />
      <path d="M17.5 3.5a2.1 2.1 0 0 1 3 3L13 14l-4 1 1-4z" />
    </Icon>
  );
}

// Reply in thread: one speech bubble with lines of text, the metaphor of Slack's thread icon,
// drawn in this set.
export function ThreadIcon() {
  return (
    <Icon>
      <path d="M5.5 4.5h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-4.5 3.5v-3.5h-.5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z" />
      <path d="M7.5 9h9M7.5 13h6" />
    </Icon>
  );
}

// Forward message… and Share file…: Slack's curved arrow to the right.
export function ForwardIcon() {
  return (
    <Icon>
      <path d="M14.5 5.5L20 11l-5.5 5.5M20 11h-9.5A5.5 5.5 0 0 0 5 16.5v2" />
    </Icon>
  );
}

export function SearchIcon() {
  return (
    <Icon>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" />
    </Icon>
  );
}

// The agent's memory: a notebook.
export function MemoryIcon() {
  return (
    <Icon>
      <path d="M6 4.5h11a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H6z" />
      <path d="M6 4.5v15M10 9h5M10 12.5h4" />
    </Icon>
  );
}

// A skill: a spark.
export function SkillIcon() {
  return (
    <Icon>
      <path d="M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z" />
    </Icon>
  );
}

// A connection to an MCP server: a plug.
export function ConnectionIcon() {
  return (
    <Icon>
      <path d="M9 4v4M15 4v4M7 8h10v3a5 5 0 0 1-10 0zM12 16v4" />
    </Icon>
  );
}

// The agent's menu: sliders.
export function SlidersIcon() {
  return (
    <Icon>
      <path d="M5 7h8M17 7h2M5 17h2M11 17h8" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </Icon>
  );
}

export function FileIcon() {
  return (
    <Icon>
      <path d="M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5z" />
      <path d="M13.5 3.5v5h5" />
    </Icon>
  );
}

export function PaperclipIcon() {
  return (
    <Icon>
      <path d="M19.5 11.5l-7.4 7.4a4.6 4.6 0 0 1-6.5-6.5l7.8-7.8a3 3 0 0 1 4.3 4.3l-7.8 7.8a1.5 1.5 0 0 1-2.1-2.1l7.1-7.1" />
    </Icon>
  );
}

export function DownloadIcon() {
  return (
    <Icon>
      <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" />
    </Icon>
  );
}

export function TrashIcon() {
  return (
    <Icon>
      <path d="M4.5 7h15M10 4.5h4M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5" />
    </Icon>
  );
}

/** The member's profile. */
export function PersonIcon() {
  return (
    <Icon>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </Icon>
  );
}

/** The app's Settings, apart from an agent's settings' sliders. */
export function GearIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M6 18l1.4-1.4M16.6 7.4 18 6" />
    </Icon>
  );
}

/** Reset chat: an eraser, apart from Restore's arrow, so one icon does not mean both. */
export function EraserIcon() {
  return (
    <Icon>
      <path d="m7.5 19.5-3.3-3.3a1.8 1.8 0 0 1 0-2.6l8.4-8.4a1.8 1.8 0 0 1 2.6 0l4.6 4.6a1.8 1.8 0 0 1 0 2.6l-7.1 7.1M19.5 19.5h-12M9 10l6 6" />
    </Icon>
  );
}

export function SidebarIcon() {
  return (
    <Icon>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9.5 4.5v15" />
    </Icon>
  );
}

export function MoreIcon() {
  return (
    <Icon>
      <path d="M6 12h.01M12 12h.01M18 12h.01" className="stroke-[2.5]" />
    </Icon>
  );
}

export function PlusIcon() {
  return (
    <Icon>
      <path d="M12 5v14M5 12h14" />
    </Icon>
  );
}

export function FolderIcon() {
  return (
    <Icon>
      <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.6l2 2h7.4a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
    </Icon>
  );
}

export function ChevronIcon() {
  return (
    <Icon>
      <path d="M9 6l6 6-6 6" />
    </Icon>
  );
}

export function ChevronDownIcon() {
  return (
    <Icon>
      <path d="M6 9l6 6 6-6" />
    </Icon>
  );
}

export function ChevronUpIcon() {
  return (
    <Icon>
      <path d="M6 15l6-6 6 6" />
    </Icon>
  );
}

export function ArrowLeftIcon() {
  return (
    <Icon>
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </Icon>
  );
}

export function ArrowDownIcon() {
  return (
    <Icon>
      <path d="M12 5v14M6 13l6 6 6-6" />
    </Icon>
  );
}

export function CopyIcon() {
  return (
    <Icon>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </Icon>
  );
}

export function CheckIcon() {
  return (
    <Icon>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Icon>
  );
}

export function PencilIcon() {
  return (
    <Icon>
      <path d="M15.5 4.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z" />
    </Icon>
  );
}

// Layers, for background work.
export function BackgroundIcon() {
  return (
    <Icon>
      <path d="M12 4l8 4-8 4-8-4z" />
      <path d="M4 12l8 4 8-4M4 16l8 4 8-4" />
    </Icon>
  );
}

// A clock with an arrow round it, for a routine: work that comes back on a schedule.
export function RoutineIcon() {
  return (
    <Icon>
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 4v4h-4" />
      <path d="M12 8v4l2.5 2.5" />
    </Icon>
  );
}

// An eye struck through, for Hide.
export function HideIcon() {
  return (
    <Icon>
      <path d="M3.5 12s3-6 8.5-6 8.5 6 8.5 6-3 6-8.5 6-8.5-6-8.5-6z" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M4 4l16 16" />
    </Icon>
  );
}

// The primary agent's mark, as Grok Bot stars its primary Bot.
export function StarIcon() {
  return (
    <Icon>
      <path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z" />
    </Icon>
  );
}

export function PinIcon() {
  return (
    <Icon>
      <path d="M9 4h6M10 4v5l-3 4h10l-3-4V4M12 13v7" />
    </Icon>
  );
}

export function ArchiveIcon() {
  return (
    <Icon>
      <rect x="3.5" y="4.5" width="17" height="4" rx="1" />
      <path d="M5 8.5v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-9M10 12.5h4" />
    </Icon>
  );
}

export function RestoreIcon() {
  return (
    <Icon>
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" />
      <path d="M4.5 4.5V9H9" />
    </Icon>
  );
}

export function CloseIcon() {
  return (
    <Icon>
      <path d="M6 6l12 12M18 6L6 18" />
    </Icon>
  );
}

export function StopIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="size-3 flex-none fill-current"
    >
      <rect x="3" y="3" width="10" height="10" rx="1.5" />
    </svg>
  );
}

// The app-error mark: a crimson disc with a white exclamation, always beside the word for the error.
export function ErrorIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-4 flex-none">
      <circle cx="8" cy="8" r="7" className="fill-crimson" />
      <path
        d="M8 4.5v4.25"
        className="stroke-[#fff] stroke-[1.75] [stroke-linecap:round]"
      />
      <circle cx="8" cy="11.25" r="1" className="fill-[#fff]" />
    </svg>
  );
}

// The busy mark: a ring with a gap that shows only once a state has lasted 150 ms, then turns.
// With reduced motion it shows at once and stands still. 14 px, or 12 px `small` after a name.
export function Spinner({ small = false }: { small?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className={`${small ? "size-3" : "size-3.5"} flex-none fill-none stroke-current stroke-2 motion-safe:animate-spinner motion-safe:opacity-0`}
    >
      <circle cx="8" cy="8" r="6" className="opacity-25" />
      <path d="M8 2a6 6 0 0 1 6 6" className="[stroke-linecap:round]" />
    </svg>
  );
}

// The brand's YT monogram, in the drawing for letters wider than 32 px.
export function Logo({ className }: { className: string }) {
  return (
    <svg
      viewBox="0 0 1200 856"
      aria-hidden="true"
      className={`fill-logo ${className}`}
    >
      <path
        transform="scale(1 1.022)"
        d="M0 0H319V49L271 55Q225 60 248 102L387 349H391L526 110Q553 61 509 55L459 49V0H698V49L657 57Q623 63 595 111L420 416V607Q420 652 451 656L510 663V710H187V663L249 656Q278 652 278 607V417L99 105Q75 62 37 56L0 49Z"
      />
      <path
        transform="translate(533 146)"
        d="M0 211C31 63 110 0 223 0H500Q604 0 667 -23L651 214L599 225Q583 63 452 63H419V610Q419 654 454 658L524 665V710H166V665L238 658Q274 654 274 610V63H218C139 63 91 107 49 218Z"
      />
    </svg>
  );
}

// The top bar's menu button, Slack's three lines.
export function MenuIcon() {
  return (
    <Icon>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Icon>
  );
}

// The rail's Agents: two speech bubbles, as Slack's DMs.
export function AgentsIcon() {
  return (
    <Icon>
      <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h8a2.5 2.5 0 0 1 2.5 2.5v4.5A2.5 2.5 0 0 1 14 13.5H9l-3.5 3v-3H6A2.5 2.5 0 0 1 3.5 11z" />
      <path d="M19.5 9.5v5a2.5 2.5 0 0 1-2.5 2.5h-.5v2.5L13.5 17H11" />
    </Icon>
  );
}

// The rail's Activity: a bell, as Slack's.
export function BellIcon() {
  return (
    <Icon>
      <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z" />
      <path d="M10 20.5a2 2 0 0 0 4 0" />
    </Icon>
  );
}

// The connection banner's mark: a wifi sign struck through.
export function WifiOffIcon() {
  return (
    <Icon>
      <path d="M3.5 3.5l17 17" />
      <path d="M8.5 13.2a5 5 0 0 1 3.5-1.2M5.2 10a9.5 9.5 0 0 1 3-2M12 6.5a10 10 0 0 1 6.8 3.5" />
      <path d="M12 18h.01" className="stroke-[2.5]" />
    </Icon>
  );
}

// Tool rows, one per tool as OpenClaw's and Hermes's display tables give them.

// A command: a terminal prompt.
export function TerminalIcon() {
  return (
    <Icon>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M7.5 9.5l2.5 2.5-2.5 2.5M12.5 14.5h4" />
    </Icon>
  );
}

// The web: a globe.
export function GlobeIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8" />
      <path d="M4 12h16M12 4c2.2 2.3 3.2 5 3.2 8s-1 5.7-3.2 8c-2.2-2.3-3.2-5-3.2-8s1-5.7 3.2-8z" />
    </Icon>
  );
}

// A file written new: a page with a plus.
export function FilePlusIcon() {
  return (
    <Icon>
      <path d="M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5z" />
      <path d="M13.5 3.5v5h5M12 11.5v5M9.5 14h5" />
    </Icon>
  );
}

// Sharing: an arrow out of a tray.
export function ShareIcon() {
  return (
    <Icon>
      <path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 13v5.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V13" />
    </Icon>
  );
}

// An image: a frame with a hill and a sun.
export function ImageIcon() {
  return (
    <Icon>
      <rect x="4" y="4.5" width="16" height="15" rx="2" />
      <circle cx="9" cy="9.5" r="1.5" />
      <path d="M20 15.5l-4.5-4.5L6 19.5" />
    </Icon>
  );
}

// A question: a mark in a speech bubble.
export function QuestionIcon() {
  return (
    <Icon>
      <path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v8A2.5 2.5 0 0 1 17 17h-6l-4 3.5V17A2.5 2.5 0 0 1 4.5 14.5z" />
      <path d="M10 8.8a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9v.4" />
      <path d="M12 14h.01" className="stroke-[2.5]" />
    </Icon>
  );
}

// The model's reasoning (Thought process): a light bulb.
export function ThoughtIcon() {
  return (
    <Icon>
      <path d="M9 18h6M10 21h4" />
      <path d="M9 15c0-1.3-.7-2.2-1.6-3.1A5.5 5.5 0 1 1 16.6 12c-.9.9-1.6 1.8-1.6 3z" />
    </Icon>
  );
}

// Posting to the chat: a paper plane.
export function SendIcon() {
  return (
    <Icon>
      <path d="M20 4L4 10.5l6.5 3 3 6.5z" />
      <path d="M20 4l-9.5 9.5" />
    </Icon>
  );
}

// Stopping a background task: a square in a ring.
export function StopTaskIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.75" />
    </Icon>
  );
}
