import {getSessionWindow,HOLIDAY_CALENDAR_YEARS,type Instrument} from '@fno/shared';

/** Contract-month bounds are deliberate: January 2027 energy specifications must be requalified. */
const ENERGY_SPECS = {
  CRUDEOIL:{id:'MCX_CRUDEOIL_MAR2026',tick:.10,from:'2026-03-01',until:'2027-01-01',source:'https://www.mcxindia.com/docs/default-source/products/contract-specification/crude-oil-options/crudeoil-(100-barrels)-options-march-2026-contract-onwards4f4aed50-0f8d-46a4-8f1b-efba7c9b9479.pdf'},
  NATURALGAS:{id:'MCX_NATURALGAS_MAR2026',tick:.05,from:'2026-03-01',until:'2027-01-01',source:'https://www.mcxindia.com/docs/default-source/products/contract-specification/natural-gas-option/natural-gas-(1250-mmbtu)-options-march-2026-contract-onwards.pdf'},
  // 1.5: mini options (10 bbl / 250 mmBtu), European, on the mini futures; last trading day two MCX business days before
  // the underlying future's expiry (MCX specification as relayed at the April 2024 launch). The tick is the master's
  // verified tick (tick:null): published third-party copies disagree, so no tick is hard-coded. The exact link below
  // still has to match the master, so a wrong rule fails closed.
  CRUDEOILM:{id:'MCX_CRUDEOILM_OPTIONS',tick:null,from:'2026-01-01',until:'2027-01-01',source:'https://www.mcxindia.com/products/energy/crude-oil'},
  NATGASMINI:{id:'MCX_NATGASMINI_OPTIONS',tick:null,from:'2026-01-01',until:'2027-01-01',source:'https://www.mcxindia.com/products/energy/natural-gas'},
} as const;
type EnergyName=keyof typeof ENERGY_SPECS;
const isEnergy=(name:string):name is EnergyName=>Object.prototype.hasOwnProperty.call(ENERGY_SPECS,name);
const GOLD_SOURCE='https://www.mcxindia.com/docs/default-source/options/gold-option-july-2026-contract-onwards8d88befa-a326-4ac6-8de1-4bfec750135e.pdf';
// Exact annexure dates in the current July specification; older circulars have different dates.
const GOLD_CALENDAR:Readonly<Record<string,string>>={'2026-07-29':'2026-08','2026-08-31':'2026-10','2026-09-25':'2026-10','2026-10-30':'2026-12','2026-11-27':'2026-12',
  // 1 Dec 2026 (owner): the next three Gold option expiries, read from the broker's instrument master (Dhan detailed scrip
  // master, OPTFUT GOLD SM_EXPIRY_DATE) and mapped to the future month the MCX launch-calendar annexure (MCX/TRD/052/2026,
  // as quoted) gives: December 2026 and January 2027 options on the February 2027 future, February 2027 options on April.
  // Same pattern as every entry above (the nearest Gold future expiring after the option).
  '2026-12-31':'2027-02','2027-01-29':'2027-02','2027-02-26':'2027-04'};
const GOLD_EXTENSION_SOURCE='Dhan api-scrip-master-detailed (GOLD OPTFUT expiries, 1 Dec 2026) + MCX/TRD/052/2026 launch calendar';
/** New December option / March 2027 future specifications are not inherited past this bound. */
const SILVER_LINK_UNTIL='2026-12-01';
const SILVER_SOURCE='https://www.mcxindia.com/docs/default-source/options/silver-(30-kilograms)-options-february-2026-contract-onwards.pdf';
const SILVER_FUTURE_SOURCE='https://www.mcxindia.com/docs/default-source/about-us/silver-september-2026-contract-onwards.pdf';
/** The last session each hard-coded MCX calendar covers (exclusive bound), for expiry alerting. */
export function freshMcxCalendarHorizons():Array<{id:string;until:string}>{
  const lastGold=Object.keys(GOLD_CALENDAR).sort().at(-1)!;
  const dayAfter=(day:string)=>new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10);
  return [{id:'MCX_GOLD_OPTION_CALENDAR',until:dayAfter(lastGold)},{id:'MCX_SILVER_OPTION_LINKS',until:SILVER_LINK_UNTIL},
    ...Object.entries(ENERGY_SPECS).map(([name,spec])=>({id:`MCX_${name}_SPECIFICATION`,until:spec.until}))];
}
export interface FreshMcxLink {optionExpiry:string;futureToken:string;futureExpiry:string;specification:string;source:string;underlyingSource?:string;tenderStart?:string;rule:'TWO_MCX_BUSINESS_DAYS_BEFORE_FUTURE_EXPIRY'|'PUBLISHED_GOLD_LAUNCH_CALENDAR'|'THREE_MCX_BUSINESS_DAYS_BEFORE_TENDER';}
const validDay=(day:string)=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day+'T00:00:00Z'))&&new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
/** Includes evening-only MCX holidays, excludes fully closed days; unknown calendar years never default to weekdays. */
function previousMcxBusinessDays(futureExpiry:string,count:number):string|null {
  if(!validDay(futureExpiry)||!HOLIDAY_CALENDAR_YEARS.includes(Number(futureExpiry.slice(0,4)))||!getSessionWindow('MCX',futureExpiry))return null;
  let at=Date.parse(futureExpiry+'T12:00:00Z'),remaining=count;
  for(let i=0;i<14;i++){
    at-=86400000;const day=new Date(at).toISOString().slice(0,10);
    if(!HOLIDAY_CALENDAR_YEARS.includes(Number(day.slice(0,4))))return null;
    if(getSessionWindow('MCX',day)&&!--remaining)return day;
  }
  return null;
}
export function freshMcxEnergyOptionExpiry(futureExpiry:string):string|null{return previousMcxBusinessDays(futureExpiry,2);}
function bullionLink(option:Instrument,master:readonly Instrument[]):FreshMcxLink|null {
  const expiry=option.expiry!;
  if(!Number.isFinite(option.tickSize)||Math.abs(option.tickSize-.5)>1e-9)return null;
  const futures=master.filter(x=>x.exchange==='MCX'&&x.segment==='FO'&&x.instrumentType==='FUTCOM'&&x.name===option.name&&x.token&&x.expiry&&validDay(x.expiry)&&x.expiry>expiry&&HOLIDAY_CALENDAR_YEARS.includes(Number(x.expiry.slice(0,4)))&&getSessionWindow('MCX',x.expiry));
  if(option.name==='GOLD'){
    // The OPTION's own expiry must still fall in a covered holiday year (its sessions are traded). The linked future's
    // expiry is only matched by month and comes from the master, never computed, so a Gold future in a year whose holiday
    // list is not published yet (February 2027 under the December 2026 option) is accepted when it is a weekday (1 Dec).
    if(!HOLIDAY_CALENDAR_YEARS.includes(Number(expiry.slice(0,4)))||!getSessionWindow('MCX',expiry))return null;
    const month=GOLD_CALENDAR[expiry];if(!month)return null;
    const weekday=(day:string)=>{const d=new Date(day+'T00:00:00Z').getUTCDay();return d!==0&&d!==6;};
    const gold=master.filter(x=>x.exchange==='MCX'&&x.segment==='FO'&&x.instrumentType==='FUTCOM'&&x.name==='GOLD'&&x.token&&x.expiry&&validDay(x.expiry)&&x.expiry>expiry&&(HOLIDAY_CALENDAR_YEARS.includes(Number(x.expiry.slice(0,4)))?!!getSessionWindow('MCX',x.expiry):weekday(x.expiry)));
    const matches=gold.filter(x=>x.expiry!.slice(0,7)===month);if(matches.length!==1)return null;
    const extended=expiry>'2026-11-27';
    return {optionExpiry:expiry,futureToken:matches[0].token,futureExpiry:matches[0].expiry!,specification:extended?'MCX_GOLD_DEC2026_MASTER_CALENDAR':'MCX_GOLD_JUL2026_CALENDAR',source:extended?GOLD_EXTENSION_SOURCE:GOLD_SOURCE,rule:'PUBLISHED_GOLD_LAUNCH_CALENDAR'};
  }
  // September future specifications shorten tender from five to three trading days.
  // New December option / March 2027 future specifications are deliberately not inherited.
  if(expiry<'2026-02-01'||expiry>=SILVER_LINK_UNTIL)return null;
  const matches=futures.filter(x=>x.expiry!>='2026-09-01'&&x.expiry!<'2027-03-01').map(future=>({future,tenderStart:previousMcxBusinessDays(future.expiry!,2)})).filter(x=>x.tenderStart&&previousMcxBusinessDays(x.tenderStart,3)===expiry);
  if(matches.length!==1)return null;
  const {future,tenderStart}=matches[0];
  return {optionExpiry:expiry,futureToken:future.token,futureExpiry:future.expiry!,tenderStart:tenderStart!,specification:'MCX_SILVER_FEB2026_OPTION_SEP2026_FUTURE',source:SILVER_SOURCE,underlyingSource:SILVER_FUTURE_SOURCE,rule:'THREE_MCX_BUSINESS_DAYS_BEFORE_TENDER'};
}
/** Resolve a single exact master future. No nearest-month, symbol suffix or premium multiplier inference. */
export function resolveFreshMcxLink(option:Instrument,master:readonly Instrument[]):FreshMcxLink|null {
  if(option.exchange!=='MCX'||option.segment!=='FO'||option.instrumentType!=='OPTFUT'||!['CE','PE'].includes(option.optionType??'')||!option.expiry||!validDay(option.expiry))return null;
  if(option.name==='GOLD'||option.name==='SILVER')return bullionLink(option,master);
  if(!isEnergy(option.name))return null;
  const spec:{id:string;tick:number|null;from:string;until:string;source:string}=ENERGY_SPECS[option.name],expiry=option.expiry;
  if(expiry<spec.from||expiry>=spec.until||!Number.isFinite(option.tickSize)||option.tickSize<=0||(spec.tick!=null&&Math.abs(option.tickSize-spec.tick)>1e-9))return null;
  const matches=master.filter(x=>x.exchange==='MCX'&&x.segment==='FO'&&x.instrumentType==='FUTCOM'&&x.name===option.name&&x.token&&x.expiry&&x.expiry>expiry&&freshMcxEnergyOptionExpiry(x.expiry)===expiry);
  if(matches.length!==1)return null;
  const future=matches[0];
  return {optionExpiry:option.expiry,futureToken:future.token,futureExpiry:future.expiry!,specification:spec.id,source:spec.source,rule:'TWO_MCX_BUSINESS_DAYS_BEFORE_FUTURE_EXPIRY'};
}
