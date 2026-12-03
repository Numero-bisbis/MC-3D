# Usage: python3 build_avatar.py <avatar_dir> <gender m|f> <out.glb> <tex_size>
import bpy, sys, os, glob, json, math
avdir, gender, out, tex = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
ANIM = 'Assets/Animations/'
clips = {
  'walk': ANIM + f'all_animations_max_motextr_xy/{gender}_walk_stroll_01.max.fbx',
  'walk2': ANIM + f'all_animations_max_motextr_xy/{gender}_walk_neutral_02.max.fbx',
  'idle': ANIM + f'all_animations_max_motextr_static/{gender}_idle_neutral_01.max.fbx',
  'look': ANIM + f'all_animations_max_motextr_static/{gender}_idle_look_around_01.max.fbx',

}

bpy.ops.wm.read_factory_settings(use_empty=True)
name = os.path.basename(avdir.rstrip('/'))
bpy.ops.import_scene.fbx(filepath=f'{avdir}/Export/{name}.fbx')
arm = [o for o in bpy.data.objects if o.type == 'ARMATURE'][0]
mesh = [o for o in bpy.data.objects if o.type == 'MESH'][0]
for o in list(bpy.data.objects):
    if o not in (arm, mesh): bpy.data.objects.remove(o)
for a in list(bpy.data.actions): bpy.data.actions.remove(a)
arm.animation_data_clear()
def fcurves(act):
    return [fc for l in act.layers for s in l.strips for cb in s.channelbags for fc in cb.fcurves]
info = {}
# The library's rigs are in centimetres under a 0.01 root scale; Cesium's
# skinning does not survive that root scale, so bake it into the rig.
for o in bpy.data.objects: o.select_set(True)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
arm.animation_data_create()
for key, path in clips.items():
    before = set(bpy.data.objects)
    bpy.ops.import_scene.fbx(filepath=path)
    new = [o for o in bpy.data.objects if o not in before]
    src = [o for o in new if o.type == 'ARMATURE'][0]
    act = src.animation_data.action
    fcs = fcurves(act)
    loc = {fc.array_index: fc for fc in fcs if fc.data_path == 'location'}
    f0, f1 = act.frame_range
    dist = math.hypot(loc[0].evaluate(f1) - loc[0].evaluate(f0), loc[1].evaluate(f1) - loc[1].evaluate(f0))
    # walks: keep the stride out of the root, the viewer moves the person
    for i in (0, 1):
        for k in loc[i].keyframe_points: k.co[1] = 0; k.handle_left[1] = 0; k.handle_right[1] = 0
    info[key] = {'frames': f1 - f0, 'seconds': (f1 - f0) / 30.0, 'speed': dist / ((f1 - f0) / 30.0)}
    # The clip's rig has its own rest pose, so its bone-local rotations do not
    # fit the avatar's rig: copy each bone's world orientation instead (same
    # biped, same bone axes) and bake that into the avatar's own action.
    names = set(b.name for b in src.pose.bones)
    cons = []
    for pb in arm.pose.bones:
        if pb.name not in names: continue
        c = pb.constraints.new('COPY_ROTATION'); c.target = src; c.subtarget = pb.name
        cons.append((pb, c))
        if pb.name == 'Bip01 Pelvis':
            c = pb.constraints.new('COPY_LOCATION'); c.target = src; c.subtarget = pb.name
            cons.append((pb, c))
    bpy.ops.object.mode_set(mode='OBJECT')
    for o in bpy.data.objects: o.select_set(False)
    arm.select_set(True); bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode='POSE')
    bpy.ops.pose.select_all(action='SELECT')
    arm.animation_data.action = None
    bpy.ops.nla.bake(frame_start=int(f0), frame_end=int(f1), step=1, only_selected=False, visual_keying=True,
                     clear_constraints=True, use_current_action=False, bake_types={'POSE'})
    bpy.ops.object.mode_set(mode='OBJECT')
    baked = arm.animation_data.action
    baked.name = key
    baked.use_fake_user = True
    for o in new: bpy.data.objects.remove(o)
    tr = arm.animation_data.nla_tracks.new(); tr.name = key
    tr.strips.new(key, int(f0), baked)
    arm.animation_data.action = None
    # back to rest for the next clip
    for pb in arm.pose.bones:
        pb.location = (0, 0, 0); pb.rotation_quaternion = (1, 0, 0, 0); pb.rotation_euler = (0, 0, 0); pb.scale = (1, 1, 1)
# slots: action slot must match the armature
for tr in arm.animation_data.nla_tracks:
    for st in tr.strips:
        if hasattr(st, 'action_slot') and st.action.slots: st.action_slot = st.action.slots[0]
# textures: downscale, flat base colour only
texdir = f'{avdir}/Textures'
tmp = f'/tmp/rb/tex/{name}'; os.makedirs(tmp, exist_ok=True)
for m in mesh.data.materials:
    nt = m.node_tree
    imgs = [n for n in nt.nodes if n.type == 'TEX_IMAGE']
    col = [n for n in imgs if 'color' in os.path.basename(n.image.filepath if n.image else '')]
    fn = os.path.basename(col[0].image.filepath) if col else None
    for n in list(nt.nodes): nt.nodes.remove(n)
    outn = nt.nodes.new('ShaderNodeOutputMaterial'); bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    nt.links.new(bsdf.outputs[0], outn.inputs[0])
    bsdf.inputs['Roughness'].default_value = 0.8
    bsdf.inputs['Metallic'].default_value = 0.0
    if fn:
        img = bpy.data.images.load(f'{texdir}/{fn}')
        opac = 'opacity' in fn
        size = tex // 2 if opac or 'head' in fn else tex
        img.scale(size, size)
        ext = 'png' if opac else 'jpg'
        img.filepath_raw = f'{tmp}/{fn[:-4]}.{ext}'
        img.file_format = 'PNG' if opac else 'JPEG'
        img.save(quality=85) if not opac else img.save()
        t = nt.nodes.new('ShaderNodeTexImage'); t.image = img
        nt.links.new(t.outputs['Color'], bsdf.inputs['Base Color'])
        if opac:
            nt.links.new(t.outputs['Alpha'], bsdf.inputs['Alpha'])
            m.blend_method = 'CLIP' if hasattr(m, 'blend_method') else None
            try: m.surface_render_method = 'DITHERED'
            except Exception: pass
# lighter mesh
dec = mesh.modifiers.new('dec', 'DECIMATE'); dec.ratio = float(os.environ.get('DEC', '0.55'))
bpy.context.view_layer.objects.active = mesh
bpy.ops.object.modifier_apply(modifier='dec')
tris = sum(len(p.vertices) - 2 for p in mesh.data.polygons)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_animation_mode='NLA_TRACKS',
    export_image_format='AUTO', export_jpeg_quality=85, export_skins=True, export_morph=False,
    export_anim_slide_to_zero=True, export_force_sampling=True, export_frame_step=2,
    export_optimize_animation_size=True, export_def_bones=True, export_yup=True)
info['_tris'] = tris
json.dump(info, open(out[:-4] + '.json', 'w'), indent=1)
print('DONE', name, tris, os.path.getsize(out), info)
