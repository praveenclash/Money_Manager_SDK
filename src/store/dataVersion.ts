import { create } from 'zustand';

/**
 * Bumped after every write. Screens that read the DB through useDbQuery
 * re-run their query when this changes, so lists / charts stay in sync.
 */
export const useDataVersion = create<{ version: number; bump: () => void }>((set) => ({
  version: 0,
  bump: () => set((s) => ({ version: s.version + 1 })),
}));

export const bumpData = () => useDataVersion.getState().bump();
