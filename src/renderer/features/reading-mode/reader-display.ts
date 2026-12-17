export interface ReaderDisplay {
  immersive: boolean
  fullscreen: boolean
}

export const initialDisplay: ReaderDisplay = { immersive: false, fullscreen: false }

// Toolbar visibility belongs to the reader. Only the window reports fullscreen.
export function readerDisplay(state: ReaderDisplay, action:
  | { type: 'toggleToolbar' }
  | { type: 'windowFullscreen', fullscreen: boolean }
) {
  if (action.type === 'toggleToolbar') return { ...state, immersive: !state.immersive }
  return { ...state, fullscreen: action.fullscreen }
}
