// Static registry for the desktop test harness only. The APK loads one
// separate extension matching the selected entry, or no extension at all.
import {activate, type Factory} from './bind.ts';
import {entryProfile, type Adapter} from './profiles.ts';
import derby from './derby.ts';
import snowball from './snowball.ts';
import arena from './arena.ts';
import anatomy from './anatomy.ts';
import coast from './coast.ts';

const adapters:Record<Adapter,Factory> = {derby, snowball, arena, anatomy, coast};

export function bindTuning(boot:any) {
  const p = entryProfile(boot?.game);
  return activate(boot,p && {sha256:p.sha256, auto:p.auto, create:adapters[p.adapter]});
}
