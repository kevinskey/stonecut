// Line icons for the tool rail. Deliberately hand-rolled: StoneCut ships no
// icon font and the rail is the one place that needs them, so a sprite or a
// dependency would cost more than it saves. All draw on a 24×24 grid with
// currentColor so a single CSS rule colours active/disabled states.
import type { ReactElement } from 'react'

export type IconName =
  | 'select' | 'add' | 'node' | 'pen' | 'draw'
  | 'text' | 'shapes' | 'image' | 'fill' | 'template' | 'vector'
  | 'undo' | 'redo' | 'trash'

const PATHS: Record<IconName, ReactElement> = {
  // arrow cursor
  select: <path d="M5 3l14 8.5-6.2 1.3L9.6 19z" />,
  // a stone with a plus beside it: add / erase a hole. The plain
  // circle-with-plus read as a generic "add" and nobody connected it to
  // placing holes.
  add: <><circle cx="9.5" cy="14" r="5.5" /><circle cx="9.5" cy="14" r="1.2" fill="currentColor" stroke="none" /><path d="M17.5 5v6M14.5 8h6" strokeWidth="2" /></>,
  // path with square anchors: node editing
  node: <><path d="M4.5 17.5c5-10 10-10 15 0" /><rect x="2.5" y="15.5" width="4" height="4" /><rect x="17.5" y="15.5" width="4" height="4" /></>,
  // pen nib
  pen: <><path d="M5 19l1.6-5L16 4.6a2.1 2.1 0 013 3L9.6 17z" /><path d="M6.6 14L9.6 17" /></>,
  // pencil, freehand
  draw: <><path d="M3 20.5c2-.5 3-3.5 5.5-3.5 1.6 0 1.6 1.6 3.2 1.6 2.4 0 3.3-4 6.8-4.6" /><path d="M14 4.8l5 5" /><path d="M9.5 14.5l-1 3.2 3.2-1L21 8.4a1.9 1.9 0 00-2.7-2.7z" /></>,
  text: <path d="M5 6h14M12 6v13M9 19h6" />,
  shapes: <><rect x="3.5" y="3.5" width="9" height="9" rx="1" /><circle cx="15.5" cy="15.5" r="5" /></>,
  image: <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="8.5" cy="10" r="1.6" /><path d="M4 17l5-4.5 4.5 4 3-2.5L20 17.5" /></>,
  // dots inside an outline: a stone fill
  fill: <><path d="M4 12a8 8 0 1116 0 8 8 0 01-16 0z" /><circle cx="9.5" cy="10" r="1.1" /><circle cx="14" cy="10.5" r="1.1" /><circle cx="11.8" cy="14" r="1.1" /></>,
  template: <><rect x="3.5" y="3.5" width="17" height="17" rx="2" /><path d="M3.5 9.5h17M9.5 9.5v11" /></>,
  vector: <><path d="M6 6h12v12H6z" /><rect x="3.5" y="3.5" width="5" height="5" /><rect x="15.5" y="15.5" width="5" height="5" /></>,
  undo: <><path d="M4 9h11a5 5 0 110 10h-6" /><path d="M8 4.5L3.5 9 8 13.5" /></>,
  redo: <><path d="M20 9H9a5 5 0 100 10h6" /><path d="M16 4.5L20.5 9 16 13.5" /></>,
  trash: <><path d="M4 7h16" /><path d="M9.5 7V4.5h5V7" /><path d="M6.5 7l1 12.5h9L17.5 7" /></>,
}

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="ico"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  )
}
