// Authorised live end-to-end probe: Zapi -> HLS -> transient FFmpeg -> existing BASS.
import {readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {ZapiProvider} from '../lib/music/zapi-provider.js';
import {createMusicGateway} from '../lib/music/gateway.js';

const {MUSIC_SECRET_FILE,MUSIC_SETUP_PATH,MUSIC_BASS_PROBE,MUSIC_GATEWAY_REPORT}=process.env;
if(!MUSIC_SECRET_FILE||!MUSIC_SETUP_PATH||!MUSIC_BASS_PROBE||!MUSIC_GATEWAY_REPORT)throw Error('Manual diagnostic paths are required');
const setup=JSON.parse(await readFile(MUSIC_SETUP_PATH,'utf8'));
const key=(await readFile(MUSIC_SECRET_FILE,'utf8')).split(/\r?\n/).find(s=>s.startsWith('ZPI_API_KEY='))?.slice(12).trim();
const calls=[],ledger={async reserve(ticket){return ticket;},async settle(ticket,value){calls.push({operation:ticket.operation,...value});}};
const provider=new ZapiProvider({apiKey:key,ledger});
const report={startedAt:new Date().toISOString(),calls,audioSaved:false,gameFilesChanged:false,diagnostics:[]};
const cap=randomBytes(24).toString('hex');let gateway,server;
const save=()=>writeFile(MUSIC_GATEWAY_REPORT,JSON.stringify(report,null,2));
try {
 report.quotaBefore=(await provider.usage()).quota.remaining;
 let track;
 if(process.env.MUSIC_REUSE_TRACK==='1'){
  const previous=JSON.parse(await readFile(MUSIC_GATEWAY_REPORT,'utf8')).track;
  track={externalId:previous.id,licence:previous.licence,sourceUrl:previous.source,durationMs:previous.durationMs,fullDurationMs:previous.fullDurationMs};report.metadataReusedFromPriorProbe=true;
 }else track=await provider.metadata('993481291');
 if(!['cc-by','cc-by-sa','cc0','cc-zero','publicdomain'].includes(track.licence))throw Error('Test requires a declared suitable licence');
 report.track={id:track.externalId,licence:track.licence,source:track.sourceUrl,durationMs:track.durationMs,fullDurationMs:track.fullDurationMs};
 gateway=createMusicGateway({ffmpegPath:setup.ffmpeg,onDiagnostic:value=>{report.diagnostics.push(value);},authorize:async req=>{if(req.url!==`/${cap}.mp3`)throw Error('invalid diagnostic capability');return track;},
  resolve:async track=>{const audio=await provider.audio(track.externalId,{format:'auto',metadata:track});report.source={format:audio.format,expiresAt:audio.expiresAt,obtainedAt:audio.obtainedAt};await save();return audio;}});
 server=createServer(gateway.handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 report.stage='native_playback_running';await save();
 const child=spawn(MUSIC_BASS_PROBE,[`http://127.0.0.1:${server.address().port}/${cap}.mp3`,String(track.fullDurationMs/1000)],{windowsHide:true,stdio:['ignore','pipe','pipe']});
 let stdout='';child.stdout.on('data',x=>stdout+=x);child.stderr.resume();
 const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>resolve(code));});
 report.nativeExit=result;try{report.bass=JSON.parse(stdout);}catch{report.invalidNativeOutput=true;}
 report.quotaAfter=(await provider.usage()).quota.remaining;report.spent=report.quotaBefore-report.quotaAfter;report.stage='finished';
}catch(error){report.error=error.code||error.name;report.stage='failed';}
finally{if(server)await new Promise(r=>server.close(r));if(gateway)await gateway.close();}
await save();console.log(JSON.stringify(report));
