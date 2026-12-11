import {MusicProviderError} from './zapi-provider.js';
import {createMusicRuntime} from './runtime.js';

export function createMusicHandler({runtime,env=process.env}={}){
 let pending;
 const get=()=>runtime?Promise.resolve(runtime):(pending??=createMusicRuntime({env}).catch(error=>{pending=null;throw error;}));
 return async(req,res)=>{
  res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','Content-Type, Cache-Control');res.setHeader('Access-Control-Allow-Methods','GET, POST, PUT, DELETE, OPTIONS');
  try{
   if(req.method==='OPTIONS'){res.statusCode=204;res.end();return;}
   if(env.MUSIC_ENABLED!=='1')throw new MusicProviderError('music_not_enabled',503);
   const url=new URL(req.url||'/', 'http://music.local');
   const token=url.searchParams.get('musicSession')||'',route=url.searchParams.get('musicPath')||'';
   const {catalog}=await get(),account=await catalog.session(token);
   if(req.method==='GET'){
    if(route==='music_client_files.json')return res.status(200).json(['catalog/bootstrap.json',[['catalog/pop.json'],['catalog/hiphop.json'],['catalog/rock.json'],['catalog/other.json'],['catalog/ukrainian.json']]]);
    const match=/^catalog\/(bootstrap|trends|new|pop|hiphop|rock|other|ukrainian)\.json$/.exec(route);
    if(match)return res.status(200).json(await catalog.list(match[1],Number(url.searchParams.get('page')||0)));
    if(route==='search.php'){
     // Compatibility with Music.js's filename-based JSON loading; search runs only once below.
     const text=String(url.searchParams.get('text')||'');if(text.length<2||text.length>100)throw new MusicProviderError('invalid_search',400);
     return res.status(200).json(['search-results.json?text='+encodeURIComponent(text)]);
    }
    if(route==='search-results.json')return res.status(200).json(await catalog.search(account,url.searchParams.get('text')));
    if(route==='playlists')return res.status(200).json(await catalog.playlists(account));
    if(route==='history.json')return res.status(200).json(await catalog.history(account));
    const saved=/^playlist\/(\d+)\.json$/.exec(route);if(saved)return res.status(200).json(await catalog.playlistTracks(account,saved[1]));
    const image=/^audio\/(.+)\.jpg$/.exec(route);
    if(image){
     const target=await catalog.image(image[1]);if(!target)throw new MusicProviderError('image_not_found',404);
     const imageUrl=new URL(target);if(imageUrl.protocol!=='https:'||!imageUrl.hostname.endsWith('.sndcdn.com'))throw new MusicProviderError('invalid_image_source');
     res.writeHead(302,{Location:imageUrl.href});res.end();return;
    }
   }
   if(['POST','PUT','DELETE'].includes(req.method)){
    if(!/^application\/json(?:;|$)/i.test(String(req.headers['content-type']||'')))throw new MusicProviderError('json_required',415);
    let body=req.body??{};if(typeof body==='string'){if(body.length>8000)throw new MusicProviderError('body_too_large',413);try{body=JSON.parse(body);}catch{throw new MusicProviderError('invalid_json',400);}}
    if(!body||Array.isArray(body)||typeof body!=='object'||JSON.stringify(body).length>8000)throw new MusicProviderError('invalid_body',400);
    await catalog.limit(account,'write',30);
    if(route==='playlists'&&req.method==='POST')return res.status(200).json({id:await catalog.playlist(account,body.name)});
    const list=/^playlists\/(\d+)$/.exec(route);
    if(list&&req.method==='DELETE'){await catalog.deletePlaylist(account,list[1]);return res.status(200).json({ok:true});}
    const item=/^playlists\/(\d+)\/tracks\/(\d+)$/.exec(route);
    if(item&&['PUT','DELETE'].includes(req.method)){await catalog.setPlaylistTrack(account,item[1],item[2],req.method==='DELETE');return res.status(200).json({ok:true});}
    if(route==='listen'&&req.method==='POST')return res.status(200).json({id:await catalog.startListen(account,body.trackId)});
    if(route==='progress'&&req.method==='POST'){await catalog.progress(account,body.listenId,body.seconds);return res.status(200).json({ok:true});}
   }
   throw new MusicProviderError('music_route_not_found',404);
  }catch(error){res.status(error instanceof MusicProviderError?error.status:503).json({error:error instanceof MusicProviderError?error.code:'music_unavailable'});}
 };
}
