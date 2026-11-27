// Prints a layer file as plain text, the way the workspace draws it (no colours).
//   node tools/preview.ts examples/demo/layers/overview.mmd [maxWidth]
import { readFileSync } from 'node:fs'
import { parseLayer } from '../hooks/lib/mermaid.ts'
import { renderDiagram } from '../hooks/lib/diagram.ts'
import { toText } from '../hooks/lib/canvas.ts'

const [file, width] = process.argv.slice(2)
if (!file) { console.error('usage: node tools/preview.ts <layer.mmd> [maxWidth]'); process.exit(2) }
const layer = parseLayer(readFileSync(file, 'utf8'))
for (const d of [...layer.errors, ...layer.warnings]) console.error(`${file}:${d.line}: ${d.message}`)
const diagram = renderDiagram(layer, { maxCross: Number(width ?? 140) })
console.log(toText(diagram.canvas))
if (diagram.routes.some(r => !r.ok)) console.error('some edges could not be routed')
process.exit(layer.errors.length ? 1 : 0)
