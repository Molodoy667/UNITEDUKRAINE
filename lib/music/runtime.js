import {ZapiProvider,MusicProviderRegistry} from './zapi-provider.js';
import {MysqlMusicCreditLedger} from './credit-ledger.js';
import {MusicCatalog} from './catalog.js';
export async function createMusicRuntime({pool,env=process.env}={}){
 if(!pool)pool=(await import('../mysql.js')).getMysqlPool();
 const ledger=new MysqlMusicCreditLedger(pool,{dailyBudget:Number(env.MUSIC_DAILY_ZAP_BUDGET||100)});
 const providers=new MusicProviderRegistry().register(new ZapiProvider({apiKey:env.ZPI_API_KEY,ledger}));
 return {pool,providers,catalog:new MusicCatalog(pool,providers)};
}
