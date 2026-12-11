import {createServer} from 'node:http';
import {createMusicRuntime} from '../lib/music/runtime.js';
import {createMusicGateway} from '../lib/music/gateway.js';
import {importMusicCatalog} from '../lib/music/importer.js';
import {createMusicHandler} from '../lib/music/service.js';
const runtime=await createMusicRuntime();
if(process.env.MUSIC_ENABLED!=='1')throw Error('Set MUSIC_ENABLED=1 only after configuring database, permissions and TLS proxy');
const musicApi=createMusicHandler({runtime});
const gateway=createMusicGateway({ffmpegPath:process.env.FFMPEG_PATH,
 authorize:async req=>{const cap=/^\/stream\/([a-f0-9]{48})\.mp3$/.exec(new URL(req.url,'http://gateway.local').pathname)?.[1];return runtime.catalog.ticket(cap);},
 resolve:async grant=>{
  const provider=runtime.providers.get(grant.provider),metadata=await provider.metadata(grant.external_id);
  return provider.audio(grant.external_id,{format:'auto',maxCacheSeconds:Number(grant.stream_cache_seconds||0),metadata});
 }});
const server=createServer(async(req,res)=>{
 const pathname=new URL(req.url,'http://music.local').pathname;
 if(pathname.startsWith('/stream/'))return gateway.handler(req,res);
 const api=/^\/catalog\/([a-f0-9]{64})\/(.+)$/.exec(pathname);
 if(!api){res.writeHead(404);res.end();return;}
 const url=new URL(req.url,'http://music.local');
 url.searchParams.set('musicSession',api[1]);url.searchParams.set('musicPath',decodeURIComponent(api[2]));req.url='/api/music?'+url.searchParams;
 res.status=code=>{res.statusCode=code;return res;};res.json=body=>{res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(body));return res;};
 if(['POST','PUT','DELETE'].includes(req.method)){
  let bytes=0,parts=[];
  try{for await(const part of req){bytes+=part.length;if(bytes>8000){res.status(413).json({error:'body_too_large'});return;}parts.push(part);}req.body=Buffer.concat(parts).toString('utf8');}
  catch{res.status(400).json({error:'invalid_body'});return;}
 }
 return musicApi(req,res);
}),port=Number(process.env.MUSIC_GATEWAY_PORT||8787);
if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid music gateway port');
server.listen(port,process.env.MUSIC_GATEWAY_BIND||'127.0.0.1');
let importing=false;
async function refresh(){if(importing)return;importing=true;try{const result=await importMusicCatalog(runtime.catalog);console.log(JSON.stringify({musicImporter:result}));}catch{console.error('Music importer unavailable; no source/key diagnostics logged');}finally{importing=false;}}
const seconds=Number(process.env.MUSIC_IMPORT_INTERVAL_SECONDS||3600);
if(!Number.isInteger(seconds)||seconds<60||seconds>86400)throw Error('Invalid music importer interval');
const timer=setInterval(refresh,seconds*1000);timer.unref();await refresh();
async function shutdown(){clearInterval(timer);await new Promise(r=>server.close(r));await gateway.close();await runtime.pool.end();}
process.once('SIGINT',()=>shutdown().finally(()=>process.exit()));process.once('SIGTERM',()=>shutdown().finally(()=>process.exit()));
