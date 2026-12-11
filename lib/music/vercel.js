import {timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createMusicRuntime} from './runtime.js';
import {createMusicHandler} from './service.js';
import {createMusicGateway} from './gateway.js';
import {MusicProviderError,ZapiProvider} from './zapi-provider.js';
import {importMusicCatalog} from './importer.js';

const equal=(a,b)=>{const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y);};
const bundledFfmpeg=fileURLToPath(new URL('../../vendor/music-ffmpeg/ffmpeg',import.meta.url));
export function createVercelMusicHandler({env=process.env,runtimeFactory=createMusicRuntime,gatewayFactory=createMusicGateway,importer=importMusicCatalog,probeFactory,now=Date.now}={}){
 let runtimePromise;
 const runtime=()=>runtimePromise??=runtimeFactory({env}).catch(error=>{runtimePromise=null;throw error;});
 return async(request,response)=>{
  response.setHeader('Cache-Control','private, no-store');response.setHeader('Referrer-Policy','no-referrer');
  response.setHeader('X-Content-Type-Options','nosniff');
  let gateway,deadline;
  try{
   const url=new URL(request.url||'/','https://music.local');
   const probe=url.searchParams.has('musicProbe');
   const stream=url.searchParams.get('musicStream');
   if(probe){
    const expires=Number(env.MUSIC_PROBE_EXPIRES_AT);
    if(env.VERCEL_ENV==='production'||env.MUSIC_PROBE_ENABLED!=='1'||!Number.isFinite(expires)||now()>=expires||expires-now()>3600000||
      !/^[a-f0-9]{48,64}$/.test(env.MUSIC_PROBE_TOKEN||'')||!equal(url.searchParams.get('musicProbe'),env.MUSIC_PROBE_TOKEN)){
      throw new MusicProviderError('music_probe_unavailable',404);
    }
   }else if(env.MUSIC_ENABLED!=='1')throw new MusicProviderError('music_not_enabled',503);
   if(url.searchParams.get('musicImport')==='1'){
    if(request.method!=='GET')throw new MusicProviderError('method_not_allowed',405);
    if(probe||env.MUSIC_ENABLED!=='1'||env.MUSIC_IMPORT_ENABLED!=='1'||String(env.CRON_SECRET||'').length<32||
      !equal(request.headers.authorization,'Bearer '+env.CRON_SECRET))throw new MusicProviderError('import_not_authorized',401);
    const instance=await runtime();const report=await importer(instance.catalog,{limit:5});response.statusCode=200;
    response.setHeader('Content-Type','application/json');response.end(JSON.stringify(report));return;
   }
   if(!probe&&!stream){const instance=await runtime();return createMusicHandler({runtime:instance,env})(request,response);}
   if(!['GET','HEAD'].includes(request.method))throw new MusicProviderError('method_not_allowed',405);
   let authorize,resolve;
   if(probe){
    // Diagnostic endpoint is short-lived, one fixed CC-BY track, and never exposes a general proxy.
    const calls=[];let reservations=0;
    const provider=probeFactory?probeFactory():new ZapiProvider({apiKey:env.ZPI_API_KEY,ledger:{
     async reserve(ticket){if(++reservations>2)throw new MusicProviderError('music_probe_budget',429);return ticket;},
     async settle(ticket,result){calls.push({operation:ticket.operation,httpStatus:result.httpStatus,cost:result.cost});}
    }});
    authorize=async()=>({external_id:'993481291',durationMs:162900});
    resolve=async grant=>{
     const metadata=await provider.metadata(grant.external_id);
     if(metadata.licence!=='cc-by'||metadata.previewOnly||metadata.streamable===false)throw new MusicProviderError('probe_track_not_permitted',410);
     return provider.audio(grant.external_id,{format:'auto',metadata});
    };
   }else{
    if(!/^[a-f0-9]{48}$/.test(stream||''))throw new MusicProviderError('invalid_stream_ticket',401);
    const instance=await runtime();
    authorize=()=>instance.catalog.ticket(stream);
    resolve=async grant=>{
     const provider=instance.providers.get(grant.provider),metadata=await provider.metadata(grant.external_id);
     return provider.audio(grant.external_id,{format:'auto',metadata,maxCacheSeconds:Number(grant.stream_cache_seconds||0)});
    };
   }
   gateway=gatewayFactory({authorize,resolve,ffmpegPath:env.FFMPEG_PATH||bundledFfmpeg,maxStreams:1,maxSeconds:270,earlyHeaders:true});
   // Reserve time below Hobby's 300-second ceiling for provider requests and process cleanup.
   deadline=setTimeout(()=>{response.destroy();void gateway.close();},280000);deadline.unref();
   await gateway.handler(request,response);
  }catch(error){
   if(!response.headersSent){response.statusCode=error instanceof MusicProviderError?error.status:503;response.setHeader('Content-Type','application/json');response.end(JSON.stringify({error:error instanceof MusicProviderError?error.code:'music_unavailable'}));}
   else if(!response.destroyed)response.destroy();
  }finally{if(deadline)clearTimeout(deadline);if(gateway)await gateway.close();}
 };
}
export const handleVercelMusic=createVercelMusicHandler();
