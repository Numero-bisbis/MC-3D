#!/usr/bin/env bash
# Build the film set's people (viewer/filmset/people/*.glb) from the
# Microsoft Rocketbox avatar library (MIT licence,
# https://github.com/microsoft/Microsoft-Rocketbox).
#
# Needs: pip install bpy (Blender as a Python module, 5.x), npm ci --prefix pipeline.
#   bash pipeline/people/build_people.sh [WORK_DIR]
#
# Per avatar: the hipoly mesh decimated to ~55 % (4-5k triangles), base
# colour textures only (body 512 px, head and hair 256 px; hair keeps its
# alpha as a cut-out), and four in-place clips from the library's
# animations (stroll, brisk walk, idle, look around). The stride is taken
# out of the walks; viewer/people.js moves each person at the clip's own
# speed (cast.json) so feet do not slide.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
WORK="${1:-/tmp/rocketbox}"
RAW=https://raw.githubusercontent.com/microsoft/Microsoft-Rocketbox/master
OUT="$REPO/viewer/filmset/people"
AVATARS="Adults/Female_Adult_02 Adults/Female_Adult_03 Adults/Female_Adult_05 Adults/Female_Adult_08
Adults/Female_Adult_09 Adults/Female_Adult_14 Adults/Female_Adult_17 Adults/Female_Party_01 Adults/Female_Party_02
Adults/Male_Adult_03 Adults/Male_Adult_04 Adults/Male_Adult_08 Adults/Male_Adult_13 Adults/Male_Adult_14 Adults/Male_Adult_16
Professions/Business_Female_01 Professions/Business_Female_02 Professions/Business_Female_03
Professions/Business_Male_01 Professions/Business_Male_02 Professions/Business_Male_04 Professions/Business_Male_06
Professions/Business_Male_07 Professions/Pilot_Female_01 Professions/Pilot_Male_01 Professions/Pilot_Male_03
Professions/Sports_Male_04"
CLIPS="all_animations_max_motextr_xy/f_walk_stroll_01 all_animations_max_motextr_xy/m_walk_stroll_01
all_animations_max_motextr_xy/f_walk_neutral_02 all_animations_max_motextr_xy/m_walk_neutral_02
all_animations_max_motextr_static/f_idle_neutral_01 all_animations_max_motextr_static/m_idle_neutral_01
all_animations_max_motextr_static/f_idle_look_around_01 all_animations_max_motextr_static/m_idle_look_around_01"
mkdir -p "$WORK" "$OUT"
cd "$WORK"
get() { [ -s "$1" ] || { mkdir -p "$(dirname "$1")"; curl -sfL -o "$1" "$RAW/$1"; }; }
for c in $CLIPS; do get "Assets/Animations/$c.max.fbx"; done
for a in $AVATARS; do
  n="$(basename "$a")"
  get "Assets/Avatars/$a/Export/$n.fbx"
  # texture names carry the library's own ids (f003_, m025_...): list them
  for t in $(curl -sf "https://api.github.com/repos/microsoft/Microsoft-Rocketbox/contents/Assets/Avatars/$a/Textures" \
      | python3 -c "import json,sys; print(' '.join(f['name'] for f in json.load(sys.stdin) if f['name'].endswith('_color.tga')))"); do
    get "Assets/Avatars/$a/Textures/$t"
  done
  g=m; case "$n" in *Female*) g=f;; esac
  python3 "$HERE/build_avatar.py" "Assets/Avatars/$a" "$g" "$WORK/$n.raw.glb" 512 | grep DONE
  node "$HERE/optimise.mjs" "$WORK/$n.raw.glb" "$OUT/$n.glb"
done
python3 - "$WORK" "$OUT" <<'PY'
import glob, json, os, sys
work, out = sys.argv[1:]
cast = {}
for j in sorted(glob.glob(f"{work}/*.raw.json")):
    d = json.load(open(j))
    cast[os.path.basename(j)[:-9]] = {"walk": round(d["walk"]["speed"], 3), "walk2": round(d["walk2"]["speed"], 3)}
json.dump(cast, open(f"{out}/cast.json", "w"), indent=0)
PY
