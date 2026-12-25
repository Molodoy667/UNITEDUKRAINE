import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createVercelMusicHandler} from '../lib/music/vercel.js';
import {prepareMusicFfmpeg} from '../scripts/music-ffmpeg-build.mjs';
import {isMusicProbeBuild} from '../scripts/deploy-migrations.mjs';

function response(){return {headers:{},headersSent:false,destroyed:false,setHeader(k,v){this.headers[k]=v;},status(n){this.statusCode=n;return this;},json(body){this.body=body;this.headersSent=true;},end(body){this.body=body;this.headersSent=true;},destroy(){this.destroyed=true;}};}
const request=(params,method='GET')=>({url:'/api/site?scope=music&'+params,method,headers:{}});
test('Vercel music stays off without explicit enablement and does not query DB',async()=>{
 let calls=0;const h=createVercelMusicHandler({env:{},runtimeFactory:async()=>{calls++;throw Error('must not run');}}),res=response();
 await h(request('musicStream='+'a'.repeat(48)),res);assert.equal(res.statusCode,503);assert.equal(calls,0);
});
test('Vercel stream is one bounded invocation, closes internal server and never changes the player contract',async()=>{
 const events=[],res=response(),ticket='a'.repeat(48);
 const provider={metadata:async id=>{events.push('metadata:'+id);return {licence:'cc-by'};},audio:async(id,options)=>{events.push(['audio',id,options]);return {format:'hls'};}};
 const runtime={catalog:{ticket:async cap=>{assert.equal(cap,ticket);return {provider:'zapi-soundcloud',external_id:'123',durationMs:163000,stream_cache_seconds:0};}},providers:{get:()=>provider}};
 const h=createVercelMusicHandler({env:{MUSIC_ENABLED:'1'},runtimeFactory:async()=>runtime,gatewayFactory:options=>({async handler(req,res){assert.equal(options.maxSeconds,270);assert.equal(options.maxStreams,1);const grant=await options.authorize(req);await options.resolve(grant);res.end('MP3');},async close(){events.push('closed');}})});
 await h(request('musicStream='+ticket),res);assert.equal(res.body,'MP3');assert.equal(events.at(-1),'closed');assert.equal(events[0],'metadata:123');assert.equal(events[1][2].format,'auto');
});
test('catalog routes use authenticated backend sessions and return no API key',async()=>{
 const res=response();const h=createVercelMusicHandler({env:{MUSIC_ENABLED:'1'},runtimeFactory:async()=>({catalog:{session:async()=>1,list:async()=>[]}})});
 await h(request('musicSession='+'a'.repeat(64)+'&musicPath=catalog%2Fpop.json'),res);assert.equal(res.statusCode,200);assert.deepEqual(res.body,[]);assert.match(res.headers['Cache-Control'],/no-store/);
});
test('short-lived diagnostics require a strong token and expire; only one fixed CC-BY song is allowed',async()=>{
 let opened=0;const token='b'.repeat(48),env={MUSIC_PROBE_ENABLED:'1',MUSIC_PROBE_TOKEN:token,MUSIC_PROBE_EXPIRES_AT:'1500000'};
 const factory=options=>({async handler(req,res){opened++;const grant=await options.authorize();assert.equal(grant.external_id,'993481291');await options.resolve(grant);res.end('MP3');},async close(){}});
 const provider={metadata:async()=>({licence:'cc-by',streamable:true}),audio:async()=>({format:'hls'})};
 const h=createVercelMusicHandler({env,now:()=>1000000,gatewayFactory:factory,probeFactory:()=>provider});
 const bad=response();await h(request('musicProbe='+'c'.repeat(48)),bad);assert.equal(bad.statusCode,404);assert.equal(opened,0);
 const good=response();await h(request('musicProbe='+token),good);assert.equal(good.body,'MP3');assert.equal(opened,1);
 const expired=createVercelMusicHandler({env,now:()=>1600000,gatewayFactory:factory});const gone=response();await expired(request('musicProbe='+token),gone);assert.equal(gone.statusCode,404);assert.equal(opened,1);
 const production=createVercelMusicHandler({env:{...env,VERCEL_ENV:'production'},now:()=>1000000,gatewayFactory:factory});const prod=response();await production(request('musicProbe='+token),prod);assert.equal(prod.statusCode,404);assert.equal(opened,1);
 const blocked=createVercelMusicHandler({env,now:()=>1000000,gatewayFactory:factory,probeFactory:()=>({...provider,metadata:async()=>({licence:'all-rights-reserved'})})});const denied=response();await blocked(request('musicProbe='+token),denied);assert.equal(denied.statusCode,410);
});
test('only an explicit preview-only music probe may skip existing database migrations',()=>{
 const env={VERCEL_ENV:'preview',MUSIC_PROBE_ENABLED:'1'};assert.equal(isMusicProbeBuild(env),true);
 for(const variant of [{},{...env,VERCEL_ENV:'production'},{...env,MUSIC_ENABLED:'1'},{...env,MUSIC_SCHEMA_ENABLED:'1'},{VERCEL_ENV:'preview'}])assert.equal(isMusicProbeBuild(variant),false);
});
test('daily importer requires a private cron credential and explicit enablement before DB/provider access',async()=>{
 let calls=0;const secret='d'.repeat(40),env={MUSIC_ENABLED:'1',MUSIC_IMPORT_ENABLED:'1',CRON_SECRET:secret};
 const h=createVercelMusicHandler({env,runtimeFactory:async()=>{calls++;return {catalog:{marker:true}};},importer:async(catalog,options)=>{assert.equal(catalog.marker,true);assert.equal(options.limit,5);return {imported:1};}});
 const blocked=response();await h(request('musicImport=1'),blocked);assert.equal(blocked.statusCode,401);assert.equal(calls,0);
 const req=request('musicImport=1');req.headers.authorization='Bearer '+secret;const ok=response();await h(req,ok);assert.equal(ok.statusCode,200);assert.deepEqual(JSON.parse(ok.body),{imported:1});assert.equal(calls,1);
});
test('gateway shutdown runs even if the invocation fails and does not expose source/key diagnostics',async()=>{
 let closed=0;const h=createVercelMusicHandler({env:{MUSIC_ENABLED:'1'},runtimeFactory:async()=>({}),gatewayFactory:()=>({async handler(){throw Error('password SECRET signed URL');},async close(){closed++;}})}),res=response();
 await h(request('musicStream='+'a'.repeat(48)),res);assert.equal(closed,1);assert.deepEqual(JSON.parse(res.body),{error:'music_unavailable'});
});
test('build hook skips inactive deployments and pins Linux source hashes without new dependencies',async()=>{
 const result=await prepareMusicFfmpeg({env:{},fetchImpl:()=>{throw Error('must not download');}});assert.equal(result.skipped,true);
 const lock=JSON.parse(await readFile(new URL('../config/music-ffmpeg.json',import.meta.url),'utf8'));
 const source=new URL(lock.source);
 assert.equal(source.origin,'https://github.com');
 assert.match(source.pathname,/^\/FFmpeg-Builds\/FFmpeg-Builds\/releases\/download\/autobuild-\d{4}(?:-\d{2}){4}\/[^/]+-linux64-lgpl-[\d.]+\.tar\.xz$/);
 assert.equal(source.pathname.split('/').at(-1),lock.archiveName);
 assert.equal(lock.binaryMember,`${lock.archiveName.replace(/\.tar\.xz$/,'')}/bin/ffmpeg`);
 assert.match(lock.sha256,/^[a-f0-9]{64}$/);
});
test('Hobby routing reuses the existing API slot, preserves site rewrites and caps duration at 300s',async()=>{
 const config=JSON.parse(await readFile(new URL('../vercel.json',import.meta.url),'utf8'));
 assert.equal(config.functions['api/site.js'].maxDuration,300);assert.match(config.functions['api/site.js'].includeFiles,/music-ffmpeg/);
 assert.ok(config.rewrites.find(x=>x.source==='/music/stream/:musicStream.mp3'));assert.ok(config.rewrites.find(x=>x.source==='/api/donation'));assert.equal(config.rewrites.at(-1).destination,'/index.html');
 const source=await readFile(new URL('../api/site.js',import.meta.url),'utf8');assert.match(source,/scope.*music/);assert.match(source,/scope.*donation/);
 const migrator=await readFile(new URL('../lib/forum/migrate.js',import.meta.url),'utf8');assert.match(migrator,/MUSIC_SCHEMA_ENABLED/);
});
