// Drawing-thread component for the review workspace.
// Draws the frame the hooks composed, lights whatever the pointer is over (no round
// trip), and posts clicks and keys to the hooks module, which owns all state.

import type { ClientModule } from 'claude-code'

type Style = { c?: string; bg?: string; b?: true; i?: true; d?: true; u?: true }
// [x, y, w, h, kind, pane, id]; kind: 0 body, 1 node, 2 close, 3 tab, 4 button
type Region = [number, number, number, number, number, number, string]

export type WorkspaceProps = {
  rows: string[]
  inks: string[]
  palette: Style[]
  regions: Region[]
  hoverInk: number
  width: number
  height: number
  reportsSize?: boolean
}

type Local = { hover: number }

const INK_BASE = 48

const regionAt = (regions: Region[], x: number, y: number): number => {
  // later regions sit on top (nodes and buttons after pane bodies)
  for (let i = regions.length - 1; i >= 0; i--) {
    const r = regions[i]!
    if (x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]) return i
  }
  return -1
}

const Workspace: ClientModule<WorkspaceProps, Local> = (props, surface) => {
  const { Box, Text } = surface.elements
  if (surface.state === undefined) surface.setState({ hover: -1 })
  const hover = surface.state?.hover ?? -1

  surface.onPointer(ev => {
    const cur = surface.state ?? { hover: -1 }
    if (ev.type === 'leave') {
      if (cur.hover !== -1) surface.setState({ hover: -1 })
      return
    }
    const hit = regionAt(props.regions, ev.x, ev.y)
    if (ev.type === 'move' && !ev.button) {
      const lit = hit >= 0 && props.regions[hit]![4] !== 0 ? hit : -1
      if (lit !== cur.hover) surface.setState({ hover: lit })
      return
    }
    if (ev.type === 'up' && (ev.button ?? 'left') === 'left' && hit >= 0) {
      const r = props.regions[hit]!
      surface.post({ t: 'click', kind: r[4], pane: r[5], id: r[6], shift: Boolean(ev.shift) })
    }
  })
  surface.onKey(k => surface.post({ t: 'key', key: k.key, ctrl: Boolean(k.ctrl), shift: Boolean(k.shift) }))

  // the header slice spans the row: it tells the hooks the width we really got
  if (props.reportsSize && surface.columns > 0 && surface.columns !== props.width) {
    surface.post({ t: 'size', w: surface.columns })
  }

  // hover overlay: a node's border, or the whole of a small control
  const lit = hover >= 0 ? props.regions[hover] : undefined
  const litAt = (x: number, y: number) => {
    if (!lit) return false
    const [rx, ry, rw, rh, kind] = lit
    if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) return false
    if (kind !== 1) return true
    return y === ry || y === ry + rh - 1 || x === rx || x === rx + rw - 1
  }

  const styleOf = (s: Style | undefined) => {
    const o: Record<string, unknown> = {}
    if (!s) return o
    if (s.c) o.color = s.c
    if (s.bg) o.backgroundColor = s.bg
    if (s.b) o.bold = true
    if (s.i) o.italic = true
    if (s.d) o.dimColor = true
    if (s.u) o.underline = true
    return o
  }

  // a blank cell with no background looks the same in any colour: let it join the run
  // beside it, so a sparse diagram costs a few runs per row rather than dozens
  const hasBg = props.palette.map(s => Boolean(s?.bg))
  const lines = props.rows.map((row, y) => {
    const inks = props.inks[y] ?? ''
    const chars = [...row]
    const eff: number[] = new Array(chars.length)
    for (let x = 0; x < chars.length; x++) {
      const ink = litAt(x, y) ? props.hoverInk : inks.charCodeAt(x) - INK_BASE
      eff[x] = chars[x] === ' ' && !hasBg[ink] && x > 0 ? -1 : ink
    }
    for (let x = 0; x < chars.length; x++) if (eff[x] === -1) eff[x] = eff[x - 1]!
    const parts: unknown[] = []
    for (let at = 0; at < chars.length; ) {
      const ink = eff[at]!
      let end = at + 1
      while (end < chars.length && eff[end] === ink) end++
      const text = chars.slice(at, end).join('')
      parts.push(text.trim() === '' && !hasBg[ink] ? text : Text({ ...styleOf(props.palette[ink]), children: text }))
      at = end
    }
    return Text({ key: 'r' + y, wrap: 'truncate-end', children: parts })
  })
  return Box({ flexDirection: 'column', width: '100%', children: lines })
}

export default Workspace
