// Adapter for the existing United Music Vue component; no DOM, layout or sound-engine changes.
const sessions=new WeakMap();
let failureHook=false;
const lastFailure=new Map();
export function configureUnitedMusic(vm){
 if(vm.openParams?.[2]!==1)return;
 vm.unitedMusic=true;
 const state={generation:0,request:null,debounce:null,clock:null};sessions.set(vm,state);
 vm.params.serverUnixTime=Math.floor(Date.now()/1000);
 state.clock=setInterval(()=>{vm.params.serverUnixTime=Math.floor(Date.now()/1000);vm.updateTrackTime();},1000);
 vm.categories.splice(2,0,{name:'Українська музика',title:'Українська музика',background:'pop.png',genreType:4,isRedaction:true,style:{color:'blue'}});
 vm.sidebar.push({title:'Мій плейлист',icon:'music.svg'},{title:'Історія',icon:'music.svg'});
 if(!failureHook&&typeof engine!=='undefined'&&typeof engine.on==='function'){
  failureHook=true;
  engine.on('OnSoundLoadFailed',(channel)=>{
   if(!Number.isInteger(channel)||channel<1||channel>20000)return;
   const now=Date.now();if(now-(lastFailure.get(channel)||0)<15000)return;
   if(lastFailure.size>128)lastFailure.clear();lastFailure.set(channel,now);
   // The server verifies current vehicle/source membership and per-player limits.
   sendClientEvent(gm.EVENT_EXECUTE_PUBLIC,'MUSIC_OnClientSendData',8,'',channel===18772?0:channel,0);
  });
 }
}
function endpoint(vm,path){
 // Cohtml builds differ in URL constructor support; the server supplies an absolute base.
 const base=String(vm.BASE_MUSIC_URL||'');
 if(!/^https?:\/\/[^\s"'<>]+\/$/.test(base)||/^[/\\]|^[a-z]+:/i.test(path))throw Error('Invalid music base');
 return base+path;
}
export function requestUnitedMusic(vm,path,{method='GET',body}={}){
 return new Promise((resolve,reject)=>{
  const xhr=new XMLHttpRequest();xhr.open(method,endpoint(vm,path),true);xhr.timeout=path.startsWith('search-results.json')?25000:15000;
  xhr.setRequestHeader('Cache-Control','no-store');
  if(body!==undefined)xhr.setRequestHeader('Content-Type','application/json');
  xhr.onload=()=>{
   let result;try{result=JSON.parse(xhr.responseText);}catch{return reject(Error('music_invalid_response'));}
   xhr.status>=200&&xhr.status<300?resolve(result):reject(Error(result?.error||'music_request_failed'));
  };
  xhr.onerror=()=>reject(Error('music_network_error'));xhr.ontimeout=()=>reject(Error('music_timeout'));
  xhr.send(body===undefined?null:JSON.stringify(body));
 });
}
function merge(vm,items){
 if(!Array.isArray(items))throw Error('music_invalid_tracks');
 const map=new Map(vm.trackList.filter(x=>x.id>0).map(x=>[x.id,x]));
 for(const row of items){
  if(!Number.isInteger(row.id)||row.id===0||(row.id<0&&row.playable!==false)||typeof row.name!=='string'||!Number.isFinite(row.duration)||!Array.isArray(row.category))continue;
  map.set(row.id,row);
 }
 vm.trackList=[...map.values()];return items.filter(x=>map.has(x.id)).map(x=>x.id);
}
export function showUnitedSongs(vm){
 const state=sessions.get(vm);clearTimeout(state.debounce);
 vm.page=1;vm.currentWindow=vm.windowType.SEARCH;vm.inputTrackName='';
 return load(vm,'catalog/bootstrap.json');
}
export function unitedActionLabel(vm){
 return vm.unitedMusic&&vm.trackList.find(x=>x.id===vm.modal.trackID)?.playable===false?'Відкрити SoundCloud':vm.params.isVisitor?'Замовити пісню':'Увімкнути пісню';
}
export function openUnitedSearchOnly(vm){
 if(!vm.unitedMusic||vm.trackList.find(x=>x.id===vm.modal.trackID)?.playable!==false)return false;
 openUnitedSource(vm,vm.modal.trackID);vm.closeModal();return true;
}
async function load(vm,path){
 const state=sessions.get(vm),generation=++state.generation;vm.serverGetResponse=false;vm.searchList=[];vm.unitedError='';
 try{
  const items=await requestUnitedMusic(vm,path);
  if(generation!==state.generation)return;
  vm.searchList=merge(vm,items);
 }catch(error){
  if(generation===state.generation){vm.searchList=[];vm.unitedError=/session|login/.test(error.message)?'Сесія завершилась. Закрийте та відкрийте плеєр.':/budget|quota/.test(error.message)?'Вичерпано ліміт запитів музики.':'Не вдалося завантажити пісні. Спробуйте ще раз.';}
 }finally{if(generation===state.generation)vm.serverGetResponse=true;}
}
export function selectUnitedCategory(vm,index,redirect=false){
 const state=sessions.get(vm);clearTimeout(state.debounce);
 const category=vm.categories[index];if(!category)return;
 vm.currentWindowExtra=index;vm.currentWindow=vm.windowType.CATEGORY;if(redirect)vm.page=1;
 const kind=index===0?'trends':index===1?'new':({0:'pop',1:'hiphop',2:'rock',3:'other',4:'ukrainian'})[category.genreType];
 if(kind)return load(vm,'catalog/'+kind+'.json');
}
export function searchUnitedMusic(vm,fromServer=false){
 const state=sessions.get(vm);clearTimeout(state.debounce);
 if(fromServer)return;
 vm.page=1;vm.currentWindow=vm.windowType.SEARCH;
 const query=vm.inputTrackName.trim();
 ++state.generation;vm.searchList=[];
 if(query.length<2){return load(vm,'catalog/bootstrap.json');}
 vm.serverGetResponse=false;
 state.debounce=setTimeout(()=>load(vm,'search-results.json?text='+encodeURIComponent(query)),800);
}
export async function personalUnitedPage(vm,page){
 const state=sessions.get(vm);clearTimeout(state.debounce);++state.generation;
 vm.page=page;vm.currentWindow=vm.windowType.SEARCH;vm.searchList=[];vm.serverGetResponse=false;
 if(page===3)return load(vm,'history.json');
 const generation=state.generation;
 try{
  const lists=await requestUnitedMusic(vm,'playlists');
  if(generation!==state.generation)return;
  const own=lists.find(x=>x.name==='Збережене');
  if(own)return load(vm,'playlist/'+own.id+'.json');
 }catch{ /* Retain the existing empty-list view on API/session errors. */ }
 if(generation===state.generation)vm.serverGetResponse=true;
}
export function unitedTrackIcon(vm,value,queue=false,index=-1){
 const name=queue?vm.params.queue[index]?.name:vm.trackList.find(x=>x.id===(typeof value==='object'?value.id:value))?.name;
 return name?endpoint(vm,'audio/'+encodeURIComponent(name)+'.jpg'):'@/assets/images/music/default.svg';
}
export function disposeUnitedMusic(vm){
 const state=sessions.get(vm);if(!state)return;clearTimeout(state.debounce);clearInterval(state.clock);++state.generation;sessions.delete(vm);
}
export async function saveUnitedTrack(vm,trackId){
 try{
  const lists=await requestUnitedMusic(vm,'playlists');
  const playlist=lists.find(x=>x.name==='Збережене')||await requestUnitedMusic(vm,'playlists',{method:'POST',body:{name:'Збережене'}});
  await requestUnitedMusic(vm,`playlists/${playlist.id}/tracks/${trackId}`,{method:'PUT',body:{}});
 }catch{ /* Queue playback remains available even when saving a personal list fails. */ }
}
export function unitedDisplayName(vm,name){
 if(!vm.unitedMusic)return name;
 const split=name.indexOf(' - ');return split<0?name:name.slice(0,split)+' · SoundCloud'+name.slice(split);
}
export function openUnitedSource(vm,value){
 if(!vm.unitedMusic)return;
 const row=vm.trackList.find(x=>x.id===(typeof value==='object'?value.id:value));
 if(row&&/^https:\/\/soundcloud\.com\/[^\s]+$/.test(row.source||'')&&typeof window.openLink==='function')window.openLink(row.source);
}
