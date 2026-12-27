// A Pin in pub is an entry of `dependency_overrides`, which replaces every constraint on the package.
import type { PinCapability } from '../adapter';
import { setEdits } from './manifest';

export const pubPin: PinCapability = {
  target: () => undefined,
  effect: (text, fix) => ({ type: 'edit', edits: setEdits(text, 'dependency_overrides', [fix]) }),
  effects: (text, pins) => ({ type: 'edit', edits: setEdits(text, 'dependency_overrides', pins) }),
  audit: async () => undefined,
  hint: () => undefined,
};
