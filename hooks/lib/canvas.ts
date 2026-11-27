// A character grid with a palette index per cell, plus run-merging export.

export type Canvas = { w: number; h: number; ch: string[]; ink: number[] }

export const blank = (w: number, h: number, ink = 0): Canvas => ({
  w, h, ch: new Array<string>(w * h).fill(' '), ink: new Array<number>(w * h).fill(ink),
})

export const inBounds = (c: Canvas, x: number, y: number) => x >= 0 && y >= 0 && x < c.w && y < c.h

export function put(c: Canvas, x: number, y: number, text: string, ink?: number) {
  let i = 0
  for (const ch of text) {
    const cx = x + i++
    if (!inBounds(c, cx, y)) continue
    c.ch[y * c.w + cx] = ch
    if (ink !== undefined) c.ink[y * c.w + cx] = ink
  }
}

export const get = (c: Canvas, x: number, y: number) => (inBounds(c, x, y) ? c.ch[y * c.w + x]! : ' ')

export function setInk(c: Canvas, x: number, y: number, ink: number) {
  if (inBounds(c, x, y)) c.ink[y * c.w + x] = ink
}

// Copies `src` (clipped to sx,sy,w,h) onto `dst` at dx,dy.
export function blit(dst: Canvas, src: Canvas, dx: number, dy: number, sx = 0, sy = 0, w = src.w, h = src.h) {
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const X = sx + x, Y = sy + y
    if (!inBounds(src, X, Y) || !inBounds(dst, dx + x, dy + y)) continue
    dst.ch[(dy + y) * dst.w + dx + x] = src.ch[Y * src.w + X]!
    dst.ink[(dy + y) * dst.w + dx + x] = src.ink[Y * src.w + X]!
  }
}

export const INK_BASE = 48 // ink index i is encoded as String.fromCharCode(48 + i)

// Rows of text and rows of encoded inks: the compact form handed to the Client.
export function toRows(c: Canvas): { rows: string[]; inks: string[] } {
  const rows: string[] = [], inks: string[] = []
  for (let y = 0; y < c.h; y++) {
    rows.push(c.ch.slice(y * c.w, (y + 1) * c.w).join(''))
    inks.push(c.ink.slice(y * c.w, (y + 1) * c.w).map(i => String.fromCharCode(INK_BASE + i)).join(''))
  }
  return { rows, inks }
}

// Plain text dump for tests and debugging.
export const toText = (c: Canvas) => toRows(c).rows.map(r => r.replace(/\s+$/, '')).join('\n')
