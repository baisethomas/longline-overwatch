/**
 * ============================================================================
 * STATIC RENDER MERGE
 * ============================================================================
 *
 * The world builders bucket their geometry by (material, surface, thickness),
 * because COLLISION needs that granularity: penetration is solved per material
 * sheet, and a 3 mm steel panel is not a 40 mm one. The renderer does not care
 * about any of that — a draw call costs one material and one buffer. So the
 * compound ends up drawing `steelRusted` eight times, `steelGalvanised` six
 * times and `steelPainted` six times, for no visual difference whatsoever.
 *
 * Collision copies every registered collider's triangles into its own spatial
 * hash during `rebuild()` and holds no reference to the meshes afterwards. That
 * makes the moment just after `rebuild()` the one point in the build where the
 * scene graph can be reorganised for the renderer alone, with no effect on
 * collision, line of sight, penetration or ballistics.
 *
 * Merging is done PER PARENT and never touches groups, so a subtree with its
 * own transform or its own identity — the escape vehicle the HVT flees in, the
 * comms mast — keeps both and can still be moved or found by name.
 *
 * Measured result: the compound goes from 76 meshes to 69. The pairs that
 * remain share a material but differ in `castShadow`, and merging those would
 * add or remove shadows, so they are correctly left alone.
 *
 * WHAT IS DELIBERATELY NOT DONE HERE
 *   Splitting the merged result into a spatial grid, to buy back frustum and
 *   per-cascade culling. It was measured, at 16 / 24 / 32 / 48 / 64 m cells, and
 *   it is worse at every camera position on the mission route — 64 m cells took
 *   the worst case from 482 draw calls to 717. The compound is about 200 m
 *   across while the shadow cascades have 37 / 107 / 491 m radii, so cascades 1
 *   and 2 contain nearly all of it wherever the player stands; the extra objects
 *   are pure cost and the culling never pays for them.
 *
 * OPTING OUT
 *   A mesh is merged only when `matrixAutoUpdate` is false, which every builder
 *   sets on geometry it considers static and leaves alone on geometry it means
 *   to move. Anything whose visibility or material is animated INDIVIDUALLY must
 *   also set `userData.noStaticMerge = true` — the mast beacon does, because it
 *   flashes.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface StaticMergeResult {
  /** Meshes considered, before merging. */
  readonly before: number;
  /** Meshes remaining afterwards. */
  readonly after: number;
  /** Geometries created here. The caller owns their disposal. */
  readonly created: THREE.BufferGeometry[];
}

/** Signature of the attribute set — two geometries can only merge if it matches. */
function attributeKey(geometry: THREE.BufferGeometry): string {
  return `${Object.keys(geometry.attributes).sort().join(',')}${geometry.index ? '|i' : ''}`;
}

/**
 * A mesh is a merge candidate only when nothing else in the game addresses it
 * individually. `matrixAutoUpdate === false` is the load-bearing test: every
 * builder marks its static geometry that way, and anything it intends to move
 * keeps the default and is skipped automatically.
 */
function mergeable(mesh: THREE.Mesh): boolean {
  if (!mesh.isMesh) return false;
  if ((mesh as THREE.InstancedMesh).isInstancedMesh) return false;
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return false;
  if (!mesh.visible || mesh.matrixAutoUpdate) return false;
  if (mesh.userData.noStaticMerge === true) return false;
  if (Array.isArray(mesh.material)) return false;
  if (mesh.children.length > 0) return false;
  const morphs = mesh.geometry.morphAttributes;
  return !morphs || Object.keys(morphs).length === 0;
}

/**
 * Merge sibling meshes that share a material and every render flag that could
 * make them behave differently. Returns the geometries it created so the chunk
 * that owns this subtree can dispose them.
 */
export function mergeStatics(root: THREE.Object3D): StaticMergeResult {
  const created: THREE.BufferGeometry[] = [];
  const retired: THREE.BufferGeometry[] = [];
  let before = 0;

  const parents: THREE.Object3D[] = [];
  root.traverse((object) => {
    if (object.children.length > 0) parents.push(object);
  });

  for (const parent of parents) {
    const groups = new Map<string, THREE.Mesh[]>();
    for (const child of parent.children) {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) continue;
      before++;
      if (!mergeable(mesh)) continue;
      const material = mesh.material as THREE.Material;
      // Anything in this key would be lost by merging, so it has to split.
      const key =
        `${material.uuid}|${mesh.castShadow ? 1 : 0}${mesh.receiveShadow ? 1 : 0}` +
        `|${mesh.renderOrder}|${mesh.layers.mask}|${attributeKey(mesh.geometry)}`;
      const list = groups.get(key);
      if (list) list.push(mesh);
      else groups.set(key, [mesh]);
    }

    for (const list of groups.values()) {
      if (list.length < 2) continue;

      // Siblings share a parent but not a local transform, so bake each one's
      // matrix into a copy. The merged mesh then sits at identity beside them.
      const baked = list.map((mesh) => {
        mesh.updateMatrix();
        return mesh.geometry.clone().applyMatrix4(mesh.matrix);
      });
      const merged = mergeGeometries(baked, false);
      for (const geometry of baked) geometry.dispose();
      // mergeGeometries returns null when the attribute sets disagree. The key
      // should have prevented that; if it happens anyway, leave the originals
      // in place rather than dropping the geometry on the floor.
      if (!merged) continue;

      merged.computeBoundingSphere();
      merged.computeBoundingBox();

      const template = list[0];
      const mesh = new THREE.Mesh(merged, template.material);
      mesh.name = `${template.name}+${list.length - 1}`;
      mesh.castShadow = template.castShadow;
      mesh.receiveShadow = template.receiveShadow;
      mesh.renderOrder = template.renderOrder;
      mesh.layers.mask = template.layers.mask;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();

      for (const source of list) {
        retired.push(source.geometry);
        parent.remove(source);
      }
      parent.add(mesh);
      created.push(merged);
    }
  }

  // Retire the source geometry, but only once nothing in the tree still draws
  // it — a builder is free to hand the same buffer to several meshes.
  const live = new Set<string>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.isMesh && mesh.geometry) live.add(mesh.geometry.uuid);
  });
  for (const geometry of retired) {
    if (!live.has(geometry.uuid)) geometry.dispose();
  }

  let after = 0;
  root.traverse((object) => {
    if ((object as THREE.Mesh).isMesh) after++;
  });

  return { before, after, created };
}
