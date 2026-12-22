// Which files an arrival or an open delve board loads (delve_interiors.ts ensureDelveAssets):
// a hook that fires and loads nothing is how the first version of this preload failed.
import { beforeEach, expect, it, vi } from 'vitest';

const load = vi.hoisted(() => ({ kit: vi.fn(), props: vi.fn(), marsh: vi.fn() }));
vi.mock('../src/render/interior_kit', () => ({ ensureDelveInteriorKit: load.kit }));
vi.mock('../src/render/delve_props', () => ({ ensureDelvePropAssets: load.props }));
vi.mock('../src/render/delve_marsh_dressing', () => ({
  ensureDelveMarshDressingAssets: load.marsh,
}));

import { ensureDelveAssets } from '../src/render/delve_interiors';

beforeEach(() => {
  for (const fn of Object.values(load)) fn.mockReset().mockResolvedValue(undefined);
});

it('loads the kit, the props and the marsh dressing for the Litany', async () => {
  await ensureDelveAssets('drowned_litany');
  expect([load.kit, load.props, load.marsh].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
});

it('skips the marsh dressing for the Reliquary, and everything for no delve', async () => {
  await ensureDelveAssets('collapsed_reliquary');
  expect([load.kit, load.props, load.marsh].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 0]);
  await ensureDelveAssets('nowhere');
  expect(load.kit).toHaveBeenCalledTimes(1);
});
