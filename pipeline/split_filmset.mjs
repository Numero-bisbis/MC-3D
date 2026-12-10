// Split the film set (one big glb) into square tiles, so the viewer can
// stream it nearest-first and the GPU skips the tiles that are off screen
// (in the main view and in every shadow pass).
//
//   node pipeline/split_filmset.mjs viewer/filmset/monte-carlo.glb OUT_DIR
//
// Writes OUT_DIR/tiles/*.glb, the two textures once as OUT_DIR/monte-carlo-tex*.jpg
// (every tile points at them, so the browser fetches and uploads each once),
// and adds a "tiles" list to OUT_DIR/monte-carlo.json. Vertex data is copied
// as it is (same quantisation, same node transforms), so the tiles look
// exactly like the single file. The Pages workflow runs this at deploy time,
// so the committed glb stays the one source of truth.
import fs from "node:fs";
import path from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRMeshQuantization, KHRTextureTransform } from "@gltf-transform/extensions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";

const CELL = 250;          // metres
// Coarser copies of every tile for the viewer to draw when the tile is far
// away (filmset.js picks one by distance, like levels of detail in 3D
// Tiles): err = how far, in metres, the simplified surface may stray from
// the full one. "Prune" lets small separate pieces (balconies, lamps,
// railings, far boats) vanish once they are below that size.
const LODS = [
  { dir: "lod1", err: 0.6, prune: false },
  { dir: "lod2", err: 2.5, prune: true },
];
const ONE_PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const [src, outDir] = process.argv.slice(2);
if (!src || !outDir) {
  console.error("usage: node split_filmset.mjs IN.glb OUT_DIR");
  process.exit(1);
}
await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
await MeshoptSimplifier.ready;
MeshoptSimplifier.useExperimentalFeatures = true;   // for "Prune"
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
const doc = await io.read(src);
const root = doc.getRoot();

// Textures: written once next to the tiles.
const texFiles = new Map();
root.listTextures().forEach((t, i) => {
  const ext = t.getMimeType() === "image/png" ? "png" : "jpg";
  const name = `monte-carlo-tex${i}.${ext}`;
  fs.writeFileSync(path.join(outDir, name), t.getImage());
  texFiles.set(t, name);
});

// Every triangle goes to the cell under its centre. Huge triangles (the sea
// plane) go to an always-loaded "base" tile.
const cells = new Map();   // key -> [{node, prim, tris: []}]
const parts = [];
const cellIds = new Map();
for (const node of root.listNodes()) {
  const mesh = node.getMesh();
  if (!mesh) continue;
  const t = node.getTranslation(), s = node.getScale();
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute("POSITION");
    const idx = prim.getIndices().getArray();
    const n = pos.getCount();
    const P = new Float64Array(n * 3);
    const el = [];
    for (let i = 0; i < n; i++) {
      pos.getElement(i, el);
      for (let k = 0; k < 3; k++) P[i * 3 + k] = el[k] * s[k] + t[k];
    }
    // Vertices used by triangles of two cells sit on a cut: the coarse
    // copies keep them in place so neighbouring tiles still meet.
    const firstCell = new Int32Array(n).fill(-1);
    const onCut = new Uint8Array(n);
    // Normals in the set's frame (node scale only flips or stretches axes).
    const na = prim.getAttribute("NORMAL");
    let N = null;
    if (na) {
      N = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        na.getElement(i, el);
        for (let k = 0; k < 3; k++) N[i * 3 + k] = el[k] / s[k];
      }
    }
    const part = { node, prim, P: Float32Array.from(P), N, onCut, byCell: new Map() };
    parts.push(part);
    for (let f = 0; f < idx.length; f += 3) {
      const a = idx[f] * 3, b = idx[f + 1] * 3, c = idx[f + 2] * 3;
      const ext = Math.max(Math.abs(P[a] - P[b]), Math.abs(P[a] - P[c]), Math.abs(P[a + 2] - P[b + 2]), Math.abs(P[a + 2] - P[c + 2]));
      const cx = (P[a] + P[b] + P[c]) / 3, cz = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
      const key = ext > CELL * 2 ? "base" : `${Math.floor(cx / CELL)}_${Math.floor(cz / CELL)}`;
      let list = part.byCell.get(key);
      if (!list) { list = []; part.byCell.set(key, list); }
      if (!cellIds.has(key)) cellIds.set(key, cellIds.size);
      const cid = cellIds.get(key);
      for (const v of [idx[f], idx[f + 1], idx[f + 2]]) {
        if (firstCell[v] < 0) firstCell[v] = cid;
        else if (firstCell[v] !== cid) onCut[v] = 1;
      }
      list.push(idx[f], idx[f + 1], idx[f + 2]);
      if (!cells.has(key)) cells.set(key, { tris: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
      const cell = cells.get(key);
      cell.tris++;
      for (const v of [a, b, c]) for (let k = 0; k < 3; k++) {
        cell.min[k] = Math.min(cell.min[k], P[v + k]);
        cell.max[k] = Math.max(cell.max[k], P[v + k]);
      }
    }
  }
}

function copyAccessor(d, buf, a, remap, count) {
  const ElT = a.getArray().constructor;
  const size = a.getElementSize();
  const srcArr = a.getArray();
  const arr = new ElT(count * size);
  for (let i = 0; i < remap.length; i++) {
    const o = remap[i];
    if (o < 0) continue;
    for (let k = 0; k < size; k++) arr[o * size + k] = srcArr[i * size + k];
  }
  return d.createAccessor().setType(a.getType()).setArray(arr).setNormalized(a.getNormalized()).setBuffer(buf);
}

// A coarse copy's vertices: each corner copies its source vertex, with the
// face normal and the triangle's colour; identical corners are shared.
function writeCorners(d, buf, np, part, corners) {
  const { prim, node } = part;
  const s = node.getScale();
  const keyOf = new Map();
  const verts = [];
  const index = new Uint32Array(corners.length);
  corners.forEach(([src, col, nx, ny, nz], i) => {
    // Normal in the mesh's own (scaled) frame, as signed bytes.
    let lx = nx * s[0], ly = ny * s[1], lz = nz * s[2];
    const l = Math.hypot(lx, ly, lz) || 1;
    lx = Math.round((lx / l) * 127); ly = Math.round((ly / l) * 127); lz = Math.round((lz / l) * 127);
    const key = `${src},${col},${lx},${ly},${lz}`;
    let j = keyOf.get(key);
    if (j === undefined) { j = verts.length; keyOf.set(key, j); verts.push([src, col, lx, ly, lz]); }
    index[i] = j;
  });
  np.setIndices(d.createAccessor().setType("SCALAR")
    .setArray(verts.length < 65536 ? Uint16Array.from(index) : index).setBuffer(buf));
  for (const sem of prim.listSemantics()) {
    const a = prim.getAttribute(sem);
    const size = a.getElementSize(), src = a.getArray();
    const arr = new (src.constructor)(verts.length * size);
    verts.forEach(([sv, col, lx, ly, lz], j) => {
      const from = sem === "COLOR_0" ? col : sv;
      for (let k = 0; k < size; k++) arr[j * size + k] = src[from * size + k];
      if (sem === "NORMAL" && src instanceof Int8Array) { arr[j * size] = lx; arr[j * size + 1] = ly; arr[j * size + 2] = lz; }
    });
    np.setAttribute(sem, d.createAccessor().setType(a.getType()).setArray(arr).setNormalized(a.getNormalized()).setBuffer(buf));
  }
}

fs.mkdirSync(path.join(outDir, "tiles"), { recursive: true });
const tiles = [];
const imagePatch = [];
// A cell's triangles of one part, simplified to within `lod.err` metres.
// The set is flat-shaded: each corner of a box is three vertices (one per
// face normal), which the simplifier treats as locked, so boxes would never
// shrink. So corners are welded by position for the simplifier, and each
// corner of a kept triangle then takes the original vertex (normal, colour,
// texture coordinates) whose normal best matches that triangle.
// Vertices on the cell cuts stay put, so a coarse tile still meets its
// neighbours (and the cut ground does not open gaps onto the sea below).
function simplifyList(part, list, lod) {
  const byPos = new Map();          // position key -> welded id
  const wedges = [];                // welded id -> original vertex ids
  const pos = [];
  const lockA = [];
  const idx = new Uint32Array(list.length);
  const P = part.P;
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    const k = `${P[v * 3]},${P[v * 3 + 1]},${P[v * 3 + 2]}`;
    let j = byPos.get(k);
    if (j === undefined) {
      j = wedges.length; byPos.set(k, j); wedges.push([]);
      pos.push(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]); lockA.push(0);
    }
    if (!wedges[j].includes(v)) wedges[j].push(v);
    if (part.onCut[v]) lockA[j] = 1;
    idx[i] = j;
  }
  const flags = ["ErrorAbsolute"];
  if (lod.prune) flags.push("Prune");
  const n = wedges.length;
  const [res] = MeshoptSimplifier.simplifyWithAttributes(idx, Float32Array.from(pos), 3,
    new Float32Array(n), 1, [], Uint8Array.from(lockA), 0, lod.err, flags);
  // Every kept triangle is drawn flat with its own face normal (the set is
  // flat-shaded anyway); taking the corners' old normals made the slanted
  // faces the simplifier creates shade in shiny gradients. Its colour (which
  // also carries the surface kind for the shader) comes from one vertex, so
  // a triangle never blends two kinds.
  const N = part.N;
  const out = [];       // per corner: [source vertex, colour vertex, nx, ny, nz]
  for (let f = 0; f < res.length; f += 3) {
    const a = res[f] * 3, b = res[f + 1] * 3, c = res[f + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    const pick = [];
    let col = -1, colD = -Infinity;
    for (let k = 0; k < 3; k++) {
      const ws = wedges[res[f + k]];
      let best = ws[0], bd = -Infinity;
      if (N) for (const w of ws) {
        const l = Math.hypot(N[w * 3], N[w * 3 + 1], N[w * 3 + 2]) || 1;
        const dd = (N[w * 3] * nx + N[w * 3 + 1] * ny + N[w * 3 + 2] * nz) / l;
        if (dd > bd) { bd = dd; best = w; }
      }
      pick.push(best);
      if (bd > colD) { colD = bd; col = best; }
    }
    for (let k = 0; k < 3; k++) out.push([pick[k], col, nx, ny, nz]);
  }
  return out;
}

async function writeTile(key, lod) {
  const d = new Document();
  d.createExtension(KHRMeshQuantization).setRequired(true);
  d.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });
  const buf = d.createBuffer();
  const scene = d.createScene();
  const mats = new Map();
  const texUsed = [];
  let ttExt = null;
  let tris = 0;
  for (const part of parts) {
    const list = part.byCell.get(key);
    if (!list) continue;
    const { node, prim } = part;
    const np = d.createPrimitive().setMode(prim.getMode());
    if (lod) {
      const corners = simplifyList(part, list, lod);
      if (!corners.length) continue;
      tris += corners.length / 3;
      writeCorners(d, buf, np, part, corners);
    } else {
      tris += list.length / 3;
      const n = prim.getAttribute("POSITION").getCount();
      const remap = new Int32Array(n).fill(-1);
      let count = 0;
      const out = new Uint32Array(list.length);
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (remap[v] < 0) remap[v] = count++;
        out[i] = remap[v];
      }
      np.setIndices(d.createAccessor().setType("SCALAR")
        .setArray(count < 65536 ? Uint16Array.from(out) : out).setBuffer(buf));
      for (const sem of prim.listSemantics()) np.setAttribute(sem, copyAccessor(d, buf, prim.getAttribute(sem), remap, count));
    }
    const m = prim.getMaterial();
    if (m) {
      if (!mats.has(m)) {
        const nm = d.createMaterial(m.getName())
          .setBaseColorFactor(m.getBaseColorFactor())
          .setRoughnessFactor(m.getRoughnessFactor())
          .setMetallicFactor(m.getMetallicFactor())
          .setDoubleSided(m.getDoubleSided());
        const tex = m.getBaseColorTexture();
        if (tex) {
          // A 1-pixel stand-in, swapped for a link to the shared file below.
          const nt = d.createTexture().setMimeType("image/png").setImage(ONE_PX);
          nm.setBaseColorTexture(nt);
          texUsed.push(texFiles.get(tex));
          const info = m.getBaseColorTextureInfo(), ninfo = nm.getBaseColorTextureInfo();
          ninfo.setTexCoord(info.getTexCoord()).setMagFilter(info.getMagFilter()).setMinFilter(info.getMinFilter())
            .setWrapS(info.getWrapS()).setWrapT(info.getWrapT());
          // The ground map comes in cells, each placed by a texture transform.
          const tf = info.getExtension("KHR_texture_transform");
          if (tf) {
            if (!ttExt) ttExt = d.createExtension(KHRTextureTransform);
            const nt_ = ttExt.createTransform().setOffset(tf.getOffset()).setScale(tf.getScale()).setRotation(tf.getRotation());
            if (tf.getTexCoord() != null) nt_.setTexCoord(tf.getTexCoord());
            ninfo.setExtension("KHR_texture_transform", nt_);
          }
        }
        mats.set(m, nm);
      }
      np.setMaterial(mats.get(m));
    }
    const nn = d.createNode().setTranslation(node.getTranslation()).setScale(node.getScale())
      .setRotation(node.getRotation()).setMesh(d.createMesh().addPrimitive(np));
    scene.addChild(nn);
  }
  const file = `tiles/${key}${lod ? "." + lod.dir : ""}.glb`;
  await io.write(path.join(outDir, file), d);
  imagePatch.push([path.join(outDir, file), texUsed]);
  return { file, tris };
}

for (const [key, cell] of cells) {
  const c = cell.min.map((v, k) => (v + cell.max[k]) / 2);
  const r = Math.hypot(...cell.max.map((v, k) => v - cell.min[k])) / 2;
  const { file } = await writeTile(key, null);
  const t = { file, c: c.map((v) => Math.round(v)), r: Math.round(r), tris: cell.tris, bytes: 0 };
  // The always-loaded base (the sea plane) has nothing to simplify.
  if (key !== "base") t.lods = [];
  if (t.lods) for (const lod of LODS) t.lods.push({ ...(await writeTile(key, lod)), err: lod.err, bytes: 0 });
  tiles.push(t);
}

// Point each tile's images at the shared texture files (relative to the tile).
for (const [file, texUsed] of imagePatch) {
  const glb = fs.readFileSync(file);
  const jsonLen = glb.readUInt32LE(12);
  const json = JSON.parse(glb.subarray(20, 20 + jsonLen).toString("utf8"));
  (json.images || []).forEach((img, i) => {
    delete img.bufferView;
    delete img.mimeType;
    img.uri = `../${texUsed[i]}`;
  });
  let js = Buffer.from(JSON.stringify(json), "utf8");
  const pad = (4 - (js.length % 4)) % 4;
  js = Buffer.concat([js, Buffer.alloc(pad, 0x20)]);
  const rest = glb.subarray(20 + jsonLen);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + js.length + rest.length, 8);
  header.writeUInt32LE(js.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  fs.writeFileSync(file, Buffer.concat([header, js, rest]));
}
for (const t of tiles) {
  t.bytes = fs.statSync(path.join(outDir, t.file)).size;
  for (const l of t.lods || []) l.bytes = fs.statSync(path.join(outDir, l.file)).size;
}

const metaPath = path.join(outDir, "monte-carlo.json");
const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
meta.tiles = tiles;
meta.tileSize = CELL;
fs.writeFileSync(metaPath, JSON.stringify(meta, null, 1));
const total = tiles.reduce((a, t) => a + t.bytes, 0);
console.log(`${tiles.length} tiles, ${(total / 1e6).toFixed(1)} MB, largest ${Math.max(...tiles.map((t) => t.bytes / 1e6)).toFixed(1)} MB`);
LODS.forEach((lod, i) => {
  const ts = tiles.filter((t) => t.lods);
  const b = ts.reduce((a, t) => a + t.lods[i].bytes, 0), n = ts.reduce((a, t) => a + t.lods[i].tris, 0);
  console.log(`${lod.dir} (${lod.err} m): ${(b / 1e6).toFixed(1)} MB, ${(n / 1e6).toFixed(2)} M triangles`);
});
