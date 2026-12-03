import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { resample, prune, dedup, quantize, meshopt, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';
const [,, inp, out] = process.argv;
await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(inp);
for (const mesh of doc.getRoot().listMeshes()) for (const p of mesh.listPrimitives()) {
  for (const s of ['COLOR_0', 'COLOR_1', 'TEXCOORD_1', 'TEXCOORD_2']) if (p.getAttribute(s)) p.setAttribute(s, null);
}
for (const m of doc.getRoot().listMaterials()) {
  if (m.getAlphaMode() === 'BLEND') { m.setAlphaMode('MASK'); m.setAlphaCutoff(0.45); }
  m.setRoughnessFactor(0.85); m.setMetallicFactor(0);
}
await doc.transform(resample({ tolerance: 0.002 }), prune(), dedup(), quantize(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
await io.write(out, doc);
