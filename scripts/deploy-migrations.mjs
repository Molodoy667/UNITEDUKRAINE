import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const isMusicProbeBuild=env=>env.VERCEL_ENV==='preview'&&env.MUSIC_PROBE_ENABLED==='1'&&env.MUSIC_ENABLED!=='1'&&env.MUSIC_SCHEMA_ENABLED!=='1';
export async function runDeployMigrations(env=process.env){
 if(isMusicProbeBuild(env)){console.log('Preview music probe: database migrations skipped; catalog remains disabled.');return;}
 const child=spawn(process.execPath,['--env-file-if-exists=.env.forum.local','scripts/forum-manage.mjs','migrate'],{env,stdio:'inherit',windowsHide:true});
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
 if(code!==0)throw Error('Deployment database migrations failed');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await runDeployMigrations();
