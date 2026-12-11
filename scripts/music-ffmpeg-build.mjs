// Pin + verify the permitted FFmpeg build. Runs only for an explicitly enabled music deployment.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,chmod,rename,unlink} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export async function prepareMusicFfmpeg({env=process.env,fetchImpl=globalThis.fetch,root=fileURLToPath(new URL('../',import.meta.url))}={}){
 if(env.MUSIC_ENABLED!=='1'&&env.MUSIC_PROBE_ENABLED!=='1')return {skipped:true};
 const lock=JSON.parse(await readFile(path.join(root,'config/music-ffmpeg.json'),'utf8'));
 if(!/^[a-f0-9]{64}$/.test(lock.sha256)||!lock.binaryMember.endsWith('/bin/ffmpeg')||lock.binaryMember.includes('..'))throw Error('Invalid FFmpeg lock');
 if(env.MUSIC_BUILD_WINDOWS_TEST==='1')return {skipped:true,windowsDiagnostic:true};
 const destination=path.join(root,'vendor/music-ffmpeg');await mkdir(destination,{recursive:true});
 const archive=path.join(destination,'verified.tar.xz');let cached;
 try{cached=await readFile(archive);}catch(error){if(error.code!=='ENOENT')throw error;}
 if(cached){if(cached.length>lock.archiveMaxBytes||createHash('sha256').update(cached).digest('hex')!==lock.sha256)throw Error('Cached FFmpeg archive checksum mismatch');}
 else{
  const response=await fetchImpl(lock.source,{signal:AbortSignal.timeout(120000)});
  if(!response.ok)throw Error('Pinned FFmpeg download unavailable');
  const hash=createHash('sha256'),chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.length;if(size>lock.archiveMaxBytes)throw Error('FFmpeg archive too large');hash.update(chunk);chunks.push(chunk);}
  if(hash.digest('hex')!==lock.sha256)throw Error('FFmpeg archive checksum mismatch');
  await writeFile(archive,Buffer.concat(chunks));
 }
 const binary=path.join(destination,'ffmpeg.part');
 // The member is allowlisted; never extract archive paths into the checkout.
 const extract=async(executable,args)=>{
  const pieces=[];let extracted=0;
  const child=spawn(executable,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});child.stderr.resume();
  child.stdout.on('data',chunk=>{extracted+=chunk.length;if(extracted>lock.binaryMaxBytes){child.kill();return;}pieces.push(chunk);});
  const code=await new Promise(resolve=>{child.once('error',()=>resolve(-1));child.once('close',resolve);});return {pieces,extracted,code};
 };
 let result=await extract('tar',['-xJOf',archive,lock.binaryMember]);
 // Windows tar can lack xz; Python's standard library is a portable build-time fallback.
 if(result.code!==0)result=await extract(process.platform==='win32'?'python':'python3',['-c','import tarfile,sys,shutil; a=tarfile.open(sys.argv[1],"r:xz"); f=a.extractfile(sys.argv[2]); shutil.copyfileobj(f,sys.stdout.buffer)',archive,lock.binaryMember]);
 const {pieces,extracted,code}=result;
 if(code!==0||extracted>lock.binaryMaxBytes||extracted<1000000)throw Error('FFmpeg extraction failed');
 const bytes=Buffer.concat(pieces);
 if(!bytes.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])))throw Error('Expected Linux ELF FFmpeg');
 await writeFile(binary,bytes);await chmod(binary,0o755);await rename(binary,path.join(destination,'ffmpeg'));await unlink(archive);
 const provenance={archiveSha256:lock.sha256,binarySha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,source:lock.source};
 await writeFile(path.join(destination,'provenance.json'),JSON.stringify(provenance,null,2));
 return provenance;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const result=await prepareMusicFfmpeg();console.log(JSON.stringify({musicFfmpeg:result}));
}
