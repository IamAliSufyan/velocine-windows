export type UpdateStage = 'available' | 'downloading' | 'ready' | 'installing';

export function updateStage(
  u: { version: string; ready: boolean },
  percent: number | null,
  installing: boolean,
): { stage: UpdateStage; label: string } {
  if (installing) return { stage: 'installing', label: 'Installing…' };
  if (u.ready) return { stage: 'ready', label: 'Restart to update' };
  if (percent !== null) {
    const shown = Math.min(100, percent);
    return { stage: 'downloading', label: shown <= 0 ? 'Downloading…' : `Downloading ${shown}%` };
  }
  return { stage: 'available', label: `Update to ${u.version}` };
}
