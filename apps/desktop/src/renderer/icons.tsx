// Line icons on a 24 px grid, drawn in the current text colour. Each is decorative:
// the control it sits in carries the text or label.
import type { ReactNode } from "react";

export function Icon({ children }: { children: ReactNode }) {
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
      <path d="M12 3.6H7.5Q2.55 3.6 2.55 8.25v7.5q0 4.65 5.7 4.65h7.5q4.65 0 4.65-4.2V12M9 15l.825-4.05 8.1-7.95q1.35-1.35 2.955.15T21 6.075l-8.025 8.1Z" />
    </Icon>
  );
}

// Reply in thread: one speech bubble with lines of text, the metaphor of Slack's thread icon,
// drawn in this set.
export function ThreadIcon() {
  return (
    <Icon>
      <path d="M9.9 17.5 5.1 21v-4.5q-2.85-1.5-2.85-5.55v-1.8q0-5.65 6.75-5.65h6q6.75 0 6.75 5.65v2.25q0 6.1-6.75 6.1ZM7.5 8.55h9M7.5 12.45h5.25" />
    </Icon>
  );
}

// Forward message… and Share file…: Slack's curved arrow to the right.
export function ForwardIcon() {
  return (
    <Icon>
      <path d="M2.45 20.25v-2.9q0-7.6 8.15-7.6h10.75M15.05 3.4l6.4 6.35-6.4 6.35" />
    </Icon>
  );
}

export function SearchIcon() {
  return (
    <Icon>
      <path d="M18.3 10.575c0 4.8-2.895 7.68-7.74 7.68S2.85 15.375 2.85 10.575 5.745 2.85 10.56 2.85s7.74 2.85 7.74 7.725ZM16.35 16.35l4.845 4.845" />
    </Icon>
  );
}

// The agent's memory: a notebook.
export function MemoryIcon() {
  return (
    <Icon>
      <path d="M3.95 18.25V7.5q0-4.95 5.05-4.95h11.05v14.6H7.5q-3.55 0-3.55 2.15t3.55 2.15h11.7M17.4 17.15v4.3" />
    </Icon>
  );
}

// A skill: a spark.
export function SkillIcon() {
  return (
    <Icon>
      <path d="M12 2.7Q13.425 10.575 21.3 12 13.425 13.425 12 21.3 10.575 13.425 2.7 12 10.575 10.575 12 2.7Z" />
    </Icon>
  );
}

// A connection to an MCP server: a plug.
export function ConnectionIcon() {
  return (
    <Icon>
      <path d="M8.45 2.55V8M15.55 2.55V8M5.5 8h13v3.2q0 5.95-6.5 5.95T5.5 11.2ZM12 17.15v4.45" />
    </Icon>
  );
}

// The agent's menu: sliders.
export function SlidersIcon() {
  return (
    <Icon>
      <path d="M2.85 6.9h10M18.15 6.9h3M2.85 17.1h3M11.15 17.1h10" />
      <circle cx="15.5" cy="6.9" r="2.65" />
      <circle cx="8.5" cy="17.1" r="2.65" />
    </Icon>
  );
}

export function FileIcon() {
  return (
    <Icon>
      <path d="M4 7.2q0-4.8 5-4.8h4.5l6.5 6.5v8.05q0 4.55-5 4.55H9q-5 0-5-4.55ZM13.15 2.9v3.55q0 3 3 3H20" />
    </Icon>
  );
}

export function PaperclipIcon() {
  return (
    <Icon>
      <path d="M20.55 10.85l-7.65 7.6a5.55 5.55 0 0 1-7.85-7.85l6.05-6a3.7 3.7 0 0 1 5.25 5.25l-5.8 5.75a1.8 1.8 0 0 1-2.55-2.55l4.85-4.8" />
    </Icon>
  );
}

export function DownloadIcon() {
  return (
    <Icon>
      <path d="M11.5 3.25V15.7M5.5 9.75l6 6 6-6M2.95 20.25h17.1" />
    </Icon>
  );
}

export function TrashIcon() {
  return (
    <Icon>
      <path d="M3.75 6.75h16.5M9 6.75V5q0-1.6 1.8-1.6h2.4Q15 3.4 15 5v1.75M5.75 7l.85 10.9q.22 3.1 3.4 3.1h4q3.18 0 3.4-3.1L18.25 7M9.75 10.8v6M14.25 10.8v6" />
    </Icon>
  );
}

/** The member's profile. */
export function PersonIcon() {
  return (
    <Icon>
      <path d="M16.35 7.5c0 2.745-1.59 4.5-4.35 4.5S7.65 10.245 7.65 7.5 9.24 3 12 3s4.35 1.755 4.35 4.5ZM3.6 20.85c0.675-3.57 3.75-5.4 8.4-5.4s7.725 1.83 8.4 5.4" />
    </Icon>
  );
}

/** The app's Settings, apart from an agent's settings' sliders. */
export function GearIcon() {
  return (
    <Icon>
      <path d="M10.93 2.73L13.07 2.73Q13.72 2.73 13.85 3.4L14.1 4.89Q14.16 5.27 14.54 5.64A6.83 6.83 0 0 1 16.24 6.62Q16.75 6.76 17.11 6.63L18.52 6.1Q19.17 5.88 19.49 6.44L20.56 8.29Q20.89 8.85 20.37 9.3L19.21 10.26Q18.91 10.51 18.78 11.02A6.83 6.83 0 0 1 18.78 12.98Q18.91 13.49 19.21 13.74L20.37 14.7Q20.89 15.15 20.56 15.71L19.49 17.56Q19.17 18.12 18.52 17.9L17.11 17.37Q16.75 17.24 16.24 17.38A6.83 6.83 0 0 1 14.54 18.36Q14.16 18.73 14.1 19.11L13.85 20.6Q13.72 21.27 13.07 21.27L10.93 21.27Q10.28 21.27 10.15 20.6L9.9 19.11Q9.84 18.73 9.46 18.36A6.83 6.83 0 0 1 7.76 17.38Q7.25 17.24 6.89 17.37L5.48 17.9Q4.83 18.12 4.51 17.56L3.44 15.71Q3.11 15.15 3.63 14.7L4.79 13.74Q5.09 13.49 5.22 12.98A6.83 6.83 0 0 1 5.22 11.02Q5.09 10.51 4.79 10.26L3.63 9.3Q3.11 8.85 3.44 8.29L4.51 6.44Q4.83 5.88 5.48 6.1L6.89 6.63Q7.25 6.76 7.76 6.62A6.83 6.83 0 0 1 9.46 5.64Q9.84 5.27 9.9 4.89L10.15 3.4Q10.28 2.73 10.93 2.73Z" />
      <circle cx="12" cy="12" r="2.87" />
    </Icon>
  );
}

/** Reset chat: an eraser, apart from Restore's arrow, so one icon does not mean both. */
export function EraserIcon() {
  return (
    <Icon>
      <path d="M8 20.25 4.7 17Q2.6 14.9 4.7 12.8L12.5 5q2.1-2.1 4.2 0l3.1 3.1q2.1 2.1 0 4.2l-7.95 7.95M8.2 9.3l7.3 7.3M7.9 20.25h12.35" />
    </Icon>
  );
}

export function SidebarIcon() {
  return (
    <Icon>
      <path d="M2.5 7.5q0-3.75 4.25-3.75h10.5q4.25 0 4.25 3.75v9q0 3.75-4.25 3.75H6.75q-4.25 0-4.25-3.75ZM8.5 3.9v16.2" />
    </Icon>
  );
}

export function MoreIcon() {
  return (
    <Icon>
      <circle cx="12" cy="5.95" r="1.56" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.56" fill="currentColor" stroke="none" />
      <circle cx="12" cy="18.05" r="1.56" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function PlusIcon() {
  return (
    <Icon>
      <path d="M3.6 11.4h15.6M11.4 3.6v15.6" />
    </Icon>
  );
}

// Zoom out uses the horizontal stroke of Plus, separate from the window controls.
export function MinusIcon() {
  return (
    <Icon>
      <path d="M3.6 11.4h15.6" />
    </Icon>
  );
}

export function FolderIcon() {
  return (
    <Icon>
      <path d="M2.4 8.2q0-4.2 4.25-4.2h1.7q1.65 0 2.55 1.35l1.05 1.5h5.4q4.25 0 4.25 4.15v4.85q0 4.15-4.25 4.15H6.65Q2.4 20 2.4 15.85Z" />
    </Icon>
  );
}

export function ChevronIcon() {
  return (
    <Icon>
      <path d="M10 7l5 5-5 5" />
    </Icon>
  );
}

export function ChevronDownIcon() {
  return (
    <Icon>
      <path d="M6.25 9.5 12 15.25l5.75-5.75" />
    </Icon>
  );
}

export function ChevronUpIcon() {
  return (
    <Icon>
      <path d="M6.25 14.5 12 8.75l5.75 5.75" />
    </Icon>
  );
}

export function ArrowLeftIcon() {
  return (
    <Icon>
      <path d="M20 11.4H4.4M10.5 5.15 4.25 11.4l6.25 6.25" />
    </Icon>
  );
}

export function ArrowDownIcon() {
  return (
    <Icon>
      <path d="M11.4 4v15.6M5.15 13.5l6.25 6.25 6.25-6.25" />
    </Icon>
  );
}

// Jump to unread messages above. ChevronUpIcon collapses a section.
export function ArrowUpIcon() {
  return (
    <Icon>
      <path d="M11.4 20v-15.6M5.15 10.5l6.25-6.25 6.25 6.25" />
    </Icon>
  );
}

export function CopyIcon() {
  return (
    <Icon>
      <path d="M8.25 11.6q0-3.35 3.35-3.35h5.8q3.05 0 3.05 3.35v5.8q0 3.05-3.05 3.05h-5.8q-3.35 0-3.35-3.05ZM8.1 15.75H6.5q-2.95 0-2.95-3.35V6.5q0-2.95 2.95-2.95h5.9q3.35 0 3.35 2.95v1.6" />
    </Icon>
  );
}

export function CheckIcon() {
  return (
    <Icon>
      <path d="M3.75 12.45 9.525 18l11.025-12" />
    </Icon>
  );
}

export function PencilIcon() {
  return (
    <Icon>
      <path d="M14.4 4.1q1.85-1.85 3.7 0l1.8 1.8q1.85 1.85 0 3.7L8.95 20.55l-5.7.2.2-5.7ZM12.85 5.65l5.5 5.5" />
    </Icon>
  );
}

// Layers, for background work.
export function BackgroundIcon() {
  return (
    <Icon>
      <path d="M3.75 7.5 11.2 3.8q.8-.4 1.6 0l7.45 3.7-7.45 3.7q-.8.4-1.6 0ZM3.75 12l7.45 3.7q.8.4 1.6 0l7.45-3.7M3.75 16.5l7.45 3.7q.8.4 1.6 0l7.45-3.7" />
    </Icon>
  );
}

// Paired arrows show recurrence. The clock with a back arrow marks history.
export function RoutineIcon() {
  return (
    <Icon>
      <path d="M3.55 11.1v-.45q0-4.1 4.25-4.1h12.35M16.8 2.9l3.65 3.65-3.65 3.65M20.45 12.9v.45q0 4.1-4.25 4.1H3.85M7.2 21.1l-3.65-3.65L7.2 13.8" />
    </Icon>
  );
}

// An eye struck through, for Hide.
export function HideIcon() {
  return (
    <Icon>
      <path d="M3.55 3.55l16.9 16.9" />
      <path d="M6.6 7.3Q3.95 9 2.35 12q3.4 6.45 9.65 6.45 2.7 0 4.95-1.3M9.7 5.8q1.05-.25 2.3-.25 6.25 0 9.65 6.45-.95 1.85-2.3 3.15M8.85 12.3q.2 2.65 2.85 2.85" />
    </Icon>
  );
}

// The primary agent's mark, as Grok Bot stars its primary Bot.
export function StarIcon() {
  return (
    <Icon>
      <path
        fill="currentColor"
        stroke="none"
        d="M12 3.8l2.5 5.2 5.7.7-4.2 3.9 1.1 5.6L12 16.4l-5.1 2.8L8 13.6 3.8 9.7l5.7-.7z"
      />
    </Icon>
  );
}

export function PinIcon() {
  return (
    <Icon>
      <path d="M6.5 3.75h11M8.25 3.85v4.4q0 1.45-1.45 2.55l-.9.85q-1.45 1.3-1.45 2.6h15.1q0-1.3-1.45-2.6l-.9-.85q-1.45-1.1-1.45-2.55v-4.4M11.6 14.25V21" />
    </Icon>
  );
}

export function ArchiveIcon() {
  return (
    <Icon>
      <rect x="2.85" y="3.75" width="18.3" height="4.5" rx="1.5" />
      <path d="M4.75 8.25v8.25q0 3.75 3.75 3.75h7q3.75 0 3.75-3.75V8.25M9.5 12.75h5" />
    </Icon>
  );
}

// Bring an item back from the archive. Repeating a message action uses AgainIcon.
export function RestoreIcon() {
  return (
    <Icon>
      <rect x="3.35" y="2.65" width="17.3" height="4.1" rx="1.55" />
      <path d="M5.2 6.75v10.5q0 4 3.95 4h5.7q3.95 0 3.95-4V6.75M11.5 17.45V11.65M8.25 14.7l3.25-3.4 3.25 3.4" />
    </Icon>
  );
}

// Repeat a message action or put the message back in the composer.
export function AgainIcon() {
  return (
    <Icon>
      <path d="M16.5 6.75q5.25 0 5.25 6.75t-6 6.75h-7.5q-6 0-6-6.75t6-6.75h4.35M8.25 2.25l4.5 4.5-4.5 4.5" />
    </Icon>
  );
}

export function CloseIcon() {
  return (
    <Icon>
      <path d="M6 6l12 12" />
      <path d="M18 6 6 18" />
    </Icon>
  );
}

// Stop the current reply. A ring distinguishes a background task.
export function StopIcon() {
  return (
    <Icon>
      <rect
        x="6.9"
        y="6.9"
        width="10.2"
        height="10.2"
        rx="1.9"
        fill="currentColor"
        stroke="none"
      />
    </Icon>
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

// The busy mark appears after a delay so brief waits do not flash.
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

// The small drawing keeps the serifs legible at 16 to 32 px.
export function Logo({ className }: { className: string }) {
  return (
    <span aria-hidden="true" className={`@container inline-block ${className}`}>
      <span className="block h-full bg-monogram [mask:url(../../icon/yt-small.svg)_center/contain_no-repeat] @max-[16px]:hidden @[33px]:[mask-image:url(../../icon/yt.svg)]" />
    </span>
  );
}

// The top bar's menu button, Slack's three lines.
export function MenuIcon() {
  return (
    <Icon>
      <path d="M4 6.9h16M4 11.4h16M4 15.9h16" />
    </Icon>
  );
}

// The rail's Agents: two speech bubbles, as Slack's DMs.
export function AgentsIcon() {
  return (
    <Icon>
      <path d="M9 14.55 4.95 17.25V13.5Q2.025 12.375 2.025 8.55q0-6 6.225-6H10.5q6.15 0 6.15 6t-6.15 6ZM20.1 9.45q1.875 1.425 1.875 4.35 0 3.3-2.85 4.5v3.075L15 18.75H11.7" />
    </Icon>
  );
}

// The rail's Activity: a bell, as Slack's.
export function BellIcon() {
  return (
    <Icon>
      <path d="M3 17.25C6 13.5 4.95 11.55 5.625 8.175 6.3 4.725 8.55 3 12 3s5.7 1.725 6.375 5.175C19.05 11.55 18 13.5 21 17.25ZM9.45 20.25q2.55 2.25 5.1 0" />
    </Icon>
  );
}

// The connection banner's mark: a wifi sign struck through.
export function WifiOffIcon() {
  return (
    <Icon>
      <path d="M3.5 3.5l17 17M2 8.5q1.8-1.6 3.85-2.5M9.65 4.9Q10.8 4.75 12 4.75q5.75 0 10 3.75M5.25 12q2.05-1.85 4.85-2.35M14.75 9.85q2.25.65 4 2.15M8.5 15.4q1.55-1.4 3.5-1.4 1.4 0 2.45.65" />
      <circle cx="12" cy="18.7" r="1.4" fill="currentColor" stroke="none" />
    </Icon>
  );
}

// Tool rows, one per tool as OpenClaw's and Hermes's display tables give them.

// A command: a terminal prompt.
export function TerminalIcon() {
  return (
    <Icon>
      <path d="M3.5 8.25q0-4.25 4.1-4.25h8.8q4.1 0 4.1 4.25v7.5q0 4.25-4.1 4.25H7.6q-4.1 0-4.1-4.25ZM7.4 9.1l2.85 2.85L7.4 14.8M13 15.5h3.5" />
    </Icon>
  );
}

// The web: a globe.
export function GlobeIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8.75" />
      <path d="M4.6 7.65h3.5q2.55 0 2.55 2.55v.6q0 1.8 1.95 1.8h.55q2.1 0 2.1 1.9 0 .95-.7 1.8l-1.6 1.85q-.75.85-.75 2.35M14 3.65v1.8q0 2.85 2.85 2.85h2.85" />
    </Icon>
  );
}

// A file written new: a page with a plus.
export function FilePlusIcon() {
  return (
    <Icon>
      <path d="M4 7.2q0-4.8 5-4.8h4.5l6.5 6.5v8.05q0 4.55-5 4.55H9q-5 0-5-4.55ZM13.15 2.9v3.55q0 3 3 3H20" />
      <path d="M11.45 11.5v5.5M8.7 14.25h5.5" />
    </Icon>
  );
}

// Sharing: an arrow out of a tray.
export function ShareIcon() {
  return (
    <Icon>
      <path d="M11.55 14.25V3M7.05 7.5l4.5-4.5 4.5 4.5M5 11.5v5q0 3.75 3.75 3.75h6q3.75 0 3.75-3.75v-5" />
    </Icon>
  );
}

// An image: a frame with a hill and a sun.
export function ImageIcon() {
  return (
    <Icon>
      <path d="M2.5 8.5q0-4.75 4.75-4.75h9.5Q21.5 3.75 21.5 8.5v7q0 4.75-4.75 4.75h-9.5Q2.5 20.25 2.5 15.5ZM5.45 19.8l8.1-7.9q1.6-1.55 3.15 0l4.65 4.65" />
      <circle cx="8.7" cy="9" r="1.65" fill="currentColor" stroke="none" />
    </Icon>
  );
}

// A question: a mark in a speech bubble.
export function QuestionIcon() {
  return (
    <Icon>
      <path d="M10 18.1 5.25 21.3v-4.55q-2.55-1.4-2.55-5.4v-2q0-6.75 6.9-6.75h4.8q6.9 0 6.9 6.75v2q0 6.75-6.9 6.75Z" />
      <path d="M9.55 8.25q.3-1.95 2.5-1.95 2.4 0 2.4 2.05 0 1.35-1.6 2.15-.85.42-.85 1.1" />
      <circle cx="12" cy="14.45" r="1.02" fill="currentColor" stroke="none" />
    </Icon>
  );
}

// The model's reasoning (Thought process): a light bulb.
export function ThoughtIcon() {
  return (
    <Icon>
      <path d="M9 17.5h6M10 20.5h4" />
      <path d="M12 3.5a5.5 5.5 0 0 0-3.2 10c.7.5 1.2 1.3 1.2 2.2v.3h4v-.3c0-.9.5-1.7 1.2-2.2A5.5 5.5 0 0 0 12 3.5z" />
    </Icon>
  );
}

// Posting to the chat: a paper plane.
export function SendIcon() {
  return (
    <Icon>
      <path d="M3.4 10.1 19.9 3.25q1.45-.6.85.85L13.9 20.6q-.45 1.05-.9-.05l-2.85-6.7L3.45 11q-1.1-.45-.05-.9ZM10.15 13.85 20.3 3.7" />
    </Icon>
  );
}

// Stopping a background task: a square in a ring.
export function StopTaskIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8.5" />
      <rect
        x="8.9"
        y="8.9"
        width="6.2"
        height="6.2"
        rx="0.7"
        fill="currentColor"
        stroke="none"
      />
    </Icon>
  );
}

// Additional workspace controls.

// The small disclosure mark in group headings.
export function CaretIcon() {
  return (
    <Icon>
      <path fill="currentColor" stroke="none" d="M7 9.5h10l-5 6z" />
    </Icon>
  );
}

// An outlined warning for general use. ErrorIcon is the separate status mark.
export function AlertIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v5.5M12 16.5h.01" />
    </Icon>
  );
}

export function BuildingIcon() {
  return (
    <Icon>
      <path d="M5.35 20.15V6.4q0-1.3 1.35-1.3h6.2q1.35 0 1.35 1.3v13.75M14.25 9.9h3.25q1.25 0 1.25 1.35v8.9M3.25 20.15h17.5M8.85 9.7h1.9M8.85 14.2h1.9" />
    </Icon>
  );
}

export function ClockIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Icon>
  );
}

// A channel in the workspace.
export function HashIcon() {
  return (
    <Icon>
      <path d="M9.9 3.6 6.6 20.4M17.4 3.6 14.1 20.4M3.9 8.4h16.8M3 15.6h16.8" />
    </Icon>
  );
}

export function KeyIcon() {
  return (
    <Icon>
      <circle cx="7.05" cy="11.45" r="4.55" />
      <path d="M11.65 11.45h9.75v4.1M16.95 11.45v3" />
    </Icon>
  );
}

export function ListIcon() {
  return (
    <Icon>
      <path d="M9.3 5.35h10.95M9.3 11.35h10.95M9.3 17.35h10.95" />
      <circle cx="4.05" cy="5.35" r="1.22" fill="currentColor" stroke="none" />
      <circle cx="4.05" cy="11.35" r="1.22" fill="currentColor" stroke="none" />
      <circle cx="4.05" cy="17.35" r="1.22" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function LockIcon() {
  return (
    <Icon>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </Icon>
  );
}

// Maximise the window.
export function MaxIcon() {
  return (
    <Icon>
      <rect x="5.5" y="5.5" width="13" height="13" rx="0.75" />
    </Icon>
  );
}

// Minimise the window.
export function MinIcon() {
  return (
    <Icon>
      <path d="M6 12.65h12" />
    </Icon>
  );
}

// A plain message. ThreadIcon carries the reply lines.
export function MsgIcon() {
  return (
    <Icon>
      <path d="M4 5h16v11H9l-5 4z" />
    </Icon>
  );
}

export function PeopleIcon() {
  return (
    <Icon>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 19c.8-3.4 3.4-5 6.5-5s5.7 1.6 6.5 5M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2 .6 3.2 2.2 3.6 5" />
    </Icon>
  );
}

export function PlayIcon() {
  return (
    <Icon>
      <path d="M8 5l11 7-11 7z" />
    </Icon>
  );
}

export function ServerIcon() {
  return (
    <Icon>
      <path d="M6.5 2.6h11q3.05 0 3.05 2.85V7q0 2.85-3.05 2.85h-11q-3.05 0-3.05-2.85V5.45Q3.45 2.6 6.5 2.6ZM6.5 14.15h11q3.05 0 3.05 2.85v1.55q0 2.85-3.05 2.85h-11q-3.05 0-3.05-2.85V17q0-2.85 3.05-2.85Z" />
      <circle cx="7.5" cy="6.25" r="1.05" fill="currentColor" stroke="none" />
      <circle cx="7.5" cy="17.75" r="1.05" fill="currentColor" stroke="none" />
    </Icon>
  );
}

// Workspace and website.

export function MailIcon() {
  return (
    <Icon>
      <path d="M2.55 9.5q0-4.45 4.65-4.45h9.6q4.65 0 4.65 4.45v5q0 4.45-4.65 4.45H7.2q-4.65 0-4.65-4.45ZM3.15 7.1l6.95 5.35q1.9 1.45 3.8 0l6.95-5.35" />
    </Icon>
  );
}

export function CalendarIcon() {
  return (
    <Icon>
      <path d="M3.55 9.25q0-4.2 4.2-4.2h8.5q4.2 0 4.2 4.2v7.35q0 4.2-4.2 4.2h-8.5q-4.2 0-4.2-4.2ZM3.7 9.8h16.6M8.25 2.45v4.4m7.5-4.4v4.4" />
    </Icon>
  );
}

export function PhoneIcon() {
  return (
    <Icon>
      <path d="M3.2 6.85q-.2-2.25 1.65-2.95l2.3-.85q1.7-.6 2.4 1.05l1.2 2.95q.5 1.25-.6 2.2l-1.6 1.4q1.85 3.35 5.05 4.95l1.45-1.6q.95-1.1 2.2-.55l2.75 1.2q1.65.7 1.05 2.45l-.85 2.2q-.75 2-3.1 1.7C10.25 20.1 3.9 13.95 3.2 6.85Z" />
    </Icon>
  );
}

export function LinkIcon() {
  return (
    <Icon>
      <path d="M9.3 7.15H7.4q-5.15 0-5.15 4.85t5.15 4.85h1.9M14.7 7.15h1.9q5.15 0 5.15 4.85t-5.15 4.85h-1.9M7.25 11.55h9.5" />
    </Icon>
  );
}

export function ExternalLinkIcon() {
  return (
    <Icon>
      <path d="M10.1 5.25H7.8q-4.05 0-4.05 4.2V16q0 4.25 4.35 4.25h6.55q4.1 0 4.1-4.15v-2.3M10.15 13.85 20.25 3.75M13.7 3.75h6.55v6.55" />
    </Icon>
  );
}

// An arrow above a rule. The open tray belongs to ShareIcon.
export function UploadIcon() {
  return (
    <Icon>
      <path d="M11.5 16V3.55M5.5 9.5l6-6 6 6M2.95 20.25h17.1" />
    </Icon>
  );
}

export function InfoIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M11.55 11.1v5.35" />
      <circle cx="11.55" cy="7.55" r="1.08" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function FilterIcon() {
  return (
    <Icon>
      <path d="M4.5 4.4h15q2.25 0 .85 1.75l-5.45 6.6q-.6.7-.6 1.9v3.5L9.7 20.6v-5.95q0-1.2-.6-1.9l-5.45-6.6Q2.25 4.4 4.5 4.4Z" />
    </Icon>
  );
}

export function HomeIcon() {
  return (
    <Icon>
      <path d="M3.65 11.6q0-1.65 1.35-2.8l5.6-4.9q1.4-1.2 2.8 0L19 8.8q1.35 1.15 1.35 2.8v5.8q0 3-3.2 3h-2.4v-5.2q0-1.4-1.45-1.4h-2.6q-1.45 0-1.45 1.4v5.2h-2.4q-3.2 0-3.2-3Z" />
    </Icon>
  );
}

export function MicIcon() {
  return (
    <Icon>
      <path d="M8.4 6.4q0-3.9 3.6-3.9t3.6 3.9v3.4q0 3.85-3.6 3.85T8.4 9.8ZM5.25 10.1q0 7.15 6.75 7.15t6.75-7.15M12 17.25v4.25" />
    </Icon>
  );
}

export function SunIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="4.35" />
      <path d="M12 2.1v2.15M12 19.75v2.15M2.1 12h2.15m15.5 0h2.15M5 5l1.55 1.55M17.45 17.45 19 19M5 19l1.55-1.55M17.45 6.55 19 5" />
    </Icon>
  );
}

export function MoonIcon() {
  return (
    <Icon>
      <path d="M20.65 14.45A8.95 8.95 0 1 1 9.55 3.35c-1.2 3.1-.55 6.75 1.85 9.2s6.15 3.1 9.25 1.9Z" />
    </Icon>
  );
}

export function LogOutIcon() {
  return (
    <Icon>
      <path d="M10.5 3.75H7.6q-4.05 0-4.05 4.15v8.2q0 4.15 4.05 4.15h2.9M9 11.55h12.1M16.8 7l4.6 4.55-4.6 4.55" />
    </Icon>
  );
}

export function ShieldIcon() {
  return (
    <Icon>
      <path d="M12 2.85q3.7 2.25 8.05 2.9v4.5q0 7.7-8.05 11.25Q3.95 17.95 3.95 10.25v-4.5Q8.3 5.1 12 2.85Z" />
    </Icon>
  );
}

export function CloudIcon() {
  return (
    <Icon>
      <path d="M7.05 18.85q-4.95 0-4.95-4.65 0-3.65 3.7-4.5.95-4.6 5.95-4.6 5.8 0 6.25 6 3.9.45 3.9 3.9 0 3.85-4.2 3.85Z" />
    </Icon>
  );
}

export function DatabaseIcon() {
  return (
    <Icon>
      <ellipse cx="12" cy="6.4" rx="6.95" ry="2.85" />
      <path d="M5.05 6.4v11.2c0 1.65 3 2.85 6.95 2.85s6.95-1.2 6.95-2.85V6.4M5.05 12c0 1.6 3.1 2.8 6.95 2.8s6.95-1.2 6.95-2.8" />
    </Icon>
  );
}

export function ChipIcon() {
  return (
    <Icon>
      <rect x="5.15" y="5.15" width="13.7" height="13.7" rx="2.4" />
      <path d="M8.25 2.95v2.2M15.75 2.95v2.2M8.25 18.85v2.2M15.75 18.85v2.2M2.95 8.25h2.2M2.95 15.75h2.2M18.85 8.25h2.2M18.85 15.75h2.2" />
      <rect x="9.75" y="9.75" width="4.5" height="4.5" rx="0.4" />
    </Icon>
  );
}

// Show the agent again.
export function EyeIcon() {
  return (
    <Icon>
      <path d="M2.35 12Q5.75 5.55 12 5.55T21.65 12Q18.25 18.45 12 18.45T2.35 12Z" />
      <circle cx="12" cy="12" r="3.05" />
    </Icon>
  );
}

// Earlier activity, separate from a scheduled routine.
export function HistoryIcon() {
  return (
    <Icon>
      <path d="M3.55 4.75v5h5M4.05 9.5a8.45 8.45 0 1 1-.2 4.75M11.55 7.5v4.7l3.2 2.1" />
    </Icon>
  );
}

export function UndoIcon() {
  return (
    <Icon>
      <path d="M8.4 3.7 3.5 8.55l4.9 4.85M3.9 8.55h10.75q5.75 0 5.75 5.25 0 5.1-5.75 5.1H8.5" />
    </Icon>
  );
}
