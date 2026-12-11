// Manual authorised diagnostic only. Real requests spend Zap; never part of CI.
import {readFile,writeFile} from 'node:fs/promises';
import {ZapiProvider} from '../lib/music/zapi-provider.js';

const file=process.env.MUSIC_SECRET_FILE,output=process.env.MUSIC_PROBE_REPORT;
if(!file||!output)throw Error('Set MUSIC_SECRET_FILE and MUSIC_PROBE_REPORT');
const source=await readFile(file,'utf8');
const key=source.split(/\r?\n/).find(x=>x.startsWith('ZPI_API_KEY='))?.slice('ZPI_API_KEY='.length).trim();
const calls=[];
// In production use MysqlMusicCreditLedger; this diagnostic records only sanitized call accounting.
const ledger={async reserve(ticket){return ticket;},async settle(ticket,result){calls.push({operation:ticket.operation,...result});}};
const provider=new ZapiProvider({apiKey:key,ledger});
const report={started:new Date().toISOString(),calls,productionTouched:false,audioSaved:false,playbackEnabled:false};
try {
 report.quotaBefore=(await provider.usage()).quota.remaining;
 const track=await provider.metadata('993481291');
 report.metadata={id:track.externalId,licence:track.licence,durationMs:track.durationMs,fullDurationMs:track.fullDurationMs,genre:track.genre,hasProgressive:track.hasProgressive,hasHls:track.hasHls};
 try {await provider.audio(track.externalId,{metadata:track});report.nativeFormatGuard=false;}
 catch(error){report.nativeFormatGuard=error.code==='native_format_unavailable';}
 const audio=await provider.audio(track.externalId,{format:'auto'});
 report.audio={format:audio.format,mimeType:audio.mimeType,expiresAt:audio.expiresAt,obtainedAt:audio.obtainedAt,secondsRemaining:audio.expiresAt===null?null:(audio.expiresAt-audio.obtainedAt)/1000};
 report.quotaAfter=(await provider.usage()).quota.remaining;
 report.spent=report.quotaBefore-report.quotaAfter;
}catch(error){report.error=error.code||error.name;}
await writeFile(output,JSON.stringify(report,null,2));console.log(JSON.stringify(report));
