import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {MusicProviderError, trustedAudioUrl} from './zapi-provider.js';

export function rewriteHls(source, parentUrl, register) {
  if (!source.startsWith('#EXTM3U') || source.length > 1_000_000) throw new MusicProviderError('invalid_hls');
  return source.split(/\r?\n/).map(line => {
    const value=line.trim();
    if(/URI=(?!")/.test(value))throw new MusicProviderError('invalid_hls_uri');
    // Refuse encryption/DRM, including ordinary encrypted HLS; no key retrieval or decryption.
    if (/^#EXT-X-(?:KEY|SESSION-KEY):/i.test(value) && !/^#EXT-X-KEY:METHOD=NONE\s*$/i.test(value)) throw new MusicProviderError('encrypted_hls_rejected',415);
    if (value.startsWith('#')) return line.replace(/URI="([^"]+)"/g,(_,uri)=>`URI="${register(trustedAudioUrl(new URL(uri,parentUrl).href).href)}"`);
    return value ? register(trustedAudioUrl(new URL(value,parentUrl).href).href) : '';
  }).join('\n');
}

async function limitedText(response,limit=1_000_000){
 const reader=response.body.getReader(),parts=[];let size=0;
 try{for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();throw new MusicProviderError('manifest_too_large');}parts.push(value);}}finally{reader.releaseLock();}
 return Buffer.concat(parts).toString('utf8');
}

export function ffmpegArguments(input) {
  const url=new URL(input);
  if(url.hostname!=='127.0.0.1'||url.protocol!=='http:')throw new MusicProviderError('invalid_gateway_input');
  return ['-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','http,tcp,pipe',
    '-allowed_extensions','ALL','-i',input,'-map','0:a:0','-vn','-sn','-dn',
    '-c:a','libmp3lame','-b:a','128k','-ar','44100','-ac','2','-f','mp3','-write_xing','0','pipe:1'];
}

export function createMusicGateway({authorize,resolve,ffmpegPath,fetchImpl=globalThis.fetch,maxStreams=8,maxSeconds=7200,earlyHeaders=false,onDiagnostic=()=>{}}={}) {
  if(typeof authorize!=='function'||typeof resolve!=='function'||!ffmpegPath)throw new MusicProviderError('gateway_unconfigured',503);
  if(!Number.isInteger(maxStreams)||maxStreams<1||maxStreams>128||!Number.isInteger(maxSeconds)||maxSeconds<1||maxSeconds>7200)throw new MusicProviderError('invalid_gateway_limits',503);
  const sessions=new Map();let active=0,closing=false;
  const local=createServer(async(req,res)=>{
    const match=/^\/hls\/([a-f0-9]{48})\/(\d+)\.(?:m3u8|mp4|m4s|ts|aac|mp3)$/.exec(req.url||'');
    const session=match&&sessions.get(match[1]),entry=session?.urls[Number(match?.[2])];
    if(!session||!entry||session.controller.signal.aborted){res.writeHead(404);res.end();return;}
    try {
      const range=req.headers.range;
      if(range&&!/^bytes=\d+-\d*$/.test(range))throw new MusicProviderError('invalid_range',416);
      const headers=range?{Range:range}:{};
      // Redirects are refused so an upstream response cannot send FFmpeg to another host.
      const upstream=await fetchImpl(entry,{redirect:'error',headers,signal:AbortSignal.any([session.controller.signal,AbortSignal.timeout(30_000)])});
      if(!upstream.ok)throw new MusicProviderError('upstream_audio_unavailable',upstream.status===403?410:502);
      res.setHeader('Cache-Control','no-store');
      const mime=upstream.headers.get('content-type')||'';
      onDiagnostic({event:'upstream_response',status:upstream.status,mime,index:Number(match[2])});
      if(/mpegurl/i.test(mime)||new URL(entry).pathname.endsWith('.m3u8')){
        const body=rewriteHls(await limitedText(upstream),entry,url=>session.register(url));
        res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'});res.end(body);
      }else{
        const length=Number(upstream.headers.get('content-length'));
        if(length>32_000_000)throw new MusicProviderError('audio_segment_too_large');
        const out={'Content-Type':mime||'application/octet-stream'};
        if(upstream.headers.get('content-range'))out['Content-Range']=upstream.headers.get('content-range');
        let received=0;const bound=new Transform({transform(chunk,encoding,done){received+=chunk.length;done(received>32_000_000?new MusicProviderError('audio_segment_too_large'):null,chunk);}});
        res.writeHead(upstream.status,out);await pipeline(Readable.fromWeb(upstream.body),bound,res);
      }
    }catch(error){onDiagnostic({event:'upstream_failure',code:error.code||error.name,status:error.status||null});if(!res.headersSent)res.writeHead(error.status||502);res.end();}
  });
  const ready=new Promise((resolve,reject)=>{local.once('error',reject);local.listen(0,'127.0.0.1',resolve);});
  const handler=async(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');
    let child,session,started=false,timer,diagnostic='';
    const clientAbort=new AbortController(),abortClient=()=>clientAbort.abort();
    req.once('aborted',abortClient);res.once('close',abortClient);
    try {
      if(!['GET','HEAD'].includes(req.method)){res.setHeader('Allow','GET, HEAD');throw new MusicProviderError('method_not_allowed',405);}
      if(closing)throw new MusicProviderError('gateway_closing',503);
      const grant=await authorize(req);
      if(req.method==='HEAD'){res.writeHead(200,{'Content-Type':'audio/mpeg','Accept-Ranges':'none'});res.end();return;}
      if(active>=maxStreams)throw new MusicProviderError('gateway_busy',503);
      if(req.headers.range && !/^bytes=0-$/.test(req.headers.range))throw new MusicProviderError('seek_not_supported',416);
      ++active;started=true;
      // BASS waits only five seconds for HTTP headers. Acknowledge a valid ticket
      // before paid provider/DB work; send no synthetic audio or cached bytes.
      if(earlyHeaders){res.writeHead(200,{'Content-Type':'audio/mpeg','Accept-Ranges':'none'});res.flushHeaders();}
      const audio=await resolve(grant);
      if(clientAbort.signal.aborted)throw new MusicProviderError('client_disconnected',499);
      if(closing)throw new MusicProviderError('gateway_closing',503);
      if(audio.expiresAt!==null && audio.expiresAt<=Date.now()+15_000)throw new MusicProviderError('audio_link_expired',410);
      trustedAudioUrl(audio.audioUrl);
      if(audio.format==='progressive'){
        if(!earlyHeaders){res.writeHead(302,{'Location':audio.audioUrl});res.end();return;}
        // Headers are already sent: forward permitted MP3 bytes without alteration.
        const upstream=await fetchImpl(audio.audioUrl,{redirect:'error',signal:AbortSignal.any([clientAbort.signal,AbortSignal.timeout(maxSeconds*1000)])});
        if(!upstream.ok)throw new MusicProviderError('upstream_audio_unavailable',410);
        if(Number(upstream.headers.get('content-length'))>300_000_000)throw new MusicProviderError('audio_too_large');
        let received=0;const bound=new Transform({transform(chunk,encoding,done){received+=chunk.length;done(received>300_000_000?new MusicProviderError('audio_too_large'):null,chunk);}});
        await pipeline(Readable.fromWeb(upstream.body),bound,res);return;
      }
      if(audio.format!=='hls')throw new MusicProviderError('unsupported_stream_format',415);
      await ready;
      const nonce=randomBytes(24).toString('hex'),controller=new AbortController();
      session={controller,urls:[],index:new Map(),register(url,playlist=false){
        if(!this.index.has(url)){if(this.urls.length>=10000)throw new MusicProviderError('hls_too_large');this.index.set(url,this.urls.length);this.urls.push(url);}
        const suffix=playlist?'m3u8':/\.(m3u8|mp4|m4s|ts|aac|mp3)$/i.exec(new URL(url).pathname)?.[1]||'mp4';
        return `http://127.0.0.1:${local.address().port}/hls/${nonce}/${this.index.get(url)}.${suffix}`;
      }};
      sessions.set(nonce,session);session.nonce=nonce;
      const input=session.register(audio.audioUrl,true);
      // Validate the manifest, including encryption tags, before spawning the decoder.
      const probe=await fetchImpl(audio.audioUrl,{redirect:'error',signal:AbortSignal.any([clientAbort.signal,AbortSignal.timeout(20_000)])});
      if(!probe.ok)throw new MusicProviderError('upstream_audio_unavailable',410);
      const source=await limitedText(probe);rewriteHls(source,audio.audioUrl,url=>session.register(url));
      const childEnv=Object.fromEntries(['PATH','SystemRoot','WINDIR','LANG','SSL_CERT_FILE','SSL_CERT_DIR'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
      child=spawn(ffmpegPath,ffmpegArguments(input),{windowsHide:true,env:childEnv,stdio:['ignore','pipe','pipe']});
      // FFmpeg diagnostics can contain signed source URLs. Discard them; log only exit codes.
      child.stderr.on('data',chunk=>{diagnostic=(diagnostic+chunk.toString()).slice(-10000);});
      const stopped=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
      stopped.catch(()=>{});
      const close=()=>{controller.abort();if(child&&child.exitCode===null)child.kill();};
      session.close=close;
      req.once('aborted',close);res.once('close',close);
      timer=setTimeout(close,Math.min(maxSeconds,Math.ceil(Number(grant.durationMs||0)/1000)+120||maxSeconds)*1000);timer.unref();
      await new Promise((resolve,reject)=>{
        child.stdout.once('readable',resolve);child.once('error',reject);
        child.once('exit',code=>{if(!child.stdout.readableLength)reject(new MusicProviderError('transcode_failed'));});
      });
      const first=child.stdout.read();if(!first)throw new MusicProviderError('transcode_failed');
      if(!res.headersSent)res.writeHead(200,{'Content-Type':'audio/mpeg','Accept-Ranges':'none'});res.write(first);
      await pipeline(child.stdout,res);
      const result=await stopped;
      onDiagnostic({event:'transcoder_exit',code:result.code,signal:result.signal});
      if(result.code!==0&&!res.destroyed)res.destroy();
    }catch(error){
      onDiagnostic({event:'gateway_failure',code:error.code||error.name,
        reason:typeof diagnostic==='string'?['Unknown encoder','Invalid data','Protocol not found','Server returned','HTTP error','Error opening','Invalid argument'].filter(x=>diagnostic.includes(x)):[],
        detail:diagnostic.replace(/https?:\/\/[^\s"'\]]+/g,'[url]').replace(/(?:Policy|Signature|Key-Pair-Id|expires)=[^\s&]+/gi,'[signed]').slice(-1800)});
      if(!res.headersSent){res.statusCode=error instanceof MusicProviderError?error.status:502;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({error:error instanceof MusicProviderError?error.code:'gateway_unavailable'}));}
      else res.destroy();
    }finally{
      req.off('aborted',abortClient);res.off('close',abortClient);clientAbort.abort();
      if(timer)clearTimeout(timer);if(child&&child.exitCode===null)child.kill();
      if(session){session.controller.abort();sessions.delete(session.nonce);}if(started)--active;
    }
  };
  return {handler,async close(){closing=true;for(const s of sessions.values()){s.controller.abort();s.close?.();}await ready;await new Promise(r=>local.close(r));},get active(){return active;}};
}
