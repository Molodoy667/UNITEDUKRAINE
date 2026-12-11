import {createHash,randomBytes} from 'node:crypto';
import {MusicProviderError} from './zapi-provider.js';
export const MUSIC_CATEGORIES=['У тренді','Новинки','Поп','Рок','Хіп-хоп','Українська музика','Інше'];
const sha=s=>createHash('sha256').update(s).digest('hex');
const id=value=>{const n=Number(value);if(!Number.isInteger(n)||n<1||n>2147483647)throw new MusicProviderError('invalid_id',400);return n;};
const validToken=token=>/^[a-f0-9]{48,64}$/.test(token||'');
export function legacyName(track){
 const clean=s=>s.normalize('NFC').replace(/[\u00c0-\u024f]/g,c=>c.normalize('NFD').replace(/[\u0300-\u036f]/g,'')).replace(/[^\x20-\x7e\u0400-\u04ff]/g,'').replace(/\s+/g,' ').trim();
 const base=clean(`${track.artist} - ${track.title}`);return (base||`Track - ${track.externalId}`).slice(0,63);
}
export function categoryFor(track,hint){
 if(Number.isInteger(hint)&&hint>=0&&hint<=4)return hint;
 const genre=String(track.genre||'').toLowerCase();
 if(/hip.?hop|rap|хіп|рэп|реп/.test(genre))return 1;
 if(/rock|metal|рок/.test(genre))return 2;
 if(/\bpop\b|поп/.test(genre))return 0;
 return 3; // Unknown genre/language is never invented; Ukrainian category requires an explicit hint.
}
export class MusicCatalog {
 constructor(pool,providers){this.pool=pool;this.providers=providers;}
 async rows(sql,params=[],db=this.pool){return(await db.execute(sql,params))[0];}
 async session(token){
  if(!validToken(token))throw new MusicProviderError('music_login_required',401);
  const rows=await this.rows('SELECT account_id FROM music_sessions WHERE token_hash=? AND expires_at>UTC_TIMESTAMP()',[sha(token)]);
  if(!rows[0])throw new MusicProviderError('music_session_expired',401);return Number(rows[0].account_id);
 }
 async limit(account,scope,max=12){
  const bucket=`${scope}:${id(account)}`;
  await this.rows('INSERT INTO music_rate_limits(bucket,attempts,reset_at) VALUES(?,1,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 MINUTE)) ON DUPLICATE KEY UPDATE attempts=IF(reset_at<=UTC_TIMESTAMP(),1,attempts+1),reset_at=IF(reset_at<=UTC_TIMESTAMP(),DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 MINUTE),reset_at)',[bucket]);
  const [row]=await this.rows('SELECT attempts FROM music_rate_limits WHERE bucket=?',[bucket]);if(Number(row?.attempts)>max)throw new MusicProviderError('music_rate_limited',429);
 }
 async permission(provider,externalId){
  return(await this.rows('SELECT game_use,metadata_seconds,stream_cache_seconds,category_hint FROM music_permissions WHERE provider=? AND external_id=? AND game_use=1 AND metadata_seconds>0 AND evidence<>\'\' AND (expires_at IS NULL OR expires_at>UTC_TIMESTAMP())',[provider,String(externalId)]))[0]||null;
 }
 async importTrack(providerId,externalId){
  const permission=await this.permission(providerId,externalId);if(!permission)return null;
  const provider=this.providers.get(providerId),track=await provider.metadata(externalId);
  if(track.previewOnly||track.streamable===false)return null;
  const existing=(await this.rows('SELECT id,legacy_name,available FROM music_catalog_tracks WHERE provider=? AND external_id=?',[providerId,String(externalId)]))[0];
  let name=existing?.available?existing.legacy_name:legacyName(track);
  const clash=await this.rows('SELECT id FROM music_catalog_tracks WHERE legacy_name=? AND NOT(provider=? AND external_id=?)',[name,providerId,String(externalId)]);
  if(clash.length)name=name.slice(0,44)+' ['+sha(providerId+':'+externalId).slice(0,16)+']';
  const retention=Math.min(Number(permission.metadata_seconds),86400);
  if(!retention)return null;
  const released=track.releasedAt?new Date(track.releasedAt):null;
  const values=[name,track.title.slice(0,500),track.artist.slice(0,255),track.sourceUrl,track.image,track.licence,track.genre,categoryFor(track,permission.category_hint===null?null:Number(permission.category_hint)),Math.ceil(track.fullDurationMs),released,retention];
  if(existing){
   const update='UPDATE music_catalog_tracks SET legacy_name=?,title=?,artist=?,source_url=?,image_url=?,licence=?,genre=?,category=?,duration_ms=?,released_at=?,metadata_expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? SECOND),available=1,updated_at=UTC_TIMESTAMP() WHERE id=?';
   try{await this.rows(update,[...values,existing.id]);}
   catch(error){if(error.code!=='ER_DUP_ENTRY')throw error;values[0]=name.slice(0,44)+' ['+sha(providerId+':'+externalId).slice(0,16)+']';await this.rows(update,[...values,existing.id]);}
  }
  else {
   const insert='INSERT INTO music_catalog_tracks(provider,external_id,legacy_name,title,artist,source_url,image_url,licence,genre,category,duration_ms,released_at,metadata_expires_at,available) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? SECOND),1)';
   try {await this.rows(insert,[providerId,String(externalId),...values]);}
   catch(error){
    if(error.code!=='ER_DUP_ENTRY')throw error;
    const own=await this.rows('SELECT id FROM music_catalog_tracks WHERE provider=? AND external_id=?',[providerId,String(externalId)]);
    if(!own.length){
     values[0]=name.slice(0,44)+' ['+sha(providerId+':'+externalId).slice(0,16)+']';
     try{await this.rows(insert,[providerId,String(externalId),...values]);}
     catch(retryError){
      // A second worker can insert this same source while we resolve a name clash.
      if(retryError.code!=='ER_DUP_ENTRY')throw retryError;
      const winner=await this.rows('SELECT id FROM music_catalog_tracks WHERE provider=? AND external_id=?',[providerId,String(externalId)]);
      if(!winner.length)throw retryError;
     }
    }
   }
  }
  return(await this.rows('SELECT id FROM music_catalog_tracks WHERE provider=? AND external_id=?',[providerId,String(externalId)]))[0]?.id||null;
 }
 baseSelect(){return `SELECT t.*,COALESCE(stats.plays,0) plays FROM music_catalog_tracks t JOIN music_permissions p ON p.provider=t.provider AND p.external_id=t.external_id LEFT JOIN (SELECT track_id,COUNT(*) plays FROM music_listens WHERE qualified=1 AND started_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 7 DAY) GROUP BY track_id) stats ON stats.track_id=t.id WHERE t.available=1 AND t.metadata_expires_at>UTC_TIMESTAMP() AND p.game_use=1 AND p.metadata_seconds>0 AND p.evidence<>'' AND (p.expires_at IS NULL OR p.expires_at>UTC_TIMESTAMP())`;}
 dto(row){return {id:Number(row.id),name:row.legacy_name,duration:Math.ceil(Number(row.duration_ms)/1000),category:[Number(row.category),Number(row.plays||0)],released:row.released_at?Math.floor(new Date(row.released_at).getTime()/1000):0,source:row.source_url,creator:row.artist};}
 async list(kind='bootstrap',page=0){
  if(!Number.isInteger(page)||page<0||page>100)throw new MusicProviderError('invalid_page',400);
  const category={pop:0,hiphop:1,rock:2,other:3,ukrainian:4}[kind];
  const filter=(category===undefined?'':' AND t.category=?')+(kind==='trends'?' AND COALESCE(stats.plays,0)>0':kind==='new'?' AND t.released_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 21 DAY)':'');
  const order=kind==='new'?'t.released_at DESC,t.id DESC':'plays DESC,t.id DESC';
  const rows=await this.rows(this.baseSelect()+filter+` ORDER BY ${order} LIMIT 50 OFFSET ?`,[...(category===undefined?[]:[category]),page*50]);return rows.map(r=>this.dto(r));
 }
 async search(account,query){
  const q=String(query||'').normalize('NFC').trim();if(q.length<2||q.length>100)throw new MusicProviderError('invalid_search',400);
  await this.limit(account,'search');
  // LOCATE treats percent/underscore as ordinary text and never interpolates client SQL.
  const local=await this.rows(this.baseSelect()+' AND (LOCATE(LOWER(?),LOWER(t.title))>0 OR LOCATE(LOWER(?),LOWER(t.artist))>0 OR LOCATE(LOWER(?),LOWER(t.legacy_name))>0) ORDER BY plays DESC,t.id DESC LIMIT 50',[q,q,q]);
  if(local.length)return local.map(r=>this.dto(r));
  const result=await this.providers.get('zapi-soundcloud').search(q,{limit:5});
  const imported=[],discovered=[],ids=new Set();
  for(const candidate of result.items){
   const value=await this.importTrack(candidate.provider,candidate.externalId);
   if(value){imported.push(value);continue;}
   // Search visibility is separate from permission to store or play a recording.
   // Negative IDs are response-only and cannot become game stream tickets.
   let temporary=-(parseInt(sha(candidate.provider+':'+candidate.externalId).slice(0,7),16)+1);
   while(ids.has(temporary))--temporary;ids.add(temporary);
   discovered.push({id:temporary,name:`${candidate.artist} - ${candidate.title}`,duration:Math.ceil(candidate.fullDurationMs/1000),category:[categoryFor(candidate,null),0],released:candidate.releasedAt?Math.floor(Date.parse(candidate.releasedAt)/1000):0,source:candidate.sourceUrl,creator:candidate.artist,playable:false});
  }
  const rows=imported.length?await this.rows(this.baseSelect()+` AND t.id IN (${imported.map(()=>'?').join(',')}) LIMIT 50`,imported):[];
  return [...rows.map(r=>this.dto(r)),...discovered];
 }
 async image(name){const rows=await this.rows(this.baseSelect()+' AND t.legacy_name=? LIMIT 1',[name]);return rows[0]?.image_url||null;}
 async ticket(raw){
  if(!/^[a-f0-9]{48}$/.test(raw||''))throw new MusicProviderError('invalid_stream_ticket',401);
  const [row]=await this.rows('SELECT c.account_id,c.track_id,t.provider,t.external_id,t.duration_ms,p.stream_cache_seconds FROM music_stream_tickets c JOIN music_catalog_tracks t ON t.id=c.track_id JOIN music_permissions p ON p.provider=t.provider AND p.external_id=t.external_id WHERE c.token_hash=? AND c.expires_at>UTC_TIMESTAMP() AND t.available=1 AND p.game_use=1 AND (p.expires_at IS NULL OR p.expires_at>UTC_TIMESTAMP())',[sha(raw)]);
  if(!row)throw new MusicProviderError('stream_ticket_expired',410);
  await this.limit(Number(row.account_id),'stream',60);return {...row,durationMs:Number(row.duration_ms)};
 }
 async playlists(account){return this.rows('SELECT p.id,p.name,COUNT(i.track_id) count FROM music_playlists p LEFT JOIN music_playlist_items i ON i.playlist_id=p.id WHERE p.account_id=? GROUP BY p.id,p.name ORDER BY p.id',[id(account)]);}
 async playlist(account,name='Збережене'){
  name=String(name).normalize('NFC').trim();if(!name||name.length>80)throw new MusicProviderError('invalid_playlist',400);
  await this.rows('INSERT IGNORE INTO music_playlists(account_id,name) VALUES(?,?)',[id(account),name]);return(await this.rows('SELECT id FROM music_playlists WHERE account_id=? AND name=?',[id(account),name]))[0].id;
 }
 async playlistTracks(account,playlist){
  const rows=await this.rows(this.baseSelect()+' AND t.id IN (SELECT i.track_id FROM music_playlist_items i JOIN music_playlists p ON p.id=i.playlist_id WHERE p.account_id=? AND p.id=?) ORDER BY t.id DESC LIMIT 200',[id(account),id(playlist)]);return rows.map(r=>this.dto(r));
 }
 async setPlaylistTrack(account,playlist,track,remove=false){
  const owner=await this.rows('SELECT id FROM music_playlists WHERE id=? AND account_id=?',[id(playlist),id(account)]);if(!owner.length)throw new MusicProviderError('playlist_not_found',404);
  if(remove)await this.rows('DELETE FROM music_playlist_items WHERE playlist_id=? AND track_id=?',[id(playlist),id(track)]);
  else {
   const allowed=await this.rows(this.baseSelect()+' AND t.id=?',[id(track)]);if(!allowed.length)throw new MusicProviderError('track_unavailable',410);
   await this.rows('INSERT IGNORE INTO music_playlist_items(playlist_id,track_id) VALUES(?,?)',[id(playlist),id(track)]);
  }
 }
 async deletePlaylist(account,playlist){await this.rows('DELETE FROM music_playlists WHERE id=? AND account_id=?',[id(playlist),id(account)]);}
 async history(account){const rows=await this.rows(this.baseSelect()+' AND t.id IN (SELECT l.track_id FROM music_listens l WHERE l.account_id=?) ORDER BY (SELECT MAX(h.started_at) FROM music_listens h WHERE h.track_id=t.id AND h.account_id=?) DESC LIMIT 100',[id(account),id(account)]);return rows.map(r=>this.dto(r));}
 async startListen(account,track){
  const allowed=await this.rows(this.baseSelect()+' AND t.id=?',[id(track)]);if(!allowed.length)throw new MusicProviderError('track_unavailable',410);
  const token=randomBytes(24).toString('hex');await this.rows('INSERT INTO music_listens(id,account_id,track_id) VALUES(?,?,?)',[token,id(account),id(track)]);return token;
 }
 async progress(account,listen,seconds){
  if(!/^[a-f0-9]{48}$/.test(listen||'')||!Number.isInteger(seconds)||seconds<0||seconds>7200)throw new MusicProviderError('invalid_progress',400);
  await this.limit(account,'progress',20);
  // Never count more than elapsed wall time, declared duration, or the reported position.
  await this.rows('UPDATE music_listens l JOIN music_catalog_tracks t ON t.id=l.track_id SET l.seconds_played=GREATEST(l.seconds_played,LEAST(?,GREATEST(0,TIMESTAMPDIFF(SECOND,l.started_at,UTC_TIMESTAMP())),CEIL(t.duration_ms/1000))),l.qualified=GREATEST(l.qualified,IF(GREATEST(l.seconds_played,LEAST(?,GREATEST(0,TIMESTAMPDIFF(SECOND,l.started_at,UTC_TIMESTAMP())),CEIL(t.duration_ms/1000)))>=LEAST(30,CEIL(t.duration_ms/2000)),1,0)) WHERE l.id=? AND l.account_id=?',[seconds,seconds,listen,id(account)]);
 }
 async cleanup(){
  await this.rows('DELETE FROM music_sessions WHERE expires_at<=UTC_TIMESTAMP()');await this.rows('DELETE FROM music_stream_tickets WHERE expires_at<=UTC_TIMESTAMP()');
  // Remove expired metadata, not just hide it. User preferences store IDs without source metadata.
  await this.rows("UPDATE music_catalog_tracks SET legacy_name=CONCAT('expired - ',id),title='',artist='',source_url='',image_url=NULL,licence=NULL,genre=NULL,duration_ms=0,released_at=NULL,available=0 WHERE (metadata_expires_at<=UTC_TIMESTAMP() OR NOT EXISTS(SELECT 1 FROM music_permissions p WHERE p.provider=music_catalog_tracks.provider AND p.external_id=music_catalog_tracks.external_id AND p.game_use=1 AND p.metadata_seconds>0 AND (p.expires_at IS NULL OR p.expires_at>UTC_TIMESTAMP()))) AND available=1");
 }
}
