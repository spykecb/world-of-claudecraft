// The boot manifest's static material twins: which builder each slot runs, the compile group
// id it reports under, and where the props stand (src/render/material_prewarm_slots.ts).
import * as THREE from 'three';
import { expect, it, vi } from 'vitest';

const built = vi.hoisted(() => ({ props: null as unknown, tree: null as unknown }));
vi.mock('../src/render/props', () => ({ buildPropMaterialPrewarmGroup: () => built.props }));
vi.mock('../src/render/great_tree_prewarm', () => ({
  buildGreatTreePrewarmGroup: () => built.tree,
}));

import { createMaterialPrewarmSlots } from '../src/render/material_prewarm_slots';

it('stages each twin group hidden, under its own compile group id', () => {
  const props = new THREE.Group();
  const tree = new THREE.Group();
  Object.assign(built, { props, tree });
  const scene = new THREE.Scene();
  const slots = createMaterialPrewarmSlots(
    { scene, compileColorPrograms: async () => {} },
    { x: 5, y: 2, z: 40 },
  );
  slots.propMaterialSlot.stageHidden();
  slots.greatTreeSlot.stageHidden();
  // The ids name the units in the boot records; the entry horizon waits on `scene` alone.
  expect(slots.propMaterialSlot.staged()).toEqual(['props', props]);
  expect(slots.greatTreeSlot.staged()).toEqual(['great-tree', tree]);
  expect(props.position.toArray()).toEqual([5, 2, 22]);
  expect([props.visible, tree.visible]).toEqual([false, false]);
  expect([props.parent, tree.parent]).toEqual([scene, scene]);
});
