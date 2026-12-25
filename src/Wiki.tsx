import {useEffect,useState} from 'react';
import {ArrowLeft,ArrowRight,Car,Layers,Search,Shirt,Sparkles,ImageOff} from 'lucide-react';
import {Header,Footer} from '../components/site-shell';
import {catalogForWiki,categories,labels,singular,selection,sliceCatalog,vehicleTypes,vehicleTypeLabels,type Catalog,type Entry,type Category} from './wiki/catalog';
import './wiki/wiki.css';
import PagePreloader from './ui/PagePreloader';

function Preview({item,tab}:{item:Entry;tab:Category}) {
  const images=item.images|| (item.image?[{src:item.image,variant:item.variant||null}]:[]);
  const [failed,setFailed]=useState(false);
  return <div className={`wiki-preview wiki-preview--${tab}`}>{images.length&&!failed?<img className={`${item.imageFlipX?'wiki-flipped':''}${tab!=='cars'?' wiki-object':''}`} src={images[0].src} alt={`${item.name||singular[tab]} · ID ${item.id}`} loading="lazy" decoding="async" onError={()=>setFailed(true)}/>:<div className="wiki-missing"><ImageOff size={32}/><span>Прев’ю відсутнє</span></div>}<span className="wiki-id">ID {item.id}</span></div>;
}

function VehicleDetails({item}:{item:Entry}) {
  const {dealerClass,fuel,tankLiters,seats,year} = item.vehicleSpecs ?? {};
  const specs = [
    { label: 'Клас', value: dealerClass },
    { label: 'Пальне', value: fuel },
    { label: 'Об’єм бака', value: tankLiters ? `${tankLiters.toLocaleString('uk-UA')} л` : null },
    { label: 'Місць', value: seats },
    { label: 'Рік випуску', value: year ?? item.year },
  ].filter(({value}) => Boolean(value));

  if (!specs.length) return <p className="wiki-specs-empty">Характеристики відсутні</p>;

  return <dl className="wiki-specs" aria-label="Характеристики транспорту">
    {specs.map(({label,value}) => <div key={label}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>)}
  </dl>;
}

export default function Wiki() {
  const [query,setQuery]=useState(()=>selection(window.location.search));
  const [catalog,setCatalog]=useState<Catalog|null>(null),[error,setError]=useState(''),[retry,setRetry]=useState(0);
  const [search,setSearch]=useState(query.q);
  useEffect(()=>{const pop=()=>{const next=selection(window.location.search);setQuery(next);setSearch(next.q);};window.addEventListener('popstate',pop);return()=>window.removeEventListener('popstate',pop);},[]);
  useEffect(()=>{const controller=new AbortController();setError('');fetch('/wiki/catalog.json',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])}).then(async response=>{if(!response.ok)throw Error('Не вдалося завантажити каталог');const data=await response.json();if(!categories.every(k=>Array.isArray(data[k])))throw Error('Некоректний каталог');setCatalog(catalogForWiki(data));}).catch(error=>{if(!controller.signal.aborted)setError(error.name==='TimeoutError'?'Каталог відповідає надто довго. Спробуйте знову.':error.message);});return()=>controller.abort();},[retry]);
  useEffect(()=>{document.title=`${labels[query.tab]} · Вікі — United Ukraine`;},[query.tab]);
  function change(values:Partial<typeof query>) {const next={...query,...values};if(next.tab!=='cars')next.type='all';const params=new URLSearchParams({tab:next.tab,size:String(next.size),page:String(next.page)});if(next.q)params.set('q',next.q);if(next.type!=='all')params.set('type',next.type);window.history.pushState(null,'',`/wiki?${params}`);setQuery(next);}
  const result=sliceCatalog(catalog?.[query.tab]||[],query.q,query.page,query.size,query.tab==='cars'?query.type:'all');
  const icons={skins:Shirt,cars:Car,accessories:Sparkles};
  function go(page:number){change({page});document.getElementById('wiki-catalog')?.scrollIntoView({block:'start',behavior:'instant'});}
  return <><Header/><main id="main-content" className="wiki-page"><div className="wiki-hero"><div><span className="eyebrow gold"><Layers size={16}/> UNITED UKRAINE · КАТАЛОГ</span><h1>ДОСЛІДЖУЙ <span>СВІТ ГРИ</span></h1><p>Скіни, транспорт та аксесуари. Знайди свою наступну деталь.</p></div><div className="wiki-hero-mark" aria-hidden="true">WIKI<span>01 / 03</span></div></div>
    <nav className="wiki-tabs" aria-label="Розділи вікі">{categories.map(tab=>{const Icon=icons[tab];return <a key={tab} href={`/wiki?tab=${tab}&size=${query.size}&page=1`} aria-current={query.tab===tab?'page':undefined} onClick={e=>{if(e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();setSearch('');change({tab,page:1,q:''});}}><Icon size={20}/><span>{labels[tab]}</span>{catalog&&<small>{catalog[tab].length}</small>}</a>;})}</nav>
    <section id="wiki-catalog" aria-label={labels[query.tab]}><div className="wiki-toolbar"><form onSubmit={e=>{e.preventDefault();change({q:search,page:1});}}><Search size={18}/><input aria-label="Пошук за ID або назвою" placeholder="Пошук за ID або назвою…" value={search} onChange={e=>setSearch(e.target.value)} maxLength={100}/><button type="submit">Знайти</button></form>{query.tab==='cars'&&<label>Тип транспорту<select aria-label="Фільтр за типом транспорту" value={query.type} onChange={e=>change({type:e.target.value as typeof query.type,page:1})}>{vehicleTypes.map(type=><option key={type} value={type}>{vehicleTypeLabels[type]}</option>)}</select></label>}<label>На сторінці<select value={query.size} onChange={e=>change({size:Number(e.target.value),page:1})}>{[10,50,100].map(size=><option key={size} value={size}>{size}</option>)}</select></label></div>
    <div className="wiki-summary" role="status"><h2>{labels[query.tab]}</h2>{catalog&&<span>{result.total} записів · сторінка {result.current} з {result.pages}</span>}</div>
    {error?<div className="wiki-empty" role="alert"><p>{error}</p><button className="btn primary" onClick={()=>setRetry(v=>v+1)}>Спробувати знову</button></div>:!catalog?<PagePreloader/>:<>{query.tab==='cars'&&<p className="wiki-note">Назви моделей і типи транспорту взято з довідника ресурсів; спеціальні моделі додатково звірено за назвами та зображеннями. Якщо точна модель не підтверджена, це зазначено в картці.</p>}<div className="wiki-grid">{result.items.map(item=><article className="wiki-card" key={`${query.tab}-${item.id}-${item.variant||0}`}><Preview item={item} tab={query.tab}/><div className="wiki-card-body"><span>{query.tab==='cars'?vehicleTypeLabels[item.vehicleType||'car']:singular[query.tab]}</span><h3>{item.name||`${singular[query.tab]} #${item.id}`}</h3>{item.nameNote&&<p className="wiki-note">{item.nameNote}</p>}{query.tab==='cars'?<VehicleDetails item={item}/>:item.year&&<small>{item.year} рік</small>}</div></article>)}</div>{!result.total&&<div className="wiki-empty"><Search size={32}/><h3>Нічого не знайдено</h3><p>Спробуй інший ID або назву.</p><button className="btn ghost" onClick={()=>{setSearch('');change({q:'',page:1});}}>Очистити пошук</button></div>}
    <nav className="wiki-pagination" aria-label="Сторінки каталогу"><button disabled={result.current<=1} onClick={()=>go(result.current-1)} aria-label="Попередня сторінка"><ArrowLeft size={18}/><span>Назад</span></button><label>Сторінка<select aria-label="Перейти на сторінку" value={result.current} onChange={e=>go(Number(e.target.value))}>{Array.from({length:result.pages},(_,i)=><option key={i+1}>{i+1}</option>)}</select><span>з {result.pages}</span></label><button disabled={result.current>=result.pages} onClick={()=>go(result.current+1)} aria-label="Наступна сторінка"><span>Далі</span><ArrowRight size={18}/></button></nav></>}
    <p className="wiki-provenance">Каталог з наданих ресурсів гри. ID взято з назв файлів, назви авто — зі справочника моделей. Назви скинів та аксесуарів у джерелі не підтверджені, тому показано ID. Каталог не є списком предметів у власності гравця.</p></section></main><Footer/></>;
}
