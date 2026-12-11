import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {rewriteHls,ffmpegArguments,createMusicGateway} from '../lib/music/gateway.js';
import {MusicProviderError} from '../lib/music/zapi-provider.js';
const base='https://playback.media-streaming.soundcloud.cloud/a/playlist.m3u8';
test('HLS proxy rewrites manifest/map/segment URLs and refuses keys, DRM and arbitrary hosts',()=>{
 const registered=[];const result=rewriteHls('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:10,\nseg.mp4\n#EXT-X-ENDLIST',base,url=>{registered.push(url);return 'http://127.0.0.1:9999/'+registered.length+'.mp4';});
 assert.equal(registered.length,2);assert.doesNotMatch(result,/soundcloud\.cloud/);assert.match(result,/127\.0\.0\.1/);
 for(const bad of ['#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"','#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="key"','#EXTM3U\nfile:///secret','#EXTM3U\nhttp://127.0.0.1/private','#EXTM3U\n#EXT-X-MAP:URI=http://evil.test/key'])assert.throws(()=>rewriteHls(bad,base,x=>x));
});
test('FFmpeg gets a loopback-only input with no shell, no file outputs and fixed MP3 encoding',()=>{
 const args=ffmpegArguments('http://127.0.0.1:1234/hls/test/0.m3u8');assert.equal(args.at(-1),'pipe:1');assert.ok(args.includes('libmp3lame'));assert.ok(args.includes('http,tcp,pipe'));assert.ok(!args.includes('crypto'));
 for(const url of ['file:///private','https://evil.test/a','http://localhost/a'])assert.throws(()=>ffmpegArguments(url));
});
async function withGateway(options,run){
 const gateway=createMusicGateway({ffmpegPath:'not-used-for-these-tests',...options}),server=createServer(gateway.handler);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{return await run('http://127.0.0.1:'+server.address().port,gateway);}finally{await gateway.close();await new Promise(r=>server.close(r));}
}
test('unauthorized tickets cannot resolve an audio URL or expose upstream error diagnostics',async()=>{
 let calls=0;await withGateway({authorize:async()=>{throw new MusicProviderError('invalid_stream_ticket',401);},resolve:async()=>{calls++;}},async url=>{
  const r=await fetch(url);assert.equal(r.status,401);assert.deepEqual(await r.json(),{error:'invalid_stream_ticket'});
 });assert.equal(calls,0);
});
test('HEAD validates the capability without spending an audio API credit',async()=>{
 let calls=0;await withGateway({authorize:async()=>({durationMs:100000}),resolve:async()=>{calls++;}},async url=>{
  const r=await fetch(url,{method:'HEAD'});assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'audio/mpeg');assert.equal(await r.text(),'');
 });assert.equal(calls,0);
});
test('progressive MP3 preserves the original source via a private no-store redirect',async()=>{
 await withGateway({authorize:async()=>({durationMs:100000}),resolve:async()=>({format:'progressive',expiresAt:Date.now()+60000,audioUrl:'https://cf-media.sndcdn.com/public.mp3?Expires=1797009999'})},async url=>{
  const r=await fetch(url,{redirect:'manual'});assert.equal(r.status,302);assert.match(r.headers.get('location'),/^https:\/\/cf-media\.sndcdn\.com/);assert.match(r.headers.get('cache-control'),/no-store/);
 });
});
test('Vercel acknowledges an authorized request before slow source lookup and forwards MP3 bytes unchanged',async()=>{
 let release,received=0;const pending=new Promise(r=>release=r);
 await withGateway({earlyHeaders:true,authorize:async()=>({durationMs:100000}),resolve:async()=>{await pending;return {format:'progressive',expiresAt:Date.now()+60000,audioUrl:'https://cf-media.sndcdn.com/a.mp3'};},fetchImpl:async()=>{received++;return new Response(Buffer.from('ID3-permitted-source-bytes'));}},async url=>{
  const res=await fetch(url,{signal:AbortSignal.timeout(3000)});assert.equal(res.status,200);assert.equal(res.headers.get('content-type'),'audio/mpeg');assert.equal(received,0);
  release();assert.equal(await res.text(),'ID3-permitted-source-bytes');assert.equal(received,1);
 });
});
test('early acknowledgement still denies invalid tickets before provider access',async()=>{
 let calls=0;await withGateway({earlyHeaders:true,authorize:async()=>{throw new MusicProviderError('invalid_stream_ticket',401);},resolve:async()=>{calls++;}},async url=>{const res=await fetch(url);assert.equal(res.status,401);assert.equal((await res.json()).error,'invalid_stream_ticket');});assert.equal(calls,0);
});
test('expired source links and arbitrary Range requests fail before any transcoder starts',async()=>{
 let calls=0;await withGateway({authorize:async()=>({durationMs:100000}),resolve:async()=>{calls++;return {format:'progressive',expiresAt:Date.now()-1,audioUrl:'https://cf-media.sndcdn.com/a.mp3'};}},async url=>{
  const r=await fetch(url);assert.equal(r.status,410);assert.equal((await r.json()).error,'audio_link_expired');
  const range=await fetch(url,{headers:{Range:'bytes=10-20'}});assert.equal(range.status,416);
 });assert.equal(calls,1);
});
test('encrypted HLS is rejected before FFmpeg can retrieve a key',async()=>{
 let fetched=0;await withGateway({authorize:async()=>({durationMs:100000}),resolve:async()=>({format:'hls',expiresAt:Date.now()+60000,audioUrl:base}),fetchImpl:async()=>{fetched++;return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"');}},async url=>{
  const r=await fetch(url);assert.equal(r.status,415);assert.equal((await r.json()).error,'encrypted_hls_rejected');
 });assert.equal(fetched,1);
});
test('stream slots are bounded while resolving and released on failure',async()=>{
 let release;const pending=new Promise(r=>release=r);
 await withGateway({maxStreams:1,authorize:async()=>({durationMs:100000}),resolve:async()=>{await pending;throw new MusicProviderError('synthetic_source_failure');}},async(url,gateway)=>{
  const first=fetch(url);for(let n=0;n<100&&gateway.active!==1;n++)await new Promise(r=>setTimeout(r,2));
  const second=await fetch(url);assert.equal(second.status,503);release();assert.equal((await first).status,502);assert.equal(gateway.active,0);
 });
});
