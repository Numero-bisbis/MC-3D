// Dump the film set's triangles inside a few east/north boxes, as flat
// arrays for build_walkers.py: float32 [x east, y north, z up] x 3 per
// triangle, and one byte per triangle with the kind (pipeline GROUND..ROAD).
//
//   node pipeline/dump_filmset_tris.mjs viewer/filmset/monte-carlo.glb OUT_PREFIX "e0,n0,e1,n1;..."
import fs from "node:fs";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { MeshoptDecoder } from "meshoptimizer";

const [src, out, boxArg] = process.argv.slice(2);
const boxes = boxArg.split(";").map((b) => b.split(",").map(Number));
await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder });
const doc = await io.read(src);
const P = [], K = [];
const inBox = (e, n) => boxes.some(([e0, n0, e1, n1]) => e >= e0 && e <= e1 && n >= n0 && n <= n1);
for (const node of doc.getRoot().listNodes()) {
  const mesh = node.getMesh();
  if (!mesh) continue;
  const m = node.getWorldMatrix();
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute("POSITION"), col = prim.getAttribute("COLOR_0");
    if (!pos || !prim.getIndices()) continue;
    const idx = prim.getIndices().getArray();
    const n = pos.getCount();
    const V = new Float64Array(n * 3), A = new Uint8Array(n);
    const el = [];
    for (let i = 0; i < n; i++) {
      pos.getElement(i, el);
      const [x, y, z] = el;
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      V[i * 3] = wx; V[i * 3 + 1] = -wz; V[i * 3 + 2] = wy;   // glTF y-up -> east, north, up
      if (col) { col.getElement(i, el); A[i] = Math.round((el.length > 3 ? el[3] : 1) * 255); }
      else A[i] = 255;
    }
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const ce = (V[a * 3] + V[b * 3] + V[c * 3]) / 3, cn = (V[a * 3 + 1] + V[b * 3 + 1] + V[c * 3 + 1]) / 3;
      if (!inBox(ce, cn)) continue;
      for (const v of [a, b, c]) P.push(V[v * 3], V[v * 3 + 1], V[v * 3 + 2]);
      K.push(A[a] >> 4);
    }
  }
}
fs.writeFileSync(`${out}.pos.f32`, Buffer.from(new Float32Array(P).buffer));
fs.writeFileSync(`${out}.kind.u8`, Buffer.from(new Uint8Array(K).buffer));
console.log("triangles", K.length);
