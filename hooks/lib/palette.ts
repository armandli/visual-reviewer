// Ink indexes used on every canvas, and the theme colours they resolve to.
// Colours are theme keys so the user's Claude theme owns them.

export const INK = {
  TEXT: 0,
  DIM: 1, // unchanged borders and edges
  ADD: 2,
  MOD: 3,
  DEL: 4,
  SEL: 5, // selected node / focused pane frame
  DESC: 6, // change description inside a node
  HOVER: 7,
  BOLD: 8, // changed node labels
  LABEL: 9, // edge labels
  EXT: 10, // nodes outside this layer
  TITLE: 11,
  ADD_LINE: 12, // diff: added line
  DEL_LINE: 13, // diff: removed line
  HUNK: 14, // diff: @@ header
  FRAME: 15, // unfocused pane frame
  MUTED: 16, // footers, hints
  ADD_WORD: 17,
  DEL_WORD: 18,
  LINK: 19,
} as const

export type Style = { c?: string; bg?: string; b?: true; i?: true; d?: true; u?: true }

export const PALETTE: Style[] = [
  { c: 'text' },
  { c: 'inactive' },
  { c: 'success' },
  { c: 'warning' },
  { c: 'error' },
  { c: 'suggestion', b: true },
  { c: 'subtle', i: true },
  { c: 'claude', b: true },
  { c: 'text', b: true },
  { c: 'subtle' },
  { c: 'inactive', d: true },
  { c: 'claude', b: true },
  { c: 'text', bg: 'diffAdded' },
  { c: 'text', bg: 'diffRemoved' },
  { c: 'suggestion' },
  { c: 'inactive' },
  { c: 'subtle' },
  { c: 'text', bg: 'diffAddedWord' },
  { c: 'text', bg: 'diffRemovedWord' },
  { c: 'suggestion', u: true },
]
