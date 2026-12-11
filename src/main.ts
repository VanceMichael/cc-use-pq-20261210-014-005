import { pathToFileURL } from 'node:url';
import { issueReceipt, reopenReceipt, review } from './archive/kit-receipt.js';
import { exportShow,openShow } from './archive/show-copy.js';
import { openLot,packLot,MAX_LOT } from './archive/delivery-lot.js';
import { issueSuspensionDecision, openSuspensionDecision, decisionSummary } from './archive/rework-decision.js';
import { buildReworkDelta, exportReworkHandover, openReworkHandover } from './archive/rework-handover.js';
import { collectVisible,inspectEditionChange } from './desk/edition-review.js';
import { reworkList } from './desk/diagnostics.js';
import { resolveInspections } from './desk/reinspection.js';
import { pickSurface,surveySurface } from './desk/surface.js';
import { assemblyPlan } from './desk/assembly.js';
import { attendance, compareEditions, sceneOf } from './desk/inspection.js';
import { acceptDeliveries, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from './desk/intake.js';
import { installResult, readJSON, readLocal } from './io.js';
import { openSheet, packSheet } from './sheet.js';
import { sha256Hex } from './canonical.js';
import type { InspectionNote } from './desk/reinspection.js';

const USAGE = [
  'pack SHEET_JSON DESTINATION',
  'inspect SHEET',
  'inventory BOARD ARRIVALS',
  'trial BOARD ARRIVALS PARTICIPANT ACTIONS',
  'rework BOARD ARRIVALS PARTICIPANT ACTIONS',
  'issue BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'verify RECEIPT',
  'area RECEIPT X Y WIDTH HEIGHT',
  'compare BEFORE_RECEIPT AFTER_RECEIPT',
  'pack-lot ARRIVALS OUTPUT',
  'lot LOT',
  'surface RECEIPT X Y WIDTH HEIGHT',
  'pick RECEIPT X Y',
  'reinspect RECEIPT NOTES',
  'send-show INPUT_LIST OUTPUT',
  'receive-show FILE [STATION]',
  'review-change BEFORE_RECEIPT AFTER_RECEIPT CHECKPOINTS',
  'coverage RECEIPT REGIONS',
  'suspend RECEIPT NOTES OUTPUT [META_JSON_OR_PATH] (aliases: rework-hold/hold/pause)',
  'verify-decision DECISION (aliases: read-decision/open-decision/decision)',
  'rework-delta DECISION MATERIALS_LIST OUTPUT',
  'send-rework HANDOVER_DESCRIPTOR OUTPUT (alias: rework-send)',
  'receive-rework FILE [STATION] (alias: rework-receive)',
];

async function loadArrivalRows(list: unknown): Promise<Envelope[]> {
  if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
    throw new RangeError('到件清单无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (const item of list as Array<{serial:string;claimedLayer:Envelope['claimedLayer'];claimedEdition:number;file:string}>) {
    const {serial, claimedLayer, claimedEdition, file} = item;
    if (typeof file!=='string' || !file) {
      throw new RangeError('到件清单缺少原始层文件路径');
    }
    const raw = await readLocal(file,remaining);
    remaining -= raw.length;
    result.push({serial,claimedLayer,claimedEdition,raw});
  }
  return result;
}

async function access(path: string) {
  return loadArrivalRows(await readJSON(path));
}

function todayISO() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;
}

interface ReworkChangeRow {
  changeId: string; date: string; layer: Envelope['claimedLayer']; piece: number;
  reason: string; serial: string; claimedEdition: number; file: string; beforeFingerprint?: string;
}

interface ReworkRoundRow {
  roundId: string; changeId: string; participant: string;
  actions?: unknown; notes?: unknown; actionsFile?: string; notesFile?: string;
}

interface ReworkDescriptor {
  handoverId: string; date: string; origin: string; destination?: string;
  decision: string;
  changes: ReworkChangeRow[];
  rounds: ReworkRoundRow[];
  materials?: Array<{serial:string;claimedLayer:Envelope['claimedLayer'];claimedEdition:number;file:string}>;
}

async function loadMetaArgument(value: string): Promise<Record<string, unknown>> {
  if (value.trimStart().startsWith('{')) {
    return JSON.parse(value) as Record<string, unknown>;
  }
  return await readJSON(value) as Record<string, unknown>;
}

function count(args: string[], expected: number) {
  if (args.length!==expected) {
    throw new RangeError('命令参数数量无效');
  }
}

export async function dispatch(name: string | undefined, args: string[]) {
  if (name===undefined || name==='help' || name==='--help') {
    return {usage:USAGE};
  }
  if (name==='pack') {
    count(args,2);
    const raw = packSheet(await readJSON(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='inspect') {
    count(args,1);
    return openSheet(await readLocal(args[0]!,MAX_SOURCE_BYTES));
  }
  if (name==='inventory') {
    count(args,2);
    const board = await readJSON(args[0]!);
    const inbox = acceptDeliveries(await access(args[1]!),board.edition);
    return attendance(inbox,assemblyPlan(inbox,board));
  }
  if (name==='issue' || name==='trial' || name==='rework') {
    count(args,name==='issue'?5:4);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    if (name!=='issue') {
      const result=review(board,input,args[2]!,actions);
      return name==='trial'?result:reworkList(result.intake,result.plan,result.outcome);
    }
    const raw = issueReceipt(board,input,args[2]!,actions);
    await installResult(args[4]!,raw);
    return {bytes:raw.length};
  }
  if (name==='pack-lot') {
    count(args,2);
    const raw=packLot(await access(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='lot') {
    count(args,1);
    const scanned=openLot(await readLocal(args[0]!,MAX_LOT));
    return {directory:scanned.directory,expectedBytes:scanned.expectedBytes,entries:scanned.entries};
  }
  if (name==='reinspect') {
    count(args,2);
    const opened=reopenReceipt(await readLocal(args[0]!,1_200_000));
    return resolveInspections(opened.intake,opened.plan,opened.outcome,await readJSON(args[1]!));
  }
  if (name==='send-show') {
    count(args,2);
    const list=await readJSON(args[0]!);
    if (!Array.isArray(list) || list.length<1 || list.length>16) {
      throw new RangeError('展台交接清单无效');
    }
    let remaining=3*1024*1024;
    const items=[];
    for (const row of list) {
      const receipt=await readLocal(row.receipt,Math.min(1_200_000,remaining));
      const notes=await readJSON(row.notes);
      remaining-=receipt.length;
      items.push({station:row.station,receipt,notes});
    }
    const raw=exportShow(items);
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='receive-show') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('展台交接读取需提供文件和可选接收点');
    }
    return openShow(await readLocal(args[0]!,3*1024*1024),args[1]);
  }
  if (name==='suspend' || name==='rework-hold' || name==='hold' || name==='pause' || name==='rework-order' || name==='partial-suspend') {
    if (args.length<3 || args.length>4) {
      throw new RangeError('局部暂停命令需提供 RECEIPT NOTES OUTPUT 及可选 META');
    }
    const receipt = await readLocal(args[0]!,1_200_000);
    const notes = await readJSON(args[1]!) as InspectionNote[];
    const meta = args[3]===undefined ? {} : await loadMetaArgument(args[3]!);
    const decisionId = typeof meta.decisionId==='string' && meta.decisionId
      ? meta.decisionId
      : 'sd-' + sha256Hex(Buffer.concat([receipt, Buffer.from(JSON.stringify(notes))])).slice(0,16);
    const decision = issueSuspensionDecision({
      decisionId,
      date: typeof meta.date==='string' ? meta.date : todayISO(),
      issuedBy: typeof meta.issuedBy==='string' ? meta.issuedBy : 'desk',
      reason: typeof meta.reason==='string' && meta.reason.trim()
        ? meta.reason
        : '独立复检发现不适合展出的部件，仅暂停其支撑依赖链并安排返工',
      receipt,
      notes,
      ...(meta.origin!==undefined ? {origin:String(meta.origin)} : {}),
      ...(Array.isArray(meta.targets) ? {targets: meta.targets as Array<{layer:'A'|'B'|'C';piece:number}>} : {}),
      ...(Array.isArray(meta.rooms) ? {rooms: meta.rooms as Array<{room:string;regions:Array<{x:number;y:number;width:number;height:number}>}>} : {}),
    });
    await installResult(args[2]!,decision);
    return {bytes:decision.length,...decisionSummary(openSuspensionDecision(decision))};
  }
  if (name==='verify-decision' || name==='read-decision' || name==='open-decision' || name==='decision') {
    count(args,1);
    return decisionSummary(openSuspensionDecision(await readLocal(args[0]!,2_000_000)));
  }
  if (name==='rework-delta' || name==='pack-rework' || name==='rework-materials') {
    count(args,3);
    const decision = openSuspensionDecision(await readLocal(args[0]!,2_000_000));
    const materials = await access(args[1]!);
    const delta = buildReworkDelta(decision,materials);
    await installResult(args[2]!,delta.raw);
    return {bytes:delta.raw.length,entries:delta.records.map(record=>({
      serial:record.serial,claimedLayer:record.claimedLayer,claimedEdition:record.claimedEdition,
      bytes:record.bytes,fingerprint:record.fingerprint}))};
  }
  if (name==='send-rework' || name==='rework-send' || name==='rework-handover' || name==='send-rework-handover') {
    count(args,2);
    const descriptor = await readJSON(args[0]!) as ReworkDescriptor;
    if (!descriptor || typeof descriptor.handoverId!=='string' || !Array.isArray(descriptor.changes)
        || !Array.isArray(descriptor.rounds)) {
      throw new RangeError('返工交接描述文件无效');
    }
    const decision = await readLocal(descriptor.decision,2_000_000);
    let remaining = MAX_SOURCE_BYTES;
    const changes = [];
    for (const row of descriptor.changes) {
      const raw = await readLocal(row.file,remaining);
      remaining -= raw.length;
      changes.push({
        changeId:row.changeId,date:row.date,layer:row.layer,piece:row.piece,reason:row.reason,
        serial:row.serial,claimedEdition:row.claimedEdition,raw,
        ...(row.beforeFingerprint!==undefined ? {beforeFingerprint:row.beforeFingerprint} : {}),
      });
    }
    const rounds = [];
    for (const row of descriptor.rounds) {
      const actions = (row.actions ?? await readJSON(row.actionsFile!)) as Parameters<typeof exportReworkHandover>[0]['rounds'][number]['actions'];
      const notes = (row.notes ?? await readJSON(row.notesFile!)) as InspectionNote[];
      rounds.push({roundId:row.roundId,changeId:row.changeId,participant:row.participant,actions,notes});
    }
    const materials = descriptor.materials ? await loadArrivalRows(descriptor.materials) : undefined;
    const raw = exportReworkHandover({
      handoverId:descriptor.handoverId,date:descriptor.date,origin:descriptor.origin,
      ...(descriptor.destination!==undefined ? {destination:descriptor.destination} : {}),
      decision,changes,rounds,
      ...(materials ? {materials} : {}),
    });
    await installResult(args[1]!,raw);
    const report = openReworkHandover(raw);
    return {bytes:raw.length,fingerprint:report.fingerprint,handoverId:report.handoverId,
      eligible:report.eligible,pending:report.pending,delta:report.delta.records};
  }
  if (name==='receive-rework' || name==='rework-receive' || name==='rework-status' || name==='open-rework' || name==='receive-rework-handover') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('返工交接读取需提供文件和可选接收点');
    }
    return openReworkHandover(await readLocal(args[0]!,8*1024*1024),args[1]);
  }
  if (name==='review-change') {
    count(args,3);
    const before=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const after=reopenReceipt(await readLocal(args[1]!,1_200_000));
    return inspectEditionChange(before,after,await readJSON(args[2]!));
  }
  if (name==='coverage') {
    count(args,2);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const areas=await readJSON(args[1]!);
    if (!Array.isArray(areas) || areas.length<1 || areas.length>80) {
      throw new RangeError('抽查区域必须在 1 到 80 项之间');
    }
    return collectVisible(areas.map(region=>surveySurface(receipt.plan,region)));
  }
  if (name==='surface' || name==='pick') {
    count(args,name==='surface'?5:3);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const [x,y,width,height]=args.slice(1).map(Number);
    return name==='pick'?pickSurface(receipt.plan,x!,y!):surveySurface(receipt.plan,{x:x!,y:y!,width:width!,height:height!});
  }
  if (name==='area' || name==='verify' || name==='compare') {
    count(args,name==='compare'?2:name==='verify'?1:5);
    const first = reopenReceipt(await readLocal(args[0]!,1_200_000));
    if (name==='verify') {
      return first;
    }
    if (name==='area') {
      if (!args.slice(1).every(value=>/^-?\d{1,5}$/.test(value))) {
        throw new RangeError('查验区域需要四个有效整数');
      }
      const [x,y,width,height] = args.slice(1).map(Number);
      return sceneOf(first.plan,{x:x!,y:y!,width:width!,height:height!});
    }
    const next = reopenReceipt(await readLocal(args[1]!,1_200_000));
    return compareEditions(first.plan,next.plan);
  }
  throw new RangeError('不识别的办理命令：'+name);
}

export async function main(argv: string[]) {
  try {
    process.stdout.write(JSON.stringify(await dispatch(argv[0],argv.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({error:error instanceof Error?error.message:String(error)})+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
