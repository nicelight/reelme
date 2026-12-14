/** Module contract: Scenarios removes only candidate materials no longer referenced
 * by a current slot or another saved session. Sessions supplies the event being
 * deleted; this module reads snapshots but never writes session-owned records.
 * Synchronous unlink/check/delete prevents a slot save interleaving with unlink.
 * Source: docs/slot-setup/matrix.md; active test arrays and snapshot sources are retained. */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../db.js';
import type { PreparedComposition, SlotSnapshot } from '../../shared/capture.js';
import type { Slot } from '../../shared/scenarios.js';
export function preparedIds(prepared?: PreparedComposition): string[] {
  if (!prepared) return [];
  return [prepared.introId, prepared.outroId, prepared.musicId, prepared.watermarkId, prepared.sourceAudioId].filter((id): id is string => !!id);
}
export function materialIds(value: Slot | SlotSnapshot): string[] {
  const generation = 'generation' in value ? value.generation : value;
  const composition = generation.composition;
  return [...preparedIds('generation' in value ? value.preparedComposition : undefined), composition?.introId, composition?.outroId, composition?.watermarkId, composition?.musicId, value.thumbnailId, value.demoId, value.testPhotoId, ...(value.testPhotoIds ?? []), ...('generation' in value ? value.posePlan?.map(pose => pose.guideMediaId) ?? [] : []), generation.videoId, ...(generation.referenceIds ?? [])].filter((id): id is string => !!id);
}
export function removeUnusedMaterials(db: DB, dataDir: string, candidates: string[], deletingDate = '', eventNo = 1) {
  const discardedUrls: string[] = [];
  const used = new Set<string>((db.prepare('SELECT media_id FROM capture_guides WHERE media_id IS NOT NULL').all() as { media_id: string }[]).map(row => row.media_id));
  for (const row of db.prepare('SELECT config,prepared FROM slots WHERE deleted=0').all() as { config: string; prepared: string | null }[]) {
    if (row.prepared) preparedIds(JSON.parse(row.prepared)).forEach(id => used.add(id));
    materialIds(JSON.parse(row.config)).forEach(id => used.add(id));
  }
  for (const row of db.prepare('SELECT snapshot FROM capture_sessions WHERE event_date<>? OR event_no<>?').all(deletingDate,eventNo) as { snapshot: string }[]) {
    materialIds(JSON.parse(row.snapshot)).forEach(id => used.add(id));
  }
  for (const id of new Set(candidates)) {
    if (used.has(id)) continue;
    const row = db.prepare<[string], { path: string }>('SELECT path FROM slot_media WHERE id=?').get(id);
    if (!row) continue;
    rmSync(join(dataDir, 'media', row.path), { force: true });
    const copies = db.prepare<[string], { url: string }>('SELECT url FROM fal_template_cache WHERE media_id=?').all(id);
    db.prepare('DELETE FROM slot_media WHERE id=?').run(id);
    for (const copy of copies) discardedUrls.push(copy.url);
  }
  return discardedUrls;
}
