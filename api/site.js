import {createSiteHandler} from '../lib/site/public.js';
import {createDonationHandler} from '../lib/donation/service.js';

const site=createSiteHandler(),donation=createDonationHandler();
export default function handler(request,response){
 const params=new URL(request.url||'/', 'http://united.local').searchParams;
 // Reuse the existing function slot: Hobby already has twelve API functions.
 if(params.get('scope')==='music')return import('../lib/music/vercel.js').then(module=>module.handleVercelMusic(request,response));
 return params.get('scope')==='donation'?donation(request,response):site(request,response);
}
