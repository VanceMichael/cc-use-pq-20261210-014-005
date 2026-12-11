import { createHash } from 'node:crypto';
import { reopenReceipt } from '../archive/kit-receipt.js';
import { resolveInspections, type InspectionNote } from '../desk/reinspection.js';
import {
  impactScope, partKey, reworkTasks, samePart,
  type ImpactScope, type PartRef, type RoomRegion,
} from '../desk/rework-scope.js';
import { canonicalJSON, isDate, isSlug, sha256Hex } from '../canonical.js';

/**
 * 局部暂停决定凭据（RSD1）。
 *
 * 它把“某次独立复检的扣留结论”、当时的完整试贴凭据（KRC1）、复检单全集
 * 以及按支撑依赖算出的影响闭包封进同一个带摘要的容器。之后返工无论怎样
 * 更换同编号部件，这份已交付凭据都能离线回读当时的决定与范围。
 */
const MAGIC = Buffer.from('RSD1');
const HASH = 32;
const MAX_DOC = 256 * 1024;
const MAX_NOTES_DOC = 512 * 1024;
export const MAX_DECISION_BYTES = 4 * 1024 * 1024;

export interface DecisionBasis {
  target: PartRef;
  noteId: string;
  inspector: string;
  checkedIndex: number;
  lotFingerprint: string;
  observation: 'hold';
  comment: string;
}

export interface SuspensionDecisionDocument {
  kind: 'partial-suspension';
  decisionId: string;
  date: string;
  issuedBy: string;
  origin?: string;
  reason: string;
  edition: number;
  receiptFingerprint: string;
  targets: PartRef[];
  basis: DecisionBasis[];
  rooms: RoomRegion[];
  scope: ImpactScope;
}

export interface IssueDecisionInput {
  decisionId: string;
  date: string;
  issuedBy: string;
  reason: string;
  receipt: Buffer;
  notes: InspectionNote[];
  /** 省略时取复检报告中所有带扣留单的部件 */
  targets?: PartRef[];
  rooms?: RoomRegion[];
  origin?: string;
}

export interface SuspensionDecisionRead {
  document: SuspensionDecisionDocument;
  notes: InspectionNote[];
  scope: ImpactScope;
  /** 当时签发的完整试贴凭据复算结果 */
  receipt: ReturnType<typeof reopenReceipt>;
  /** 决定容器内封存的 KRC1 凭据原始字节 */
  receiptBytes: Buffer;
  view: ReturnType<typeof resolveInspections>;
  fingerprint: string;
  bytes: Buffer;
}

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}

  take(length: number): Buffer {
    if (!Number.isInteger(length) || length < 0 || length > this.data.length - this.offset) {
      throw new RangeError('暂停决定在字节 ' + this.offset + ' 处截断');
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
      throw new RangeError('暂停决定包含未登记的材料');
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

function encodeDocument(document: SuspensionDecisionDocument): Buffer {
  const raw = Buffer.from(canonicalJSON(document));
  if (raw.length > MAX_DOC) {
    throw new RangeError('暂停决定说明超出归档范围');
  }
  return raw;
}

function encodeNotes(notes: InspectionNote[]): Buffer {
  const raw = Buffer.from(JSON.stringify({ notes }));
  if (raw.length > MAX_NOTES_DOC) {
    throw new RangeError('复检单全集超出暂停决定预算');
  }
  return raw;
}

function findHoldNote(notes: InspectionNote[], id: string): InspectionNote | undefined {
  return notes.find(note => note.id === id && note.observation === 'hold');
}

export function issueSuspensionDecision(input: IssueDecisionInput): Buffer {
  isSlug(input.decisionId, '暂停决定编号');
  isDate(input.date, '返工日期');
  isSlug(input.issuedBy, '签发人员');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 250) {
    throw new RangeError('暂停决定需要有效的事由说明');
  }
  if (input.origin !== undefined) {
    isSlug(input.origin, '来源展台');
  }
  if (!Buffer.isBuffer(input.receipt) || input.receipt.length < 16) {
    throw new RangeError('缺少当时的试贴凭据');
  }
  if (!Array.isArray(input.notes) || input.notes.length === 0) {
    throw new RangeError('暂停决定必须附独立复检单');
  }
  const rooms = input.rooms ?? [];
  if (rooms.length > 128) {
    throw new RangeError('展区范围数量超限');
  }

  const opened = reopenReceipt(input.receipt);
  const view = resolveInspections(opened.intake, opened.plan, opened.outcome, input.notes);

  const heldRows = view.rows.filter(row => row.status === 'held' && row.inspection !== null);
  const wanted = input.targets?.length ? input.targets : heldRows.map(row => ({ layer: row.layer, piece: row.piece }));
  if (!wanted.length) {
    throw new RangeError('复检结论中没有可据以局部暂停的扣留部件');
  }
  const targetKeys = new Set<string>();
  const basis: DecisionBasis[] = [];
  for (const target of wanted) {
    const key = partKey(target);
    if (targetKeys.has(key)) {
      continue;
    }
    targetKeys.add(key);
    const row = view.rows.find(r => r.layer === target.layer && r.piece === target.piece);
    if (!row || row.status !== 'held' || !row.inspection) {
      throw new RangeError('目标部件没有有效的独立扣留结论：' + key);
    }
    const note = findHoldNote(input.notes, row.inspection);
    if (!note) {
      throw new RangeError('找不到扣留结论对应的复检单：' + row.inspection);
    }
    if (note.layer !== target.layer || note.piece !== target.piece) {
      throw new RangeError('扣留复检单与暂停目标不一致：' + key);
    }
    basis.push({
      target: { ...target },
      noteId: note.id,
      inspector: note.inspector,
      checkedIndex: note.checkedIndex,
      lotFingerprint: note.lotFingerprint,
      observation: 'hold',
      comment: note.comment,
    });
  }

  const targets = [...targetKeys].map(key => {
    const [layer, piece] = key.split('/');
    return { layer: layer as PartRef['layer'], piece: Number(piece) };
  }).sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece);

  const scope = impactScope(opened.plan, targets, rooms);
  const document: SuspensionDecisionDocument = {
    kind: 'partial-suspension',
    decisionId: input.decisionId,
    date: input.date,
    issuedBy: input.issuedBy,
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    reason: input.reason.trim(),
    edition: opened.plan.edition,
    receiptFingerprint: opened.receipt,
    targets,
    basis: basis.sort((a, b) => partKey(a.target).localeCompare(partKey(b.target), 'en')),
    rooms,
    scope,
  };

  const meta = encodeDocument(document);
  const notesDoc = encodeNotes(input.notes);
  const body = Buffer.concat([
    MAGIC,
    u32(meta.length), meta,
    u32(input.receipt.length), input.receipt,
    u32(notesDoc.length), notesDoc,
  ]);
  if (body.length + HASH > MAX_DECISION_BYTES) {
    throw new RangeError('暂停决定过大');
  }
  return Buffer.concat([body, hash(body)]);
}

export function openSuspensionDecision(raw: Buffer): SuspensionDecisionRead {
  if (!Buffer.isBuffer(raw) || raw.length < MAGIC.length + 4 + 4 + HASH || raw.length > MAX_DECISION_BYTES) {
    throw new RangeError('暂停决定字节数无效');
  }
  const content = raw.subarray(0, -HASH);
  if (!hash(content).equals(raw.subarray(-HASH))) {
    throw new RangeError('暂停决定摘要不符');
  }
  const r = new Reader(content);
  if (!r.take(MAGIC.length).equals(MAGIC)) {
    throw new RangeError('暂停决定格式不明');
  }
  const metaLength = r.word();
  if (metaLength > MAX_DOC) {
    throw new RangeError('暂停决定说明超出范围');
  }
  const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.take(metaLength))) as SuspensionDecisionDocument;
  const receiptLength = r.word();
  if (receiptLength > MAX_DECISION_BYTES) {
    throw new RangeError('暂停决定内凭据长度无效');
  }
  const receipt = r.take(receiptLength);
  const notesLength = r.word();
  if (notesLength > MAX_NOTES_DOC) {
    throw new RangeError('复检单全集超出预算');
  }
  const notesDoc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.take(notesLength))) as { notes: InspectionNote[] };
  r.end();
  if (document.kind !== 'partial-suspension') {
    throw new RangeError('不是局部暂停决定');
  }
  isSlug(document.decisionId, '暂停决定编号');
  isDate(document.date, '返工日期');
  isSlug(document.issuedBy, '签发人员');

  const opened = reopenReceipt(receipt);
  if (opened.receipt !== document.receiptFingerprint) {
    throw new RangeError('暂停决定引用的凭据与封存原件不一致');
  }
  const view = resolveInspections(opened.intake, opened.plan, opened.outcome, notesDoc.notes);
  const recomputed = impactScope(opened.plan, document.targets, document.rooms);
  if (canonicalJSON(recomputed) !== canonicalJSON(document.scope)) {
    throw new RangeError('暂停范围与当时拼装方案的依赖闭包不符');
  }
  for (const basis of document.basis) {
    const note = notesDoc.notes.find(n => n.id === basis.noteId);
    if (!note || note.observation !== 'hold' || note.comment !== basis.comment
        || note.inspector !== basis.inspector || note.checkedIndex !== basis.checkedIndex
        || note.lotFingerprint !== basis.lotFingerprint
        || note.layer !== basis.target.layer || note.piece !== basis.target.piece) {
      throw new RangeError('暂停决定的复检依据已被改动：' + basis.noteId);
    }
    const row = view.rows.find(row => samePart({ layer: row.layer, piece: row.piece }, basis.target));
    if (!row || row.status !== 'held' || row.inspection !== basis.noteId) {
      throw new RangeError('回读时无法复现扣留结论：' + partKey(basis.target));
    }
  }
  return {
    document,
    notes: notesDoc.notes,
    scope: recomputed,
    receipt: opened,
    receiptBytes: receipt,
    view,
    fingerprint: sha256Hex(raw),
    bytes: raw,
  };
}

/** 供命令行在不抛出的情况下读取决定摘要（类型收窄用）。 */
export function decisionSummary(read: SuspensionDecisionRead) {
  return {
    decisionId: read.document.decisionId,
    date: read.document.date,
    issuedBy: read.document.issuedBy,
    origin: read.document.origin ?? null,
    reason: read.document.reason,
    edition: read.document.edition,
    fingerprint: read.fingerprint,
    receipt: read.document.receiptFingerprint,
    targets: read.document.targets,
    closure: read.scope.closure,
    open: read.scope.open,
    rooms: read.scope.rooms,
    tasks: reworkTasks(read.scope),
    basis: read.document.basis,
  };
}

// 命名别名。
export const createHoldDecision = issueSuspensionDecision;
export const issuePartialSuspension = issueSuspensionDecision;
export function parseHoldDecision(raw: Buffer): SuspensionDecisionRead {
  return openSuspensionDecision(raw);
}
