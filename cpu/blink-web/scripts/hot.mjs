// Prints the hottest functions of a .cpuprofile file.
import { readFileSync } from 'node:fs';
const p = JSON.parse(readFileSync(process.argv[2]));
const self = new Map();
const byId = new Map(p.nodes.map((n) => [n.id, n]));
let total = 0;
p.samples.forEach((id, i) => {
  const n = byId.get(id), dt = p.timeDeltas[i];
  const k = n.callFrame.functionName || '(anonymous)';
  self.set(k, (self.get(k) || 0) + dt);
  total += dt;
});
for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, +process.argv[3] || 25))
  console.log((100 * v / total).toFixed(1).padStart(5) + '%', k);
