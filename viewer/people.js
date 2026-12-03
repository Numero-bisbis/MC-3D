// People on the film set: well-dressed passers-by on Casino square and
// along the quays of Port Hercule, walking, strolling, stopping to look
// around or chat.
//
// The people are rigged, animated humans from the Microsoft Rocketbox avatar
// library (MIT licence), cut down for the web (pipeline/people/). They walk
// on viewer/filmset/walkways.json (pipeline/build_walkers.py): OpenStreetMap
// footways and pedestrian squares laid on the set itself, with every stretch
// that runs into a wall, a hull or the water taken out.
//
// Cost: each person is one small skinned model (~4-5k triangles). They load
// only while the film set is on and the camera is close to the port or the
// square, are hidden beyond a few hundred metres, and phones get fewer.
// The film set already redraws 24 times a second (filmset.js), so walking
// needs no extra frames.
(function () {
  const M = window.MC3D;
  if (!M || !window.Cesium) return;
  const { viewer } = M;
  const scene = viewer.scene;
  const MOBILE = window.matchMedia("(pointer: coarse)").matches || window.innerWidth < 700;
  const BASE = "filmset/people/";
  const params = new URLSearchParams(location.search);
  if (params.get("people") === "0") return;

  // Who walks where. Weights: Casino square is suits, cocktail dresses and
  // smart summer clothes; the port adds yacht officers in white and crew.
  const CAST = {
    casino: {
      Business_Male_01: 3, Business_Male_02: 3, Business_Male_04: 2, Business_Male_06: 2, Business_Male_07: 2,
      Business_Female_01: 3, Business_Female_02: 2, Business_Female_03: 3,
      Female_Party_01: 2, Female_Party_02: 3, Female_Adult_03: 2, Female_Adult_05: 1, Female_Adult_14: 1,
      Male_Adult_08: 2, Male_Adult_13: 2, Male_Adult_14: 1,
    },
    port: {
      Pilot_Male_01: 3, Pilot_Male_03: 3, Pilot_Female_01: 2, Sports_Male_04: 3,
      Female_Adult_02: 2, Female_Adult_08: 2, Female_Adult_09: 2, Female_Adult_17: 2, Female_Party_01: 1,
      Male_Adult_03: 2, Male_Adult_04: 2, Male_Adult_08: 2, Male_Adult_13: 2, Male_Adult_14: 2, Male_Adult_16: 2,
      Business_Male_06: 1, Business_Male_07: 1, Business_Female_03: 1,
    },
  };
  const COUNT = MOBILE ? { casino: 18, port: 26 } : { casino: 42, port: 64 };
  const SHOW_R = MOBILE ? 220 : 380;      // metres from the camera
  const ZONE_R = 700;                     // load a zone's people within this
  const ANIM = { walk: 1.4, walk2: 1.2, idle: 15.5, look: 4.4 };   // clip lengths (s), refined on load

  let graph = null, cast = null, loading = null;
  const zones = {};                       // name -> { people: [], loaded }
  let F = null, Finv = null;              // set frame (east/north/up at the origin) and its inverse

  async function loadGraph() {
    if (loading) return loading;
    loading = (async () => {
      const [w, c] = await Promise.all([
        Cesium.Resource.fetchJson({ url: "filmset/walkways.json" }),
        Cesium.Resource.fetchJson({ url: BASE + "cast.json" }),
      ]);
      cast = c;
      const o = Cesium.Cartesian3.fromDegrees(w.origin[0], w.origin[1], 0);
      F = Cesium.Transforms.eastNorthUpToFixedFrame(o);
      Finv = Cesium.Matrix4.inverseTransformation(F, new Cesium.Matrix4());
      const adj = w.nodes.map(() => []);
      for (const [a, b] of w.edges) { adj[a].push(b); adj[b].push(a); }
      const names = Object.keys(w.zones);
      graph = { nodes: w.nodes, adj, zone: w.zone.map((z) => names[z]), zones: w.zones };
    })();
    return loading;
  }

  // Small seeded random, so the same people stand in the same places each visit.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const pick = (weights) => {
    const keys = Object.keys(weights);
    let t = rnd() * keys.reduce((s, k) => s + weights[k], 0);
    for (const k of keys) { t -= weights[k]; if (t <= 0) return k; }
    return keys[keys.length - 1];
  };

  // --- moving along the graph -------------------------------------------
  function nextNode(p) {
    const opts = graph.adj[p.to].filter((n) => n !== p.from);
    if (!opts.length) return p.from;
    // Prefer going on roughly straight: people don't zig-zag.
    const [ax, ay] = graph.nodes[p.from], [bx, by] = graph.nodes[p.to];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    let best = null, bestS = -Infinity;
    for (const n of opts) {
      const [cx, cy] = graph.nodes[n];
      const ex = cx - bx, ey = cy - by, l2 = Math.hypot(ex, ey) || 1;
      const s = (dx * ex + dy * ey) / (L * l2) + rnd() * 1.4;
      if (s > bestS) { bestS = s; best = n; }
    }
    return best;
  }

  const scratch = { m: new Cesium.Matrix4(), t: new Cesium.Matrix4(), r: new Cesium.Matrix3(), v: new Cesium.Cartesian3() };
  function place(p) {
    // yaw 0 = north; the avatars face east in their own frame
    Cesium.Matrix3.fromRotationZ(Math.PI / 2 - p.yaw, scratch.r);
    scratch.v.x = p.x; scratch.v.y = p.y; scratch.v.z = p.z;
    Cesium.Matrix4.fromRotationTranslation(scratch.r, scratch.v, scratch.t);
    Cesium.Matrix4.multiply(F, scratch.t, scratch.m);
    Cesium.Matrix4.multiply(scratch.m, p.base, p.model.modelMatrix);
  }

  function setClip(p, name) {
    if (p.clip === name || !p.ready) return;
    p.clip = name;
    p.t = rnd() * 5;
    const anims = p.model.activeAnimations;
    anims.removeAll();
    const len = p.len[name] || ANIM[name];
    anims.add({
      name, loop: Cesium.ModelAnimationLoop.REPEAT,
      animationTime: () => p.t / len,
    });
  }

  function spawn(zone) {
    const z = zones[zone] = { people: [] };
    const nodes = [];
    graph.zone.forEach((zn, i) => { if (zn === zone && graph.adj[i].length) nodes.push(i); });
    if (!nodes.length) return;
    const n = COUNT[zone];
    for (let i = 0; i < n; i++) {
      const who = pick(CAST[zone]);
      const from = nodes[Math.floor(rnd() * nodes.length)];
      const to = graph.adj[from][Math.floor(rnd() * graph.adj[from].length)];
      const female = /Female/.test(who);
      // About one in five stands: looking at the yachts, the Casino, or a phone.
      const standing = rnd() < 0.2;
      const p = {
        who, from, to, s: rnd(), side: (rnd() - 0.5) * 1.0,
        fast: rnd() < 0.35, standing, pause: 0, t: 0, clip: null, ready: false,
        speed: 0, x: 0, y: 0, z: 0, yaw: rnd() * Math.PI * 2, len: {},
      };
      p.speed = (cast[who] && cast[who][p.fast ? "walk2" : "walk"]) || (female ? 0.93 : 0.7);
      p.speed *= 0.95 + rnd() * 0.1;
      // A small fixed scale for variety in height.
      const k = 0.96 + rnd() * 0.08;
      p.base = Cesium.Matrix4.fromUniformScale(k);
      const [ax, ay, az] = graph.nodes[from], [bx, by, bz] = graph.nodes[to];
      p.x = ax + (bx - ax) * p.s; p.y = ay + (by - ay) * p.s; p.z = az + (bz - az) * p.s;
      if (standing) p.yaw = rnd() * Math.PI * 2;
      z.people.push(p);
      Cesium.Model.fromGltfAsync({
        url: BASE + who + ".glb",
        modelMatrix: new Cesium.Matrix4(),
        shadows: MOBILE ? Cesium.ShadowMode.DISABLED : Cesium.ShadowMode.CAST_ONLY,
        upAxis: Cesium.Axis.Y, forwardAxis: Cesium.Axis.Z,
        // Cesium only loads a model while it is shown: shown (in place) until ready.
        show: true,
      }).then((model) => {
        p.model = model;
        place(p);
        scene.primitives.add(model);
        model.readyEvent.addEventListener(() => {
          model.activeAnimations.animateWhilePaused = true;
          const g = model.sceneGraph;
          if (g && g.components && g.components.animations) {
            for (const a of g.components.animations) {
              const len = a.samplers ? Math.max(...a.samplers.map((sp) => sp.input[sp.input.length - 1] || 0)) : 0;
              if (len > 0) p.len[a.name] = len;
            }
          }
          p.ready = true;
          setClip(p, p.standing ? (rnd() < 0.5 ? "look" : "idle") : (p.fast ? "walk2" : "walk"));
        });
      }).catch((e) => console.warn("person failed", who, e));
    }
  }

  function step(p, dt) {
    if (p.standing) return;
    if (p.pause > 0) {
      p.pause -= dt;
      if (p.pause <= 0) setClip(p, p.fast ? "walk2" : "walk");
      return;
    }
    let [ax, ay, az] = graph.nodes[p.from], [bx, by, bz] = graph.nodes[p.to];
    let L = Math.hypot(bx - ax, by - ay) || 0.01;
    p.s += (p.speed * dt) / L;
    while (p.s >= 1) {
      p.s = (p.s - 1) * L;
      const nx = nextNode(p);
      p.from = p.to; p.to = nx;
      [ax, ay, az] = graph.nodes[p.from]; [bx, by, bz] = graph.nodes[p.to];
      L = Math.hypot(bx - ax, by - ay) || 0.01;
      p.s /= L;
      // Now and then someone stops for a few seconds.
      if (rnd() < 0.015) {
        p.pause = 3 + rnd() * 8;
        setClip(p, rnd() < 0.6 ? "look" : "idle");
        break;
      }
    }
    const dx = (bx - ax) / L, dy = (by - ay) / L;
    const tx = ax + (bx - ax) * p.s - dy * p.side;
    const ty = ay + (by - ay) * p.s + dx * p.side;
    const tz = az + (bz - az) * p.s;
    // Ease into the new position and heading: no snapping at corners.
    const k = Math.min(1, dt * 3);
    p.x += (tx - p.x) * k; p.y += (ty - p.y) * k; p.z += (tz - p.z) * Math.min(1, dt * 6);
    const want = Math.atan2(dx, dy);
    let d = want - p.yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    p.yaw += d * Math.min(1, dt * 4);
  }

  // --- each frame ---------------------------------------------------------
  let last = performance.now();
  const camLocal = new Cesium.Cartesian3();
  scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const on = M.filmset && M.filmset.isOn() && !document.body.classList.contains("touring");
    if (!on) {
      for (const z of Object.values(zones)) for (const p of z.people) if (p.model) p.model.show = false;
      return;
    }
    if (!graph) { loadGraph(); return; }
    Cesium.Matrix4.multiplyByPoint(Finv, viewer.camera.positionWC, camLocal);
    for (const [name, [e0, n0, e1, n1]] of Object.entries(graph.zones)) {
      const cx = Math.max(e0, Math.min(e1, camLocal.x)), cy = Math.max(n0, Math.min(n1, camLocal.y));
      const d = Math.hypot(camLocal.x - cx, camLocal.y - cy, Math.max(0, camLocal.z - 60));
      if (!zones[name] && d < ZONE_R) spawn(name);
    }
    for (const z of Object.values(zones)) {
      for (const p of z.people) {
        if (!p.model) continue;
        const dist = Math.hypot(camLocal.x - p.x, camLocal.y - p.y, camLocal.z - p.z);
        const vis = dist < SHOW_R;
        if (!p.ready) { p.model.show = true; continue; }
        if (vis) {
          step(p, dt);
          p.t += dt;
          place(p);
        }
        p.model.show = vis;
      }
    }
  });

  M.people = {
    zones,
    count: () => Object.values(zones).reduce((s, z) => s + z.people.filter((p) => p.model && p.model.show).length, 0),
  };
})();
