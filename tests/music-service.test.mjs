import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMusicHandler} from '../lib/music/service.js';
import {MusicProviderError} from '../lib/music/zapi-provider.js';
const token='a'.repeat(64);
async function call(handler,path,method='GET',body){
 const response={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(v){this.body=v;return this;},end(){}};
 await handler({url:'/api/music?musicSession='+token+'&musicPath='+encodeURIComponent(path.split('?')[0])+(path.includes('?')?'&'+path.split('?')[1]:''),method,headers:body?{'content-type':'application/json'}:{},body},response);return response;
}
test('disabled API never queries DB or providers; unauthenticated API never returns music',async()=>{
 let calls=0;const runtime={catalog:{session:async()=>{calls++;throw new MusicProviderError('music_login_required',401);}}};
 const disabled=createMusicHandler({runtime,env:{}});assert.equal((await call(disabled,'music_client_files.json')).code,503);assert.equal(calls,0);
 const enabled=createMusicHandler({runtime,env:{MUSIC_ENABLED:'1'}});assert.equal((await call(enabled,'music_client_files.json')).code,401);assert.equal(calls,1);
});
test('legacy catalog/search filenames preserve existing Music.js JSON contract without duplicate paid search',async()=>{
 let searches=0;const catalog={session:async()=>7,list:async(kind,page)=>[{id:1,name:'Artist - Song',duration:163,category:[0,1],released:0,kind,page}],search:async(account,text)=>{assert.equal(account,7);assert.equal(text,'Song & Other');searches++;return [];}};
 const h=createMusicHandler({runtime:{catalog},env:{MUSIC_ENABLED:'1'}});
 const files=await call(h,'music_client_files.json');assert.equal(files.code,200);assert.equal(files.body[1].length,5);
 assert.equal((await call(h,'catalog/ukrainian.json')).body[0].kind,'ukrainian');
 assert.deepEqual((await call(h,'search.php?text=Song%20%26%20Other')).body,['search-results.json?text=Song%20%26%20Other']);assert.equal(searches,0);
 assert.deepEqual((await call(h,'search-results.json?text=Song%20%26%20Other')).body,[]);assert.equal(searches,1);
 assert.match(files.headers['Cache-Control'],/no-store/);
});
test('personal operations use the session account, never a body/query owner ID',async()=>{
 const calls=[];const catalog={session:async()=>7,limit:async(...x)=>calls.push(['limit',...x]),playlist:async(...x)=>{calls.push(['playlist',...x]);return 4;},setPlaylistTrack:async(...x)=>calls.push(['item',...x])};
 const h=createMusicHandler({runtime:{catalog},env:{MUSIC_ENABLED:'1'}});
 assert.equal((await call(h,'playlists','POST',{name:'Збережене',accountId:999})).body.id,4);
 await call(h,'playlists/4/tracks/12','PUT',{accountId:999});
 assert.deepEqual(calls.find(x=>x[0]==='playlist'),['playlist',7,'Збережене']);assert.deepEqual(calls.find(x=>x[0]==='item'),['item',7,'4','12',false]);
});
test('API errors do not reveal database secrets or signed provider URLs',async()=>{
 const h=createMusicHandler({runtime:{catalog:{session:async()=>{throw Error('password=SECRET SQL https://private.test?Signature=secret');}}},env:{MUSIC_ENABLED:'1'}});
 const result=await call(h,'music_client_files.json');assert.equal(result.code,503);assert.deepEqual(result.body,{error:'music_unavailable'});
});
