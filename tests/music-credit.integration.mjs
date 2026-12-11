// Isolated loopback MariaDB using the project's existing portable test binary.
// Never loads production env files, credentials, tables or player data.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import path from 'node:path';
import {MysqlMusicCreditLedger} from '../lib/music/credit-ledger.js';
import {MusicCatalog,legacyName,categoryFor} from '../lib/music/catalog.js';
import {MusicProviderRegistry} from '../lib/music/zapi-provider.js';
import {importMusicCatalog} from '../lib/music/importer.js';

let mysql;
try { mysql=(await import('mysql2/promise')).default; }
catch(error) { if(error.code!=='ERR_MODULE_NOT_FOUND')throw error; mysql=(await import('../work/music-test-deps/node_modules/mysql2/promise.js')).default; }

if(process.env.NODE_ENV==='production'||process.env.VERCEL)throw Error('Production prohibited');
const root=path.resolve(process.env.MUSIC_TEST_ROOT||'work','music-db-'+Date.now()+'-'+randomBytes(4).toString('hex'));
await mkdir(root,{recursive:true});
const listener=createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
const port=listener.address().port;await new Promise(r=>listener.close(r));
const bin='D:/RADMIR/.local/tools/mariadb-10.11.9-winx64/bin';
const password=randomBytes(24).toString('hex');
const run=(exe,args)=>new Promise((resolve,reject)=>{
 const child=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';
 child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);
 child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error('Isolated DB init failed '+code+' '+output.replaceAll(password,'[redacted]').slice(-500))));
});
let server,pool;
const checks=[];
try {
 await run(bin+'/mariadb-install-db.exe',['--datadir='+root,'--password='+password,'--port='+port,'--silent']);
 server=spawn(bin+'/mysqld.exe',['--no-defaults','--basedir='+path.dirname(bin),'--datadir='+root,'--bind-address=127.0.0.1','--port='+port,'--skip-name-resolve','--innodb-buffer-pool-size=32M','--console'],{windowsHide:true,stdio:'ignore'});
 for(let n=0;n<100&&!pool;n++){
  try{
   const candidate=mysql.createPool({host:'127.0.0.1',port,user:'root',password,database:'mysql',connectionLimit:10,timezone:'Z',connectTimeout:500});
   await candidate.query('SELECT 1');pool=candidate;
  }catch{await new Promise(r=>setTimeout(r,100));}
 }
 if(!pool)throw Error('Isolated DB did not start');
 const [[identity]]=await pool.query('SELECT @@datadir dir,@@port port');
 assert.equal(Number(identity.port),port);assert.equal(path.resolve(identity.dir).toLowerCase(),root.toLowerCase());
 await pool.query('CREATE DATABASE music_test CHARACTER SET utf8mb4');
 await pool.end();pool=mysql.createPool({host:'127.0.0.1',port,user:'root',password,database:'music_test',connectionLimit:10,timezone:'Z'});
 // Production already has an unrelated legacy table; integration must preserve it.
 await pool.query('CREATE TABLE music_tracks(id INT PRIMARY KEY,name VARCHAR(255),duration INT) ENGINE=InnoDB');
 await pool.query("INSERT INTO music_tracks VALUES(1,'Existing legacy recording',180)");
 const [[legacyBefore]]=await pool.query('SHOW CREATE TABLE music_tracks');
 const sql=await readFile(new URL('../migrations/018_music_api_ledger.sql',import.meta.url),'utf8');
 for(const statement of sql.split(/;\s*(?:\r?\n|$)/).map(x=>x.trim()).filter(Boolean))await pool.query(statement);
 const catalogSql=await readFile(new URL('../migrations/019_music_catalog.sql',import.meta.url),'utf8');
 for(const statement of catalogSql.split(/;\s*(?:\r?\n|$)/).map(x=>x.trim()).filter(Boolean))await pool.query(statement);
 checks.push('migration applies to actual isolated MariaDB');
 const [[legacyAfter]]=await pool.query('SHOW CREATE TABLE music_tracks');assert.deepEqual(legacyAfter,legacyBefore);
 const [[legacyRow]]=await pool.query('SELECT name,duration FROM music_tracks WHERE id=1');assert.deepEqual(legacyRow,{name:'Existing legacy recording',duration:180});
 checks.push('new catalog schema preserves existing legacy music_tracks DDL and rows');
 const a=new MysqlMusicCreditLedger(pool,{dailyBudget:3}),b=new MysqlMusicCreditLedger(pool,{dailyBudget:3});
 const reserve=ledger=>ledger.reserve({id:randomUUID(),provider:'zapi-soundcloud',operation:'search',expectedCost:1});
 const race=await Promise.allSettled(Array.from({length:8},(_,i)=>reserve(i%2?a:b)));
 const granted=race.filter(x=>x.status==='fulfilled').map(x=>x.value);
 if(granted.length!==3)console.error('Reservation rejection codes:',race.filter(x=>x.status==='rejected').map(x=>x.reason.code));
 assert.equal(granted.length,3);assert.equal(race.filter(x=>x.status==='rejected'&&x.reason.code==='music_daily_budget_exhausted').length,5);
 checks.push('concurrent workers cannot over-reserve the daily budget');
 await a.settle(granted[0],{httpStatus:404,cost:1,uncertain:false,requestId:'test-not-found'});
 await a.settle(granted[1],{httpStatus:null,cost:1,uncertain:true,requestId:null});
 await b.settle(granted[2],{httpStatus:503,cost:0,uncertain:false,requestId:null});
 const [[state]]=await pool.query('SELECT spent,reserved FROM music_api_budget');assert.equal(state.spent,2);assert.equal(state.reserved,0);
 checks.push('paid 404, uncertain timeout and free 503 are accounted separately');
 await b.settle(granted[0],{httpStatus:404,cost:1,uncertain:false,requestId:'test-not-found'});
 const [[again]]=await pool.query('SELECT spent,reserved FROM music_api_budget');assert.deepEqual(again,state);
 checks.push('duplicate settlement never charges twice');
 const last=await reserve(b);await assert.rejects(reserve(a),e=>e.code==='music_daily_budget_exhausted');
 await a.settle(last,{httpStatus:200,cost:1,uncertain:false,requestId:'test-success'});
 const [[total]]=await pool.query('SELECT spent,reserved FROM music_api_budget');assert.equal(total.spent,3);assert.equal(total.reserved,0);
 checks.push('only a verified free failure releases budget for another request');
 let metadataCalls=0,searchCalls=0;
 const fake={id:'zapi-soundcloud',async metadata(externalId){metadataCalls++;return {externalId,title:'Song',artist:'Artist',sourceUrl:'https://soundcloud.com/artist/song',image:null,licence:'cc-by',genre:null,fullDurationMs:162900,releasedAt:'2026-12-01T00:00:00Z',previewOnly:false,streamable:true};},async search(){searchCalls++;return {items:[{provider:'zapi-soundcloud',externalId:'99',title:'Discovered recording',artist:'External creator',fullDurationMs:180000,sourceUrl:'https://soundcloud.com/external/recording'}]};},async audio(){throw Error('Not part of SQL test');}};
 const catalog=new MusicCatalog(pool,new MusicProviderRegistry().register(fake));
 assert.equal(await catalog.importTrack('zapi-soundcloud','99'),null);assert.equal(metadataCalls,0);
 for(const external of ['10','11','12'])await pool.execute("INSERT INTO music_permissions(provider,external_id,game_use,metadata_seconds,evidence,category_hint) VALUES('zapi-soundcloud',?,1,3600,'Synthetic fixture permission',?)",[external,external==='12'?4:null]);
 const imports=await Promise.all(['10','10','11','12',...Array.from({length:16},(_,i)=>String(10+i%3))].map(x=>catalog.importTrack('zapi-soundcloud',x)));
 assert.equal(new Set(imports).size,3);
 const [[count]]=await pool.query('SELECT COUNT(*) n FROM music_catalog_tracks');assert.equal(count.n,3);
 checks.push('approved importer deduplicates IDs under concurrency without merging same-name recordings');
 const initial=await catalog.list();assert.equal(initial.length,3);assert.equal(initial.find(x=>x.id===imports[3]).category[0],4);
 assert.equal(categoryFor({genre:null},null),3);assert.match(legacyName({artist:'Їжак',title:'Мій край',externalId:'1'}),/Їжак - Мій край/);
 assert.equal((await catalog.search(1,'Song')).length,3);assert.equal(searchCalls,0);
 const discovered=await catalog.search(1,'Missing');assert.equal(discovered.length,1);assert.equal(searchCalls,1);assert.ok(discovered[0].id<0);assert.equal(discovered[0].playable,false);
 const [[unapproved]]=await pool.query("SELECT COUNT(*) n FROM music_catalog_tracks WHERE external_id='99'");assert.equal(unapproved.n,0);
 checks.push('local search precedes paid fallback, and unknown genres/languages are not invented');
 const playlist=await catalog.playlist(1,'Збережене');await catalog.setPlaylistTrack(1,playlist,imports[0]);await catalog.setPlaylistTrack(1,playlist,imports[0]);
 assert.equal((await catalog.playlistTracks(1,playlist)).length,1);
 assert.equal((await catalog.playlistTracks(2,playlist)).length,0);
 await assert.rejects(catalog.setPlaylistTrack(2,playlist,imports[1]),e=>e.code==='playlist_not_found');
 await catalog.deletePlaylist(2,playlist);assert.equal((await catalog.playlists(1)).length,1);
 checks.push('personal playlists enforce ownership and item uniqueness');
 const listen=await catalog.startListen(1,imports[0]);await catalog.progress(1,listen,7000);
 let [[heard]]=await pool.execute('SELECT seconds_played,qualified FROM music_listens WHERE id=?',[listen]);assert.ok(heard.seconds_played<3);assert.equal(heard.qualified,0);
 await pool.execute('UPDATE music_listens SET started_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 40 SECOND) WHERE id=?',[listen]);
 await catalog.progress(1,listen,7000);await catalog.progress(1,listen,0);
 [[heard]]=await pool.execute('SELECT seconds_played,qualified FROM music_listens WHERE id=?',[listen]);assert.ok(heard.seconds_played>=40&&heard.seconds_played<43);assert.equal(heard.qualified,1);
 assert.equal((await catalog.history(2)).length,0);assert.equal((await catalog.history(1)).length,1);
 assert.equal((await catalog.list()).find(x=>x.id===imports[0]).category[1],1);
 checks.push('history is private, progress is wall-time bounded, and trends count qualified listens only');
 const token='a'.repeat(64),cap='b'.repeat(48);
 await pool.execute('INSERT INTO music_sessions(token_hash,account_id,expires_at) VALUES(SHA2(?,256),1,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 15 MINUTE))',[token]);assert.equal(await catalog.session(token),1);await assert.rejects(catalog.session('c'.repeat(64)),e=>e.status===401);
 await pool.execute('INSERT INTO music_stream_tickets(token_hash,track_id,account_id,vehicle_id,expires_at) VALUES(SHA2(?,256),?,1,7,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 10 MINUTE))',[cap,imports[0]]);
 assert.equal((await catalog.ticket(cap)).durationMs,162900);
 await pool.execute('UPDATE music_stream_tickets SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND)');await assert.rejects(catalog.ticket(cap),e=>e.status===410);
 checks.push('game sessions and stream capabilities validate expiry and owner records');
 for(let n=0;n<12;n++)await catalog.limit(3,'search');await assert.rejects(catalog.limit(3,'search'),e=>e.status===429);
 checks.push('persistent search spam limits work across requests');
 const refreshed=await importMusicCatalog(catalog);assert.equal(refreshed.imported,0);
 await pool.execute('UPDATE music_catalog_tracks SET metadata_expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE id=?',[imports[0]]);await catalog.cleanup();
 const [[expired]]=await pool.execute('SELECT title,artist,image_url,legacy_name,available FROM music_catalog_tracks WHERE id=?',[imports[0]]);assert.equal(expired.title,'');assert.equal(expired.artist,'');assert.equal(expired.image_url,null);assert.equal(expired.available,0);assert.match(expired.legacy_name,/^expired - /);
 assert.equal(await catalog.importTrack('zapi-soundcloud','10'),imports[0]);
 checks.push('retention cleanup removes expired source metadata and importer refreshes approved records');
 console.log(JSON.stringify({checks,productionTouched:false}));
 await writeFile(path.join(root,'checks.json'),JSON.stringify({checks,productionTouched:false},null,2));
} finally {
 if(pool){try{const [[identity]]=await pool.query('SELECT @@datadir dir');if(path.resolve(identity.dir).toLowerCase()===root.toLowerCase())await pool.query('SHUTDOWN');}catch{}await pool.end().catch(()=>{});}
 if(server&&server.exitCode===null)server.kill();
}
