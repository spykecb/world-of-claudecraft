// The boot manifest's static material twins (props, the great-tree landmark), each on a
// prewarm slot. Both programs meet the player as scenery, never on an event, so their
// manifest entries stage the slot even when the boot budget drops them (stageOnDrop,
// prewarm_entry.ts): the compile collection links whatever is staged, after the visible
// scene, on time or as resumed debt.

import { buildGreatTreePrewarmGroup } from './great_tree_prewarm';
import { buildPropMaterialPrewarmGroup } from './props';
import {
  createVariantPrewarmSlot,
  type VariantPrewarmSlot,
  type VariantPrewarmSlotHost,
} from './variant_prewarm_slot';

export interface MaterialPrewarmSlots {
  propMaterialSlot: VariantPrewarmSlot;
  greatTreeSlot: VariantPrewarmSlot;
}

/** The slot ids are the compile groups' ids, so they name the units in the boot records. */
export function createMaterialPrewarmSlots(
  host: VariantPrewarmSlotHost,
  playerPos: { x: number; y: number; z: number },
): MaterialPrewarmSlots {
  return {
    propMaterialSlot: createVariantPrewarmSlot(host, 'props', () => {
      const group = buildPropMaterialPrewarmGroup();
      group.position.set(playerPos.x, playerPos.y, playerPos.z - 18);
      return group;
    }),
    greatTreeSlot: createVariantPrewarmSlot(host, 'great-tree', () => buildGreatTreePrewarmGroup()),
  };
}
