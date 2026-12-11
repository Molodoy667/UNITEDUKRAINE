import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ZapiProvider, MusicProviderRegistry, MusicProviderError, audioDeadline, normalizeTrack, soundcloudReference } from '../lib/music/zapi-provider.js';
import { MysqlMusicCreditLedger } from '../lib/music/credit-ledger.js';

const fakeKey='zpi_synthetic_test_only_never_live';
const row={trackId:123,title:'Track',artist:{name:'Creator'},url:'https://soundcloud.com/creator/track',durationMs:120000};
const wrap=data=>new Response(JSON.stringify({project:'music:soundcloud',data,timestamp:new Date(0).toISOString()}),{status:200,headers:{'X-Zap-Cost':'1'}});
function fixture(fetchImpl, now=()=>1000000) {
  const ledger={reservations:[],settlements:[],async reserve(value){this.reservations.push(value);return value;},async settle(...value){this.settlements.push(value);}};
  return {provider:new ZapiProvider({apiKey:fakeKey,ledger,fetchImpl,now}),ledger};
}
const audio=expires=>({audioUrl:`https://cf-media.sndcdn.com/track.mp3?Expires=${expires}`,format:'progressive',mimeType:'audio/mpeg',durationMs:120000});

test('provider accepts the actual data envelope, deduplicates source IDs and does not guess missing genre/language',async()=>{
  const {provider,ledger}=fixture(async(url,init)=>{
    assert.equal(url.origin,'https://api.zapi.ink');assert.equal(url.pathname,'/v1/music:soundcloud/search');
    assert.equal(url.searchParams.get('q'),'Example Query');assert.equal(init.headers['x-api-key'],fakeKey);assert.equal(init.redirect,'error');
    return wrap({items:[row,row],hasMore:true});
  });
  const result=await provider.search(' Example   Query ');
  assert.equal(result.items.length,1);assert.equal(result.items[0].genre,null);assert.equal(result.items[0].language,null);
  assert.deepEqual(result.items[0].attribution,{source:'SoundCloud',creator:'Creator',url:row.url});
  assert.equal(ledger.reservations.length,1);assert.equal(ledger.settlements[0][1].cost,1);
  assert.doesNotMatch(JSON.stringify(result),/zpi_|audioUrl|Signature/);
});
test('concurrent identical searches share one paid call; later calls are not persistently cached',async()=>{
  let count=0;const {provider}=fixture(async()=>{count++;await new Promise(r=>setTimeout(r,5));return wrap({items:[row]});});
  await Promise.all(Array.from({length:10},()=>provider.search('Example')));assert.equal(count,1);
  await provider.search('Example');assert.equal(count,2);
});
test('invalid search and references cannot consume credits or become arbitrary backend fetch URLs',async()=>{
  const {provider,ledger}=fixture(()=>{throw Error('must not fetch');});
  for(const query of ['a','x'.repeat(101),'ok\u0000'])assert.throws(()=>provider.search(query),/invalid_search/);
  for(const reference of ['http://127.0.0.1/a','https://soundcloud.com.evil.test/a/b','https://soundcloud.com/a/b?url=http://localhost','https://user:pass@soundcloud.com/a/b'])assert.throws(()=>soundcloudReference(reference));
  assert.equal(ledger.reservations.length,0);
});
test('404 format failure is charged and distinguishes HLS-only tracks without retrying',async()=>{
  let requests=0;const {provider,ledger}=fixture(async()=>{requests++;return new Response(JSON.stringify({content:{context:{available:'hls/audio/mp4'}}}),{status:404,headers:{'X-Zap-Cost':'1'}});});
  await assert.rejects(provider.audio('123'),e=>e.code==='native_format_unavailable');
  assert.equal(requests,1);assert.equal(ledger.settlements[0][1].httpStatus,404);assert.equal(ledger.settlements[0][1].cost,1);
});
test('429 respects a retry delay, makes no automatic paid retry, and refunds documented free 5xx only',async()=>{
  const f=fixture(async()=>new Response(JSON.stringify({content:{code:'rate_limit'}}),{status:429,headers:{'Retry-After':'37','X-Zap-Cost':'0'}}));
  await assert.rejects(f.provider.search('hello'),e=>e.code==='provider_rate_limited'&&e.details.retryAfterSeconds===37);
  assert.equal(f.ledger.settlements[0][1].cost,0);
  const g=fixture(async()=>new Response('{}',{status:503}));await assert.rejects(g.provider.search('hello'));
  assert.equal(g.ledger.settlements[0][1].cost,0);assert.equal(g.ledger.settlements[0][1].uncertain,false);
});
test('transport failures retain an uncertain charge and reveal neither key nor upstream secrets',async()=>{
  const {provider,ledger}=fixture(async()=>{throw Error(fakeKey+' private-header');});
  await assert.rejects(provider.search('hello'),e=>e.code==='provider_transport_uncertain'&&!e.message.includes(fakeKey));
  assert.equal(ledger.settlements[0][1].cost,1);assert.equal(ledger.settlements[0][1].uncertain,true);
});
test('malformed/oversized responses still settle credit reservations',async()=>{
  for(const response of [new Response('not json'),new Response('{}',{headers:{'Content-Length':'2000001'}}),new Response(' '.repeat(2000001))]){
    const {provider,ledger}=fixture(async()=>response);await assert.rejects(provider.search('hello'));assert.equal(ledger.settlements.length,1);
  }
});
test('signed deadline uses the earliest of both signatures and never invents missing TTL',()=>{
  const policy=Buffer.from(JSON.stringify({Statement:[{Condition:{DateLessThan:{'AWS:EpochTime':1600}}}]})).toString('base64').replaceAll('+','-').replaceAll('=','_').replaceAll('/','~');
  assert.equal(audioDeadline('https://playback.media-streaming.soundcloud.cloud/a?expires=1797004000&Policy='+policy),1600000);
  assert.equal(audioDeadline('https://cf-media.sndcdn.com/a'),null);
  assert.throws(()=>audioDeadline('https://127.0.0.1/a'));
});
test('URL leases require explicit permission, expire safely, and are cleared when a session ends',async()=>{
  let time=1000000,count=0;const {provider}=fixture(async()=>{count++;return wrap(audio(1797004000));},()=>time);
  await provider.audio('123');await provider.audio('123');assert.equal(count,2);
  await provider.audio('123',{maxCacheSeconds:30});await provider.audio('123',{maxCacheSeconds:30});assert.equal(count,3);
  time+=31000;await provider.audio('123',{maxCacheSeconds:30});assert.equal(count,4);
  provider.clearSessionCache();await provider.audio('123',{maxCacheSeconds:30});assert.equal(count,5);
  await provider.audio('123',{maxCacheSeconds:0});assert.equal(count,6);
});
test('unknown expiry disables URL caching; expired links and wrong formats are rejected',async()=>{
  let count=0;const f=fixture(async()=>{count++;return wrap({...audio(1797004000),audioUrl:'https://cf-media.sndcdn.com/a.mp3'});});
  await f.provider.audio('123',{maxCacheSeconds:300});await f.provider.audio('123',{maxCacheSeconds:300});assert.equal(count,2);
  const g=fixture(async()=>wrap(audio(1000000000)),()=>2000000000000);await assert.rejects(g.provider.audio('123'),e=>e.code==='audio_link_expired');
  const h=fixture(async()=>wrap({...audio(1797004000),format:'hls'}));await assert.rejects(h.provider.audio('123'),e=>e.code==='native_format_unavailable');
});
test('preview, disabled and known HLS-only tracks are rejected before another credit is spent',async()=>{
  const {provider,ledger}=fixture(()=>{throw Error('unexpected request');});
  for(const metadata of [{previewOnly:true},{streamable:false},{hasProgressive:false}])await assert.rejects(provider.audio('123',{metadata}));
  assert.equal(ledger.reservations.length,0);
  assert.equal(normalizeTrack({...row,durationMs:30000,fullDurationMs:120000}).previewOnly,true);
});
test('quota queries are free and do not reserve endpoint credits',async()=>{
  const {provider,ledger}=fixture(async url=>{assert.equal(url.pathname,'/v1/usage');return wrap({quota:{remaining:500}});});
  assert.equal((await provider.usage()).quota.remaining,500);assert.equal(ledger.reservations.length,0);
});
test('provider registry is extensible and refuses accidental replacement',()=>{
  const {provider}=fixture(()=>{});const registry=new MusicProviderRegistry().register(provider);
  assert.equal(registry.get('zapi-soundcloud'),provider);assert.throws(()=>registry.register(provider));assert.throws(()=>registry.get('unknown'));
  assert.throws(()=>new ZapiProvider({apiKey:fakeKey}));assert.throws(()=>new MysqlMusicCreditLedger({},{dailyBudget:10}));
});
test('schema and ledger never store song metadata, URL leases or credentials',async()=>{
  const source=await readFile(new URL('../migrations/018_music_api_ledger.sql',import.meta.url),'utf8');
  assert.match(source,/music_api_budget/);assert.match(source,/music_api_calls/);
  assert.doesNotMatch(source,/api_key|audio_url|title|artist|image|password/i);
});
