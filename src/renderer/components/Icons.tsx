import type { JSX } from 'react'

/** 16px stroke icons that follow the button's text colour; decorative, so the button carries the accessible name. */
function Icon({ children }: { children: JSX.Element[] | JSX.Element }): JSX.Element {
  return <svg className="button-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{children}</svg>
}

export function SessionArrowIcon({ direction }: { direction: 'back' | 'forward' }): JSX.Element {
  return <Icon><path d={direction === 'back' ? 'M13 8H3m4-4L3 8l4 4' : 'M3 8h10M9 4l4 4-4 4'} /></Icon>
}

export function WorkspaceChevronIcon({ expanded }: { expanded: boolean }): JSX.Element {
  return <Icon><path d={expanded ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} /></Icon>
}

/** Two speech bubbles, one answering the other: fork the conversation into a side chat. (Not a branching line, which is the Git panel's.) */
export function SideChatIcon(): JSX.Element {
  return <Icon>
    <path d="M2 2.5h7.5v4.5H5.2L3.5 8.5V7H2z" />
    <path d="M6.5 9h7.5v4.5h-1.2V15L11 13.5H6.5z" />
  </Icon>
}

/** Crosshair on a box corner: pick an element on the page. */
export function PickElementIcon(): JSX.Element {
  return <Icon>
    <path d="M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3" />
    <path d="M8 5.5v5M5.5 8h5" />
  </Icon>
}

/** Camera: attach a screenshot of the page to the prompt. */
export function ScreenshotIcon(): JSX.Element {
  return <Icon>
    <path d="M2.5 5h2.2l1-1.6h4.6l1 1.6h2.2v7.5h-11z" />
    <circle cx="8" cy="8.6" r="2.2" />
  </Icon>
}

/** Terminal prompt with a warning mark: attach console errors to the prompt. */
export function ConsoleErrorsIcon(): JSX.Element {
  return <Icon>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <path d="M4.5 6l2 2-2 2M8 10.2h3" />
  </Icon>
}

/** Globe: open the debug browser. */
export function BrowserIcon(): JSX.Element {
  return <Icon>
    <circle cx="8" cy="8" r="6.25" />
    <ellipse cx="8" cy="8" rx="2.75" ry="6.25" />
    <path d="M1.75 8h12.5" />
  </Icon>
}

/** Two commits joined to a branch: the Git panel. */
export function GitBranchIcon(): JSX.Element {
  return <Icon>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="5.5" r="1.5" />
    <path d="M4.5 5v6M11.5 7c0 3-4.5 2.2-7 4.2" />
  </Icon>
}

/** Waste bin: remove an item from a list. */
export function RemoveIcon(): JSX.Element {
  return <Icon>
    <path d="M2.5 4h11M6 4V2.5h4V4" />
    <path d="M3.75 4l.75 9.5h7l.75-9.5M6.5 6.5v4.5M9.5 6.5v4.5" />
  </Icon>
}

/** A monitor with a pointer on it: let Copilot use the mouse and keyboard in other apps. */
export function DesktopControlIcon(): JSX.Element {
  return <Icon>
    <path d="M1.5 2.5h13v8.5h-13z" />
    <path d="M5.5 14h5M8 11v3" />
    <path d="M6.5 4.5l3.8 2.1-1.7.5-.6 1.6z" />
  </Icon>
}

/** A fingertip tapping to nudge the session forward. */
export function KeepGoingIcon(): JSX.Element {
  return <Icon>
    <path d="M6.5 1v1.25M2.6 2.6l.95.95M10.4 2.6l-.95.95" />
    <path d="M5.25 10V5.75a1.25 1.25 0 0 1 2.5 0V8l4.35 1a1.7 1.7 0 0 1 1.3 1.9l-.5 3.6H6l-3.5-3.65a1.2 1.2 0 0 1 1.6-1.78z" />
  </Icon>
}
