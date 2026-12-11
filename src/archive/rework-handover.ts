import { createHash } from 'node:crypto';
import { packLot, openLot } from './delivery-lot.js';
import {
  openSuspensionDecision, type SuspensionDecisionRead,
} from './rework-decision.js';
import { openSheet } from '../sheet.js';
import { canonicalJSON, isSlug, sha256Hex } from '../canonical.js';
import {
  partKey, type ImpactScope, type PartRef,
} from '../desk/rework-scope.js';
import {
  evaluateReworkState, prepareChanges, sha256Raw,
  type ReworkChange, type ReworkChangeInput, type ReworkRound,
  type ReworkPartStatus, type PartBasis,
} from '../desk/rework-state.js';
import type { Envelope } from '../desk/intake.js';

/**
 * 局部返工交接包（RWH1）。
 *
 * 包内只携带本次影响闭包相关的新增原件（范围过滤后的 SKL1 增量箱）、
 * 当时的局部暂停决定（RSD1，含旧 KRC1 凭据与复检全集）以及返工轮次。
 * 接收展台仅凭包内字节即可离线复算：哪些部件已在“哪次实际变化”上恢复
 * 展示资格，哪些仍须复检。与返工无关的新增展件不会进入包内，因此不增加
 * 交接体积。
 */
const MAGIC = Buffer.from('RWH1');
const HASH = 32;
const MAX_HANDOVER_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST = 512 * 1024;
const MAX_ROUNDS_DOC = 512 * 1024;

export interface ReworkHandoverInput {
  handoverId: string;
  date: string;
  origin: string;
  destination?: string;
  /** issueSuspensionDecision 产出的 RSD1 字节 */
  decision: Buffer;
  changes: ReworkChangeInput[];
  rounds: ReworkRound[];
  /**
   * 接收方同期收到的候选新资料（可包含大批与返工无关的展件）。
   * 只有触及暂停闭包部件的层原件会被选入增量箱。
   */
  materials?: Envelope[];
}

export interface ScopeDelta {
  raw: Buffer;
  envelopes: Envelope[];
  records: ReturnType<typeof openLot>['records'];
}

export interface ReworkHandoverReport {
  kind: 'rework-handover';
  fingerprint: string;
  bytes: number;
  handoverId: string;
  date: string;
  origin: string;
  destination: string | null;
  decisionId: string;
  decisionFingerprint: string;
  edition: number;
  scope: Pick<ImpactScope, 'targets' | 'closure' | 'open' | 'rooms'>;
  changes: (ReworkChange & { deltaSerial: string })[];
  rounds: {
    roundId: string;
    changeId: string;
    participant: string;
    accepted: number;
    refused: number;
    clearances: { key: string; basis: PartBasis }[];
  }[];
  parts: ReworkPartStatus[];
  eligible: PartRef[];
  pending: PartRef[];
  delta: { fingerprint: string; count: number; records: { serial: string; claimedLayer: string; claimedEdition: number; bytes: number; fingerprint: string }[] };
  digest: string;
}

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}

  take(length: number): Buffer {
    if (!Number.isInteger(length) || length < 0 || length > this.data.length - this.offset) {
      throw new RangeError('返工交接包在字节 ' + this.offset + ' 处截断');
    }
    const range = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return range;
  }

  word(): number {
    return this.take(4).readUInt32LE();
  }

  end() {
    if (this.offset !== this.data.length) {
      throw new RangeError('返工交接包包含未登记的材料');
    }
  }
}

function u32(value: number): Buffer {
  const raw = Buffer.alloc(4);
  raw.writeUInt32LE(value, 0);
  return raw;
}

function hash(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

/** 判断一份层原件是否承载影响闭包内的部件（按层与部件号匹配）。 */
export function materialTouchesScope(envelope: Envelope, scope: ImpactScope): boolean {
  const sheet = openSheet(envelope.raw);
  if (sheet.layer !== envelope.claimedLayer) {
    throw new RangeError('增量原件的层次与凭条不符：' + envelope.serial);
  }
  return sheet.pieces.some(piece =>
    scope.closure.some(ref => ref.layer === sheet.layer && ref.piece === piece.id));
}

/**
 * 从候选新资料中挑出随本次影响范围变化的部分，并打成 SKL1 增量箱。
 * 与闭包无关的展件无论增加多少都不会进入结果。
 */
export function selectScopeMaterials(scope: ImpactScope, materials: readonly Envelope[]): Envelope[] {
  if (!Array.isArray(materials) || materials.length > 1024) {
    throw new RangeError('候选新资料数量无效');
  }
  const selected: Envelope[] = [];
  const seen = new Set<string>();
  for (const envelope of materials) {
    const fingerprint = sha256Raw(envelope.raw);
    if (seen.has(fingerprint)) {
      continue;
    }
    if (materialTouchesScope(envelope, scope)) {
      seen.add(fingerprint);
      selected.push(envelope);
    }
  }
  return selected;
}

export function buildReworkDelta(decision: SuspensionDecisionRead | Buffer, materials: readonly Envelope[]): ScopeDelta {
  const read = Buffer.isBuffer(decision) ? openSuspensionDecision(decision) : decision;
  const selected = selectScopeMaterials(read.scope, materials);
  if (!selected.length) {
    throw new RangeError('本次影响范围没有需要交接的新增原件');
  }
  const raw = packLot(selected);
  const lot = openLot(raw);
  return { raw, envelopes: lot.available, records: lot.records };
}

interface ManifestSectionDigests {
  decision: string;
  delta: string;
  rounds: string;
}

interface ReworkManifest {
  kind: 'rework-handover';
  version: 1;
  handoverId: string;
  date: string;
  origin: string;
  destination: string | null;
  decisionId: string;
  decisionFingerprint: string;
  edition: number;
  digests: ManifestSectionDigests;
  deltaFingerprint: string;
  deltaRecords: ReworkHandoverReport['delta']['records'];
  changes: ReworkChange[];
  rounds: { roundId: string; changeId: string; participant: string; actionCount: number; noteCount: number }[];
  verdictDigest: string;
}

function encodeRounds(rounds: ReworkRound[]): Buffer {
  const raw = Buffer.from(JSON.stringify({ rounds }));
  if (raw.length > MAX_ROUNDS_DOC) {
    throw new RangeError('返工轮次说明超出交接预算');
  }
  return raw;
}

export function buildReworkHandover(input: ReworkHandoverInput): { raw: Buffer; report: ReworkHandoverReport } {
  isSlug(input.handoverId, '返工交接编号');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new RangeError('返工交接日期需要 YYYY-MM-DD');
  }
  isSlug(input.origin, '来源展台');
  if (input.destination !== undefined) {
    isSlug(input.destination, '接收展台');
  }
  if (!Buffer.isBuffer(input.decision) || input.decision.length < 16) {
    throw new RangeError('缺少局部暂停决定凭据');
  }
  if (!Array.isArray(input.rounds) || input.rounds.length > 32) {
    throw new RangeError('返工轮次数量无效');
  }

  const decision = openSuspensionDecision(input.decision);
  const changes = prepareChanges(decision, input.changes);

  // 变化声明自带的新件必须作为候选进入范围选择；外部候选可包含无关大批展件。
  const changeMaterials: Envelope[] = changes.map(change => {
    const declaration = input.changes.find(c => c.changeId === change.changeId)!;
    return {
      serial: change.serial,
      claimedLayer: change.layer,
      claimedEdition: change.claimedEdition,
      raw: declaration.raw,
    };
  });
  const candidates = [...changeMaterials, ...(input.materials ?? [])];
  const delta = buildReworkDelta(decision, candidates);

  const roundsDoc = encodeRounds(input.rounds);
  const evaluation = evaluateReworkState({
    handoverId: input.handoverId,
    date: input.date,
    origin: input.origin,
    ...(input.destination !== undefined ? { destination: input.destination } : {}),
    decision,
    changes,
    deltaEnvelopes: delta.envelopes,
    rounds: input.rounds,
  });

  const manifest: ReworkManifest = {
    kind: 'rework-handover',
    version: 1,
    handoverId: input.handoverId,
    date: input.date,
    origin: input.origin,
    destination: input.destination ?? null,
    decisionId: decision.document.decisionId,
    decisionFingerprint: decision.fingerprint,
    edition: decision.document.edition,
    digests: {
      decision: sha256Hex(input.decision),
      delta: sha256Hex(delta.raw),
      rounds: sha256Hex(roundsDoc),
    },
    deltaFingerprint: sha256Hex(delta.raw),
    deltaRecords: delta.records.map(record => ({
      serial: record.serial, claimedLayer: record.claimedLayer, claimedEdition: record.claimedEdition,
      bytes: record.bytes, fingerprint: record.fingerprint,
    })),
    changes,
    rounds: input.rounds.map(round => ({
      roundId: round.roundId, changeId: round.changeId, participant: round.participant,
      actionCount: round.actions.length, noteCount: round.notes.length,
    })),
    verdictDigest: evaluation.digest,
  };
  const manifestBytes = Buffer.from(canonicalJSON(manifest));
  if (manifestBytes.length > MAX_MANIFEST) {
    throw new RangeError('返工交接清单超出预算');
  }

  const body = Buffer.concat([
    MAGIC,
    u32(manifestBytes.length), manifestBytes,
    u32(input.decision.length), input.decision,
    u32(delta.raw.length), delta.raw,
    u32(roundsDoc.length), roundsDoc,
  ]);
  if (body.length + HASH > MAX_HANDOVER_BYTES) {
    throw new RangeError('返工交接包过大');
  }
  const raw = Buffer.concat([body, hash(body)]);

  const report: ReworkHandoverReport = {
    kind: 'rework-handover',
    fingerprint: sha256Hex(raw),
    bytes: raw.length,
    handoverId: manifest.handoverId,
    date: manifest.date,
    origin: manifest.origin,
    destination: manifest.destination,
    decisionId: manifest.decisionId,
    decisionFingerprint: manifest.decisionFingerprint,
    edition: manifest.edition,
    scope: {
      targets: decision.scope.targets,
      closure: decision.scope.closure,
      open: decision.scope.open,
      rooms: decision.scope.rooms,
    },
    changes: evaluation.changes,
    rounds: evaluation.rounds.map(evaluated => ({
      roundId: evaluated.round.roundId,
      changeId: evaluated.round.changeId,
      participant: evaluated.round.participant,
      accepted: evaluated.outcome.accepted.length,
      refused: evaluated.outcome.refused.length,
      clearances: [...evaluated.clearances.entries()].map(([key, basis]) => ({ key, basis }))
        .sort((a, b) => a.key.localeCompare(b.key, 'en')),
    })),
    parts: evaluation.parts,
    eligible: evaluation.eligible,
    pending: evaluation.pending,
    delta: {
      fingerprint: manifest.deltaFingerprint,
      count: manifest.deltaRecords.length,
      records: manifest.deltaRecords,
    },
    digest: evaluation.digest,
  };
  return { raw, report };
}

export function exportReworkHandover(input: ReworkHandoverInput): Buffer {
  return buildReworkHandover(input).raw;
}

export function openReworkHandover(raw: Buffer, station?: string): ReworkHandoverReport {
  if (station !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(station)) {
    throw new RangeError('接收展台标记无效');
  }
  if (!Buffer.isBuffer(raw) || raw.length < MAGIC.length + 16 + HASH || raw.length > MAX_HANDOVER_BYTES) {
    throw new RangeError('返工交接包字节数无效');
  }
  const content = raw.subarray(0, -HASH);
  if (!hash(content).equals(raw.subarray(-HASH))) {
    throw new RangeError('返工交接包摘要不符');
  }
  const r = new Reader(content);
  if (!r.take(MAGIC.length).equals(MAGIC)) {
    throw new RangeError('返工交接包格式不明');
  }
  const manifestLength = r.word();
  if (manifestLength > MAX_MANIFEST) {
    throw new RangeError('返工交接清单超出预算');
  }
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.take(manifestLength))) as ReworkManifest;
  const decisionLength = r.word();
  const decisionBytes = r.take(decisionLength);
  const deltaLength = r.word();
  const deltaBytes = r.take(deltaLength);
  const roundsLength = r.word();
  const roundsBytes = r.take(roundsLength);
  r.end();

  if (manifest.kind !== 'rework-handover' || manifest.version !== 1) {
    throw new RangeError('不支持的返工交接版本');
  }
  if (sha256Hex(decisionBytes) !== manifest.digests.decision
      || sha256Hex(deltaBytes) !== manifest.digests.delta
      || sha256Hex(roundsBytes) !== manifest.digests.rounds
      || sha256Hex(deltaBytes) !== manifest.deltaFingerprint) {
    throw new RangeError('返工交接包内部分节摘要不符');
  }
  if (station !== undefined && manifest.destination !== null && station !== manifest.destination) {
    throw new RangeError('该返工交接件不属于接收点：' + station);
  }

  const decision = openSuspensionDecision(decisionBytes);
  if (decision.fingerprint !== manifest.decisionFingerprint
      || decision.document.decisionId !== manifest.decisionId) {
    throw new RangeError('交接清单引用的暂停决定与包内原件不一致');
  }
  const lot = openLot(deltaBytes);
  if (lot.records.length !== manifest.deltaRecords.length
      || lot.records.some((record, i) => record.fingerprint !== manifest.deltaRecords[i]?.fingerprint
        || record.serial !== manifest.deltaRecords[i]?.serial)) {
    throw new RangeError('返工增量目录与交接清单不符');
  }
  const roundsDoc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(roundsBytes)) as { rounds: ReworkRound[] };
  if (!Array.isArray(roundsDoc.rounds)) {
    throw new RangeError('返工轮次资料不完整');
  }

  const evaluation = evaluateReworkState({
    handoverId: manifest.handoverId,
    date: manifest.date,
    origin: manifest.origin,
    ...(manifest.destination !== null ? { destination: manifest.destination } : {}),
    decision,
    changes: manifest.changes,
    deltaEnvelopes: lot.available as Envelope[],
    rounds: roundsDoc.rounds,
  });
  if (evaluation.digest !== manifest.verdictDigest) {
    throw new RangeError('回读的返工资格结论与交接清单不符');
  }

  return {
    kind: 'rework-handover',
    fingerprint: sha256Hex(raw),
    bytes: raw.length,
    handoverId: manifest.handoverId,
    date: manifest.date,
    origin: manifest.origin,
    destination: manifest.destination,
    decisionId: manifest.decisionId,
    decisionFingerprint: manifest.decisionFingerprint,
    edition: manifest.edition,
    scope: {
      targets: decision.scope.targets,
      closure: decision.scope.closure,
      open: decision.scope.open,
      rooms: decision.scope.rooms,
    },
    changes: evaluation.changes,
    rounds: evaluation.rounds.map(evaluated => ({
      roundId: evaluated.round.roundId,
      changeId: evaluated.round.changeId,
      participant: evaluated.round.participant,
      accepted: evaluated.outcome.accepted.length,
      refused: evaluated.outcome.refused.length,
      clearances: [...evaluated.clearances.entries()].map(([key, basis]) => ({ key, basis }))
        .sort((a, b) => a.key.localeCompare(b.key, 'en')),
    })),
    parts: evaluation.parts,
    eligible: evaluation.eligible,
    pending: evaluation.pending,
    delta: {
      fingerprint: manifest.deltaFingerprint,
      count: manifest.deltaRecords.length,
      records: manifest.deltaRecords,
    },
    digest: evaluation.digest,
  };
}

/** 便于其他模块按键查找部件状态。 */
export function partStatusMap(report: ReworkHandoverReport): Map<string, ReworkPartStatus> {
  return new Map(report.parts.map(part => [partKey(part), part]));
}

// 命名别名，便于按不同习惯调用同一套交接能力。
export const createReworkPackage = buildReworkHandover;
export const sendReworkPackage = exportReworkHandover;
export function parseReworkPackage(raw: Buffer, station?: string): ReworkHandoverReport {
  return openReworkHandover(raw, station);
}
