import { readFile, open } from 'node:fs/promises';
import { parseArgs, parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { boundDiagnosticReport, redactDiagnosticExport, parseDiagnosticQuery, safeDiagnosticText,
  formatDiagnosticReport, formatDiagnosticEvent, sanitizeDiagnosticReport, DIAGNOSTIC_LIMITS, type DiagnosticReport } from '@ikbr/shared/diagnostics';
import { OperatorClient, OperatorRequestError } from './operator-client.js';
import { OperatorFollowState } from './operator-follow.js';
export const operatorHelp=`Obsługa bota bez przeglądarki (odczyt):
  pnpm paper:ops --env-file .env status [--instrument pko_wse]
  pnpm paper:ops --env-file .env logs [--follow] [--reason NO_STRATEGY_SIGNAL]
  pnpm paper:ops --env-file .env trace --proposal 42
  pnpm paper:ops --env-file .env trace --evaluation UUID
  pnpm paper:ops --env-file .env session --from 2026-10-04T07:00:00Z --to 2026-10-04T15:00:00Z
  pnpm paper:ops --env-file .env export --from UTC --to UTC --output diagnostyka.txt [--json]
Filtry: --instrument ID --reason KOD --severity INFO|WARN|ERROR|CRITICAL --from UTC --to UTC --limit 1..1000
Wyświetlanie: --json lub polski tekst; --timezone Europe/Warsaw. Domyślnie ostatnia godzina, 200 zdarzeń.
Token wyłącznie z EXECUTION_API_TOKEN lub wskazanego --env-file; nigdy jako argument.
Kontrole PP5 (osobne, uwierzytelnione; nie ponawiaj po nieznanym wyniku):
  control supervision
  control pause --reason 'przyczyna'
  control resume --reason 'przyczyna'       (nie omija istniejących bramek)
  control close --proposal 42 --request-id UUID --limit-price CENA
  control reconcile --proposal 42
Pauza wejść nie zatrzymuje automatycznych wyjść. Raport nie zezwala na handel.
`;
export async function writeDiagnosticExport(path:string,content:string):Promise<void> {
  if(Buffer.byteLength(content)>DIAGNOSTIC_LIMITS.maxExportBytes) throw Error('EXPORT_SIZE_LIMIT');
  const file=await open(path,'wx',0o600);
  try { await file.writeFile(content,'utf8'); await file.sync(); } finally { await file.close(); }
}
export function renderBoundedExport(input:DiagnosticReport,json:boolean,timeZone:string):string {
  const report=boundDiagnosticReport(input,DIAGNOSTIC_LIMITS.maxExportBytes-16384);
  const render=()=>json?JSON.stringify(report,null,2)+'\n':formatDiagnosticReport(report,{timeZone})+'\n';
  let content=render();
  const fits=()=>{content=render();return Buffer.byteLength(content)<=DIAGNOSTIC_LIMITS.maxExportBytes;};
  if(Buffer.byteLength(content)<=DIAGNOSTIC_LIMITS.maxExportBytes)return content;
  report.truncated=true;report.omissions=[...new Set([...report.omissions,'EXPORT_RENDER_SIZE_LIMIT'])];
  const trim=<T>(rows:T[],assign:(rows:T[])=>void):boolean=>{
    assign([]);if(!fits())return false;
    let low=0,high=rows.length;
    while(low<high){const count=Math.ceil((low+high)/2);assign(rows.slice(0,count));if(fits())low=count;else high=count-1;}
    assign(rows.slice(0,low));fits();return true;
  };
  if(trim(report.events,rows=>{report.events=rows;})||trim(report.sections,rows=>{report.sections=rows;})||
    trim(report.counters,rows=>{report.counters=rows;}))return content;
  throw Error('EXPORT_SIZE_LIMIT');
}
export function appendLiveSupervision(report:DiagnosticReport,raw:unknown):DiagnosticReport {
  const object=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;
  const value=object(raw),observer=object(value?.observer);
  const recovery=object(value?.accounting)?.automaticClockRecovery;
  const clock=object(recovery);
  const states=['IDLE','WAITING','RECOVERING','VERIFYING','RECOVERED','BACKOFF','OPERATOR_REQUIRED','OUTCOME_UNKNOWN'] as const;
  const validClock=Boolean(clock&&typeof clock.enabled==='boolean'&&(typeof clock.episodeId==='string'||clock.episodeId===null));
  const state=clock&&states.includes(clock.state as typeof states[number])?clock.state as typeof states[number]:null;
  const bounded=(input:unknown,max=240):string|null=>typeof input==='string'?safeDiagnosticText(input).slice(0,max):null;
  const optionalText=(input:unknown,max=160):string|null=>input===null?null:bounded(input,max);
  const safeClock=clock!==null&&validClock&&state!==null&&Number.isSafeInteger(clock.attemptCount)&&Number(clock.attemptCount)>=0&&
    (clock.attemptLimit===null||clock.attemptLimit===3&&Number(clock.attemptCount)<=3)&&
    (clock.nextAttemptAt===null||typeof clock.nextAttemptAt==='string')&&(clock.firstErrorAt===null||typeof clock.firstErrorAt==='string')&&
    (clock.lastError===null||typeof clock.lastError==='string')&&(clock.receiptId===null||typeof clock.receiptId==='string')&&(clock.captureId===null||typeof clock.captureId==='string')&&typeof clock.entryBlocked==='boolean';
  const cause=safeClock?object(clock?.originalCause):null, rejected=safeClock?object(clock?.rejectedClock):null;
  const alertRecovery=object(object(value?.alerts)?.recovery);
  const alertRecoveryCause=object(value?.alertRecoveryHoldCause);
  const count=(input:unknown):number|null=>typeof input==='number'&&Number.isSafeInteger(input)&&input>=0?input:null;
  const recoveryCounts=alertRecovery&&['pending','unknown','exhausted','acknowledged','covered','conflicts'].every(key=>count(alertRecovery[key])!==null);
  const recoveryBatches=recoveryCounts&&Array.isArray(alertRecovery.batches)?alertRecovery.batches.slice(0,50):[];
  const phaseLabels:Record<typeof states[number],string>={IDLE:'bez aktywnego holda',WAITING:'oczekuje na próbę',RECOVERING:'odzyskiwanie w toku',VERIFYING:'oczekuje na weryfikację capture',RECOVERED:'odzyskano rozliczenia; gotowość niepotwierdzona',BACKOFF:'oczekuje po błędzie',OPERATOR_REQUIRED:'wymaga operatora',OUTCOME_UNKNOWN:'wynik nieznany'};
  report.sections.push({id:'live-supervision',title:'Bieżący nadzór PP5',instrumentId:null,fields:[
    {key:'healthy',label:'Zdrowie obserwatora',value:typeof observer?.healthy==='boolean'?observer.healthy:null},
    {key:'reason',label:'Powód nadzoru',value:typeof observer?.reason==='string'?observer.reason:null,sensitivity:'untrusted'},
    {key:'running',label:'Trwa obserwacja',value:typeof observer?.running==='boolean'?observer.running:null},
    {key:'tradingEnabled',label:'Zapisy master',value:typeof value?.tradingEnabled==='boolean'?value.tradingEnabled:null},
    {key:'automationEnabled',label:'Automatyczne wyjścia',value:typeof value?.automationEnabled==='boolean'?value.automationEnabled:null},
    {key:'clockRecoveryEnabled',label:'Automatyczne odzyskiwanie zegara — włączone',value:safeClock&&typeof clock?.enabled==='boolean'?clock.enabled:null},
    {key:'clockRecoveryEpisodeId',label:'Epizod odzyskiwania zegara',value:safeClock?optionalText(clock!.episodeId):null,sensitivity:'untrusted'},
    {key:'clockRecoveryState',label:'Faza odzyskiwania zegara',value:safeClock?phaseLabels[state!]:null},
    {key:'clockRecoveryAttempt',label:'Próba odzyskiwania',value:safeClock?clock!.attemptLimit===null?`${clock!.attemptCount} (ponawianie automatyczne)`:`${clock!.attemptCount}/3`:null},
    {key:'clockRecoveryNextAttemptAt',label:'Następna próba od',value:safeClock?optionalText(clock!.nextAttemptAt):null,sensitivity:'untrusted'},
    {key:'clockRecoveryFirstErrorAt',label:'Pierwszy błąd od',value:safeClock?optionalText(clock!.firstErrorAt):null,sensitivity:'untrusted'},
    {key:'clockRecoveryLastError',label:'Ostatnia przyczyna',value:safeClock?optionalText(clock!.lastError):null,sensitivity:'untrusted'},
    {key:'clockRecoveryCauseName',label:'Oryginalna nazwa błędu',value:optionalText(cause?.name),sensitivity:'untrusted'},
    {key:'clockRecoveryCauseCode',label:'Oryginalny kod błędu',value:optionalText(cause?.code),sensitivity:'untrusted'},
    {key:'clockRecoveryCauseMessage',label:'Oryginalny opis błędu',value:optionalText(cause?.message),sensitivity:'untrusted'},
    {key:'clockRecoveryClockRequested',label:'Żądanie czasu',value:optionalText(rejected?.requestedAt),sensitivity:'untrusted'},
    {key:'clockRecoveryClockReceived',label:'Odbiór czasu',value:optionalText(rejected?.receivedAt),sensitivity:'untrusted'},
    {key:'clockRecoveryClockReported',label:'Odrzucona wartość czasu',value:optionalText(rejected?.reportedSeconds),sensitivity:'untrusted'},
    {key:'clockRecoveryClockSkewMs',label:'Odchylenie zegara (ms)',value:typeof rejected?.skewMs==='number'&&Number.isFinite(rejected.skewMs)?rejected.skewMs:null},
    {key:'clockRecoveryReceiptId',label:'Identyfikator potwierdzenia',value:safeClock?optionalText(clock!.receiptId):null,sensitivity:'untrusted'},
    {key:'clockRecoveryCaptureId',label:'Identyfikator capture',value:safeClock?optionalText(clock!.captureId):null,sensitivity:'untrusted'},
    {key:'clockRecoveryEntryBlocked',label:'Blokada wejść przez recovery',value:safeClock&&typeof clock?.entryBlocked==='boolean'?clock.entryBlocked:null},
  ]});
  report.coverage.push({source:'live_supervision',status:observer?'PARTIAL':'UNAVAILABLE',observedAt:report.generatedAt,earliestAvailableAt:null,reasons:['CURRENT_PROCESS_OBSERVATION_NOT_BROKER_PROOF']});
  report.sections.push({id:'live-alert-recovery',title:'Odzyskiwanie powiadomień o rozwiązanych awariach',instrumentId:null,fields:[
    {key:'pending',label:'Incydenty oczekujące na podsumowanie',value:recoveryCounts?count(alertRecovery!.pending):null},
    {key:'unknown',label:'Incydenty z niepewnym dostarczeniem podsumowania',value:recoveryCounts?count(alertRecovery!.unknown):null},
    {key:'exhausted',label:'Incydenty po wyczerpaniu prób podsumowania',value:recoveryCounts?count(alertRecovery!.exhausted):null},
    {key:'acknowledged',label:'Incydenty z potwierdzonym podsumowaniem, oczekujące na walidację',value:recoveryCounts?count(alertRecovery!.acknowledged):null},
    {key:'covered',label:'Incydenty objęte zatwierdzonym podsumowaniem',value:recoveryCounts?count(alertRecovery!.covered):null},
    {key:'conflicts',label:'Incydenty z konfliktem historycznych dowodów',value:recoveryCounts?count(alertRecovery!.conflicts):null},
    {key:'holdReason',label:'Bieżący powód wstrzymania odzyskiwania',value:optionalText(value?.alertRecoveryHoldReason),sensitivity:'untrusted'},
    {key:'holdCauseName',label:'Oryginalna nazwa przyczyny',value:optionalText(alertRecoveryCause?.name),sensitivity:'untrusted'},
    {key:'holdCauseCode',label:'Oryginalny kod przyczyny',value:typeof alertRecoveryCause?.code==='number'&&Number.isFinite(alertRecoveryCause.code)?alertRecoveryCause.code:optionalText(alertRecoveryCause?.code),sensitivity:'untrusted'},
    {key:'holdCauseMessage',label:'Oryginalny opis przyczyny',value:optionalText(alertRecoveryCause?.message),sensitivity:'untrusted'},
    {key:'entryPermission',label:'Uprawnienie do wznowienia wejść',value:'Nie wynika z odzyskania powiadomień'},
  ]});
  for(const item of recoveryBatches) {
    const batch=object(item);
    if(!batch||typeof batch.batchId!=='string') continue;
    report.sections.push({id:`live-alert-recovery:${bounded(batch.batchId,80)}`,title:'Partia odzyskiwania powiadomień',instrumentId:null,fields:[
      {key:'batchId',label:'Identyfikator partii',value:bounded(batch.batchId,80),sensitivity:'identifier'},
      {key:'status',label:'Stan partii',value:bounded(batch.status,80)},
      {key:'memberCount',label:'Liczba incydentów',value:count(batch.memberCount)},
      {key:'attempts',label:'Próby dostarczenia podsumowania',value:count(batch.attempts)},
      {key:'holdReason',label:'Powód wstrzymania',value:optionalText(batch.holdReason),sensitivity:'untrusted'},
      {key:'nextAttemptAt',label:'Najbliższa próba od',value:optionalText(batch.nextAttemptAt),sensitivity:'untrusted'},
    ]});
  }
  if(recoveryCounts&&Array.isArray(alertRecovery!.batches)&&alertRecovery!.batches.length>=50) {
    report.truncated=true;report.omissions.push('alert_recovery:STATUS_BATCH_LIMIT');
  }
  report.coverage.push({source:'live_alert_recovery',status:recoveryCounts?'PARTIAL':'UNAVAILABLE',observedAt:report.generatedAt,
    earliestAvailableAt:null,reasons:[recoveryCounts?'CURRENT_PROCESS_OBSERVATION_NOT_BROKER_PROOF':'RECOVERY_STATUS_UNAVAILABLE']});
  return sanitizeDiagnosticReport(report);
}
export async function runOperatorCli(args:string[],env:NodeJS.ProcessEnv=process.env):Promise<void> {
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{
    help:{type:'boolean'},json:{type:'boolean'},follow:{type:'boolean'},'env-file':{type:'string'},'base-url':{type:'string'},
    instrument:{type:'string'},reason:{type:'string'},severity:{type:'string'},from:{type:'string'},to:{type:'string'},limit:{type:'string'},
    proposal:{type:'string'},evaluation:{type:'string'},output:{type:'string'},timezone:{type:'string'},'request-id':{type:'string'},'limit-price':{type:'string'},
  }});
  if(values.help||!positionals.length) { process.stdout.write(operatorHelp); return; }
  const command=positionals[0];
  if(!['logs','status','trace','session','export','control'].includes(command)||positionals.length>(command==='control'?2:1)) throw Error('OPERATOR_COMMAND_INVALID');
  if(values.follow&&values.to) throw Error('FOLLOW_FIXED_END_NOT_ALLOWED');
  if(values.follow&&command!=='logs'||values.output&&command!=='export') throw Error('OPERATOR_ARGUMENTS_INVALID');
  if(command==='export'&&(!values.from||!values.to||!values.output)) throw Error('EXPORT_INTERVAL_OUTPUT_REQUIRED');
  const timeZone=values.timezone??'Europe/Warsaw'; new Intl.DateTimeFormat('pl-PL',{timeZone});
  const callerDirectory=env.INIT_CWD??process.cwd();
  const fileEnv=values['env-file']?parseEnv(await readFile(resolve(callerDirectory,values['env-file']),'utf8')):{};
  const token=env.EXECUTION_API_TOKEN??fileEnv.EXECUTION_API_TOKEN??'';
  const client=new OperatorClient({token,origin:values['base-url']??env.PAPER_OPS_BASE_URL??fileEnv.PAPER_OPS_BASE_URL});
  if(command==='control') {
    const action=positionals[1];
    if(action==='pause'||action==='resume') await client.control({action,reason:values.reason??''});
    else if(action==='close') await client.control({action,proposalId:values.proposal??'',requestId:values['request-id']??'',limitPrice:Number(values['limit-price'])});
    else if(action==='reconcile') await client.control({action,proposalId:values.proposal??''});
    else if(action==='supervision') {
      const live=await client.control({action:'supervision'});
      const report=appendLiveSupervision(await client.report(parseDiagnosticQuery({mode:'status'})),live);
      process.stdout.write(values.json?JSON.stringify(report)+'\n':formatDiagnosticReport(report,{timeZone})+'\n'); return;
    } else throw Error('OPERATOR_CONTROL_INVALID');
    process.stdout.write('Żądanie przyjęte przez API. Potwierdź stan poleceniem status lub trace; odpowiedź nie oznacza realizacji zlecenia.\n'); return;
  }
  const query:Record<string,unknown>={mode:command==='trace'?'timeline':command==='logs'||command==='export'?'events':command};
  for(const [flag,key] of Object.entries({from:'from',to:'to',limit:'limit',instrument:'instrumentId',reason:'reason',severity:'severity',proposal:'proposalId',evaluation:'evaluationId'})) {
    const value=values[flag as keyof typeof values]; if(value!==undefined) query[key]=value;
  }
  let parsed=parseDiagnosticQuery(query); const report=await client.report(parsed);
  if(command==='export') {
    const redacted=redactDiagnosticExport(report,{secrets:[token]});
    const content=renderBoundedExport(redacted,Boolean(values.json),timeZone);
    await writeDiagnosticExport(resolve(callerDirectory,values.output!),content);
    process.stdout.write('Zapisano ograniczoną, zanonimizowaną diagnostykę (uprawnienia 0600). Pominięcia są opisane w pliku.\n');return;
  }
  process.stdout.write(values.json?JSON.stringify(report)+'\n':formatDiagnosticReport(report,{timeZone})+'\n');
  if(!values.follow) return;
  if(values.to) throw Error('FOLLOW_FIXED_END_NOT_ALLOWED');
  let stopped=false,reconnecting=false; const stop=()=>{stopped=true;}; process.once('SIGINT',stop);process.once('SIGTERM',stop);
  const state=new OperatorFollowState(report);
  const outputEvents=(events:ReturnType<OperatorFollowState['flush']>)=>{
    for(const event of events) process.stdout.write(values.json?JSON.stringify(event)+'\n':formatDiagnosticEvent(event,{timeZone})+'\n');
  };
  const notice=(code:string,message:string)=>process.stdout.write(values.json?JSON.stringify({schemaVersion:1,code,severity:'WARN',occurredAt:new Date().toISOString(),message})+'\n':message+'\n');
  try {
    while(!stopped) {
      await delay(5000); if(stopped) break;
      const now=Date.now(); parsed={...parsed,from:new Date(Math.max(Date.parse(query.from as string??parsed.from),now-300000)).toISOString(),to:new Date(now).toISOString()};
      try {
        const next=await client.report(parsed);
        if(reconnecting) notice('READER_RECONNECTED','Połączenie przywrócone. Odtworzono okno do 5 minut; wcześniejsza przerwa wymaga raportu sesji.');
        reconnecting=false;
        const observed=state.observe(next);
        if(observed.coverageChanged) {
          const coverageReport={...next,events:[],sections:[],counters:[]};
          process.stdout.write(values.json?JSON.stringify(coverageReport)+'\n':formatDiagnosticReport(coverageReport,{timeZone})+'\n');
        }
        for(const event of observed.events) outputEvents(values.json?[event]:state.compact(event,now));
      } catch { reconnecting=true;outputEvents(state.flush());notice('READER_DISCONNECTED','BRAK DANYCH: odczyt przerwany. Ponowne połączenie dotyczy wyłącznie odczytu; kompletność niepotwierdzona.'); }

    }
  } finally { outputEvents(state.flush());process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop); }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  runOperatorCli(process.argv.slice(2)).catch(error=>{
    const unknown=error instanceof OperatorRequestError&&error.mutation;
    process.stderr.write(unknown?'Wynik operacji niepotwierdzony. Nie ponawiaj żądania; sprawdź zapisany stan i uzgodnienie brokera.\n':
      `Nie można wykonać polecenia. ${safeDiagnosticText(error instanceof OperatorRequestError?`${error.code}${error.status?` HTTP ${error.status}`:''}`:error instanceof Error&&/^[A-Z_]+$/.test(error.message)?error.message:'OPERATOR_ERROR')}\n`);
    process.exitCode=1;
  });
}
