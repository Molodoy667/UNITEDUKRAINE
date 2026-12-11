// Automatic refresh is limited to operator-approved references; no catalog mirroring.
export async function importMusicCatalog(catalog,{limit=5}={}) {
 if(!Number.isInteger(limit)||limit<1||limit>50)throw Error('Invalid importer batch');
 const candidates=await catalog.rows('SELECT p.provider,p.external_id FROM music_permissions p LEFT JOIN music_catalog_tracks t ON t.provider=p.provider AND t.external_id=p.external_id WHERE p.game_use=1 AND p.metadata_seconds>0 AND p.evidence<>\'\' AND (p.expires_at IS NULL OR p.expires_at>UTC_TIMESTAMP()) AND (t.id IS NULL OR t.available=0 OR t.metadata_expires_at<DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE)) ORDER BY t.metadata_expires_at,p.provider,p.external_id LIMIT ?',[limit]);
 const report={imported:0,unavailable:0,failed:0};
 for(const candidate of candidates){
  try{const value=await catalog.importTrack(candidate.provider,candidate.external_id);value?report.imported++:report.unavailable++;}
  catch(error){if(error.code==='music_daily_budget_exhausted'||error.code==='provider_rate_limited')break;report.failed++;}
 }
 await catalog.cleanup();return report;
}
